import { resolveDurableExecutionConfig } from '@simple-agent-manager/project-data/internal/do/durable-execution-config';
import type { ProjectData } from '@simple-agent-manager/project-data/internal/do/index';
import {
  acceptPromptDelivery,
  applyPromptDeliveryResult,
  claimDuePromptDeliveries,
  computePromptDeliveryAlarmTime,
  expireDuePromptDeliveries,
  markPromptDeliverySubmitting,
} from '@simple-agent-manager/project-data/internal/do/prompt-delivery';
import { renewPromptAttachmentLease } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-lease';
import type { PromptDeliverySource } from '@simple-agent-manager/shared';
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import { versionedPromptCapabilities } from '../helpers/vm-prompt-delivery-fixtures';

const config = resolveDurableExecutionConfig({});
const capabilities = versionedPromptCapabilities('runtime-before-reset');

async function createDelivery(
  sourceKind: PromptDeliverySource = 'user_followup',
  metadata?: Record<string, unknown>
) {
  const stub = env.PROJECT_DATA.get(
    env.PROJECT_DATA.newUniqueId()
  ) as DurableObjectStub<ProjectData>;
  const sessionId = await stub.createSession(null, 'Interrupted prompt preparation');
  const now = Date.now();
  const original = await runInDurableObject(stub, (_instance, state) => {
    acceptPromptDelivery(
      state.storage.sql,
      {},
      {
        deliveryId: 'delivery-1',
        targetSessionId: sessionId,
        displayContent: 'Resume the existing work',
        senderType: 'human',
        sourceKind,
        ttlMs: config.ttlMs,
        metadata,
      },
      now
    );
    return claimDuePromptDeliveries(state.storage.sql, config, now)[0]!;
  });
  return { stub, original, now };
}

describe('prompt preparation checkpoints in Workers SQLite', () => {
  it.each(['submitting', null])(
    'keeps lost %s receipt reconciliations available until TTL without replay',
    async (phase) => {
      const { stub, original, now } = await createDelivery();
      await runInDurableObject(stub, (_instance, state) => {
        const sql = state.storage.sql;
        if (phase === 'submitting')
          expect(markPromptDeliverySubmitting(sql, original, capabilities)).toBe(true);
        else
          sql.exec('UPDATE session_inbox SET prompt_delivery_phase=NULL WHERE id=?', 'delivery-1');
        for (let attempt = 2; attempt <= config.maxAttempts; attempt++) {
          const [claim] = claimDuePromptDeliveries(
            sql,
            config,
            now + config.receiptTimeoutMs * (attempt - 1)
          );
          expect(claim?.message.deliveryAttempts).toBe(attempt);
          expect(claim?.mode).toBe('reconcile');
          expect(markPromptDeliverySubmitting(sql, claim!, capabilities)).toBe(false);
        }
        const [last] = claimDuePromptDeliveries(
          sql,
          config,
          now + config.receiptTimeoutMs * config.maxAttempts
        );
        expect(last?.mode).toBe('reconcile');
        expect(markPromptDeliverySubmitting(sql, last!, capabilities)).toBe(false);
        expireDuePromptDeliveries(sql, config, now + config.ttlMs);
        expect(
          sql
            .exec(
              'SELECT delivery_state, delivery_attempts, terminal_reason FROM session_inbox WHERE id=?',
              'delivery-1'
            )
            .one()
        ).toMatchObject({
          delivery_state: 'ambiguous',
          delivery_attempts: config.maxAttempts + 1,
          terminal_reason: 'ttl_expired',
        });
        expect(
          sql
            .exec(
              'SELECT tool_metadata FROM chat_messages WHERE id=?',
              original.message.promptMessageId
            )
            .one().tool_metadata
        ).toContain('"deliveryState":"ambiguous"');
        expect(
          claimDuePromptDeliveries(sql, config, now + config.ttlMs + config.receiptTimeoutMs)
        ).toEqual([]);
      });
    }
  );
  it('counts attempts abandoned without a result and visibly fails at the cap', async () => {
    const { stub, original, now } = await createDelivery('user_followup', {
      attachments: [
        {
          uploadId: 'lost-file',
          filename: 'synthetic.bin',
          size: 50 * 1024 * 1024,
          contentType: 'application/octet-stream',
        },
      ],
    });
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      let previous = original;
      const lease = config.attachmentTransferTimeoutMs + config.backgroundTimeoutMs;
      expect(
        renewPromptAttachmentLease(sql, previous.message.id, previous.attemptId, config, now)
      ).toBe(true);
      for (let attempt = 2; attempt <= config.maxAttempts; attempt++) {
        const [claim] = claimDuePromptDeliveries(sql, config, now + lease * (attempt - 1));
        expect(claim?.message.deliveryAttempts).toBe(attempt);
        expect(markPromptDeliverySubmitting(sql, previous, capabilities)).toBe(false);
        previous = claim!;
        expect(
          renewPromptAttachmentLease(
            sql,
            previous.message.id,
            previous.attemptId,
            config,
            now + lease * (attempt - 1)
          )
        ).toBe(true);
      }
      // The final attempt still owns its full lease.
      expireDuePromptDeliveries(sql, config, now + lease * config.maxAttempts - 1);
      expect(
        sql.exec('SELECT delivery_state FROM session_inbox WHERE id=?', 'delivery-1').one()
          .delivery_state
      ).toBe('delivering');
      expect(claimDuePromptDeliveries(sql, config, now + lease * config.maxAttempts)).toEqual([]);
      expect(
        sql
          .exec(
            'SELECT delivery_state, terminal_reason, delivery_attempts, last_error FROM session_inbox WHERE id=?',
            'delivery-1'
          )
          .one()
      ).toMatchObject({
        delivery_state: 'failed',
        terminal_reason: 'max_attempts_exceeded',
        delivery_attempts: config.maxAttempts,
        last_error: expect.any(String),
      });
      expect(
        sql
          .exec(
            'SELECT tool_metadata FROM chat_messages WHERE id=?',
            original.message.promptMessageId
          )
          .one().tool_metadata
      ).toContain('"deliveryState":"failed"');
      expect(markPromptDeliverySubmitting(sql, previous, capabilities)).toBe(false);
      expect(claimDuePromptDeliveries(sql, config, now + lease * (config.maxAttempts + 1))).toEqual(
        []
      );
    });
  });

  it('does not reclaim a live 50 MiB transfer at the shorter receipt deadline', async () => {
    const { stub, now } = await createDelivery('user_followup', {
      attachments: [
        {
          uploadId: 'large',
          filename: 'synthetic.bin',
          size: 50 * 1024 * 1024,
          contentType: 'application/octet-stream',
        },
      ],
    });
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      // One 60s transfer budget + the 5s preparation budget, rather than a 30s receipt probe.
      expect(computePromptDeliveryAlarmTime(sql, config, now)).toBe(now + 65_000);
      expect(claimDuePromptDeliveries(sql, config, now + 30_000)).toEqual([]);
      expect(claimDuePromptDeliveries(sql, config, now + 64_999)).toEqual([]);
      expect(claimDuePromptDeliveries(sql, config, now + 65_000)[0]?.message.deliveryAttempts).toBe(
        2
      );
    });
  });

  it('keeps positively reported wake/readiness waits pending beyond the attempt cap', async () => {
    const { stub, original, now } = await createDelivery('project_event_wake');
    await runInDurableObject(stub, (_instance, state) => {
      let claim = original;
      let clock = now;
      for (let turn = 0; turn < config.maxAttempts + 2; turn++) {
        expect(
          applyPromptDeliveryResult(
            state.storage.sql,
            claim,
            {
              kind: 'retry',
              reason: 'not_ready',
              error: 'Exact wake handoff is pending',
              runtimeIdentity: null,
              capabilities: null,
            },
            config,
            clock
          )
        ).toBe(true);
        const row = state.storage.sql
          .exec('SELECT next_attempt_at FROM session_inbox WHERE id=?', 'delivery-1')
          .one();
        clock = Number(row.next_attempt_at);
        const next = claimDuePromptDeliveries(state.storage.sql, config, clock)[0];
        expect(next?.mode).toBe('submit');
        claim = next!;
      }
      expect(
        state.storage.sql
          .exec('SELECT delivery_state FROM session_inbox WHERE id=?', 'delivery-1')
          .one().delivery_state
      ).toBe('delivering');
    });
  });
  it('reclaims abandoned preparation across invocations, fences old work and accepts once', async () => {
    const { stub, original, now } = await createDelivery();
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const replacement = claimDuePromptDeliveries(sql, config, now + config.receiptTimeoutMs)[0]!;
      expect(replacement.mode).toBe('submit');
      expect(markPromptDeliverySubmitting(sql, original, capabilities)).toBe(false);
      expect(markPromptDeliverySubmitting(sql, replacement, capabilities)).toBe(true);
      expect(markPromptDeliverySubmitting(sql, replacement, capabilities)).toBe(false);
      const accepted = {
        kind: 'accepted' as const,
        acpSessionId: 'acp-1',
        promptEpoch: now,
        runtimeIdentity: capabilities.runtimeIdentity,
        capabilities,
        receipt: null,
      };
      expect(applyPromptDeliveryResult(sql, original, accepted, config, now)).toBe(false);
      expect(applyPromptDeliveryResult(sql, replacement, accepted, config, now)).toBe(true);
      expect(claimDuePromptDeliveries(sql, config, now + config.receiptTimeoutMs * 2)).toEqual([]);
      expect(sql.exec('SELECT COUNT(*) AS count FROM chat_messages').one().count).toBe(1);
      expect(
        sql.exec('SELECT delivery_state FROM session_inbox WHERE id = ?', 'delivery-1').one()
      ).toMatchObject({ delivery_state: 'acked' });
    });
  });

  it.each(['submitting', null])(
    'reconciles a persisted %s phase without blind replay',
    async (phase) => {
      const { stub, original, now } = await createDelivery();
      await runInDurableObject(stub, (_instance, state) => {
        if (phase === 'submitting') {
          expect(markPromptDeliverySubmitting(state.storage.sql, original, capabilities)).toBe(
            true
          );
        } else {
          // Claims created before the additive migration cannot prove no send occurred.
          state.storage.sql.exec(
            'UPDATE session_inbox SET prompt_delivery_phase = NULL WHERE id = ?',
            'delivery-1'
          );
        }
      });
      await runInDurableObject(stub, (_instance, state) => {
        const claim = claimDuePromptDeliveries(
          state.storage.sql,
          config,
          now + config.receiptTimeoutMs
        )[0]!;
        expect(claim.mode).toBe('reconcile');
        expect(markPromptDeliverySubmitting(state.storage.sql, claim, capabilities)).toBe(false);
        if (phase === 'submitting') {
          expect(claim.message.runtimeIdentity).toBe(capabilities.runtimeIdentity);
        }
      });
    }
  );
  it('preserves the submission checkpoint when a GitHub routing guard fails during reconciliation', async () => {
    const { stub, original, now } = await createDelivery('github_trigger');
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      expect(markPromptDeliverySubmitting(sql, original, capabilities)).toBe(true);
      const claim = claimDuePromptDeliveries(sql, config, now + config.receiptTimeoutMs)[0]!;
      expect(claim.mode).toBe('reconcile');
      expect(
        applyPromptDeliveryResult(
          sql,
          claim,
          {
            kind: 'failed',
            reason: 'terminal_target',
            error: 'Target ended while receipt lookup was pending',
            runtimeIdentity: null,
            capabilities: null,
          },
          config,
          now + config.receiptTimeoutMs
        )
      ).toBe(true);
      expect(
        sql
          .exec(
            'SELECT delivery_state,runtime_identity,accepted_at,receipt_state FROM session_inbox WHERE id=?',
            'delivery-1'
          )
          .one()
      ).toMatchObject({
        delivery_state: 'failed',
        runtime_identity: capabilities.runtimeIdentity,
        accepted_at: null,
        receipt_state: null,
      });
    });
  });
  it('keeps an absolute GitHub routing deadline across duplicate acceptance', async () => {
    const { stub, now } = await createDelivery();
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const sessionId = sql
        .exec('SELECT target_session_id FROM session_inbox WHERE id=?', 'delivery-1')
        .one().target_session_id as string;
      const input = {
        deliveryId: 'github-followup',
        targetSessionId: sessionId,
        displayContent: 'Follow up',
        senderType: 'system' as const,
        sourceKind: 'github_trigger' as const,
        expiresAt: now + 10,
        ttlMs: 60000,
      };
      acceptPromptDelivery(sql, {}, input, now);
      acceptPromptDelivery(sql, {}, input, now + 100);
      expect(
        sql.exec('SELECT expires_at FROM session_inbox WHERE id=?', 'github-followup').one()
      ).toMatchObject({ expires_at: now + 10 });
      expect(
        claimDuePromptDeliveries(sql, config, now + 100).some(
          (claim) => claim.message.id === 'github-followup'
        )
      ).toBe(false);
    });
  });
});
