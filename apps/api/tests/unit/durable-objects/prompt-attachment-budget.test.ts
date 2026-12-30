import { resolveDurableExecutionConfig } from '@simple-agent-manager/project-data/internal/do/durable-execution-config';
import * as mailbox from '@simple-agent-manager/project-data/internal/do/mailbox';
import { runMigrations } from '@simple-agent-manager/project-data/internal/do/migrations';
import type { VmPromptDeliveryAdapter } from '@simple-agent-manager/project-data/internal/do/ports';
import {
  ATTACHMENT_TRANSFER_BUDGET_KEY as key,
  AttachmentTransferBudgetExhausted,
  currentAttachmentTransferAttempts,
  finishAttachmentTransfer,
} from '@simple-agent-manager/project-data/internal/do/prompt-attachment-budget';
import {
  acceptPromptDelivery,
  applyPromptDeliveryResult,
  claimDuePromptDeliveries,
  expireDuePromptDeliveries,
} from '@simple-agent-manager/project-data/internal/do/prompt-delivery';
import { renewPromptAttachmentLease } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-lease';
import { runPromptDeliveryClaim } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-runner';
import { parseInboxMessageRow } from '@simple-agent-manager/project-data/internal/do/row-schemas';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { versionedPromptCapabilities } from '../../helpers/vm-prompt-delivery-fixtures';
import { createSqlStorage } from './sql-storage-test-utils';

const config = resolveDurableExecutionConfig({});
const attachments = [
  {
    uploadId: 'private-budget-file',
    filename: 'synthetic.bin',
    size: 50 * 1024 * 1024,
    contentType: 'application/octet-stream',
  },
];

describe('private attachment transfer budget', () => {
  let db: Database.Database;
  let sql: SqlStorage;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    db = new Database(':memory:');
    sql = createSqlStorage(db);
    runMigrations(sql);
    sql.exec(`INSERT INTO chat_sessions
      (id,workspace_id,topic,status,message_count,started_at,created_at,updated_at,created_by_user_id)
      VALUES ('budget-chat','budget-workspace','Budget','active',0,10000,10000,10000,'budget-user')`);
  });
  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });
  function accept(metadata: Record<string, unknown> = { attachments }) {
    return acceptPromptDelivery(
      sql,
      {},
      {
        deliveryId: 'private-budget',
        targetSessionId: 'budget-chat',
        displayContent: 'Synthetic files',
        sourceKind: 'user_followup',
        senderType: 'human',
        senderId: 'budget-user',
        metadata,
      }
    );
  }
  function raw() {
    return sql.exec('SELECT * FROM session_inbox WHERE id=?', 'private-budget').toArray()[0]!;
  }
  function claim() {
    return claimDuePromptDeliveries(sql, config, Date.now())[0]!;
  }
  function run(current: ReturnType<typeof claim>, adapter: VmPromptDeliveryAdapter) {
    return runPromptDeliveryClaim(sql, {}, config, current, adapter, {
      projectId: null,
      recalculateAlarm: async () => {},
      broadcastEvent: () => {},
      armIdleCleanup: () => {},
      nudgeDeliveries: () => 0,
      scheduleSummarySync: () => {},
    });
  }

  it.each(['durable', 'mailbox'] as const)(
    'strips a sender-supplied budget on the %s acceptance path',
    (path) => {
      const metadata = {
        attachments,
        [key]: { attempts: config.maxAttempts, attemptId: 'forged' },
      };
      const message =
        path === 'durable'
          ? accept(metadata).message
          : mailbox.enqueueMessage(sql, {
              id: 'private-budget',
              targetSessionId: 'budget-chat',
              sourceTaskId: null,
              senderType: 'human',
              senderId: 'budget-user',
              messageClass: 'deliver',
              content: 'Synthetic files',
              sourceKind: 'user_followup',
              metadata,
            });
      expect(message.metadata).toEqual({ attachments });
      expect(JSON.parse(String(raw().metadata))).toEqual({ attachments });
      if (path === 'durable')
        expect(
          String(
            sql
              .exec('SELECT tool_metadata FROM chat_messages WHERE id=?', message.promptMessageId)
              .toArray()[0]!.tool_metadata
          )
        ).not.toContain(key);
    }
  );

  it('keeps the counter out of modern/legacy responses and transcript, without breaking an idempotent resend', () => {
    const accepted = accept();
    const current = claim();
    expect(renewPromptAttachmentLease(sql, current.message.id, current.attemptId, config)).toBe(
      true
    );
    expect(renewPromptAttachmentLease(sql, current.message.id, current.attemptId, config)).toBe(
      true
    );
    expect(currentAttachmentTransferAttempts(sql, current.message.id, current.attemptId)).toBe(1);
    expect(JSON.stringify(mailbox.getMessage(sql, current.message.id))).not.toContain(key);
    expect(JSON.stringify(parseInboxMessageRow(raw()))).not.toContain(key);
    expect(
      String(
        sql
          .exec('SELECT tool_metadata FROM chat_messages WHERE id=?', accepted.transcriptMessageId)
          .toArray()[0]!.tool_metadata
      )
    ).not.toContain(key);
    const again = accept({ attachments, [key]: { attempts: 0, attemptId: 'reset' } });
    expect(again.transcriptInserted).toBe(false);
    expect(again.message.metadata).toEqual({ attachments });
    expect(currentAttachmentTransferAttempts(sql, current.message.id, current.attemptId)).toBe(1);
    expect(sql.exec('SELECT COUNT(*) AS count FROM chat_messages').toArray()[0]!.count).toBe(1);
  });

  it.each([
    undefined,
    null,
    3,
    [],
    {},
    { attempts: -1, attemptId: 'old' },
    { attempts: 1.5, attemptId: 'old' },
    { attempts: '5', attemptId: 'old' },
    { attempts: 2, attemptId: 7 },
  ])('treats malformed/missing private value %j as zero without losing the row', (value) => {
    accept();
    const current = claim();
    sql.exec(
      'UPDATE session_inbox SET metadata=? WHERE id=?',
      JSON.stringify({ attachments, [key]: value }),
      current.message.id
    );
    expect(mailbox.getMessage(sql, current.message.id)?.metadata).toEqual({ attachments });
    expect(currentAttachmentTransferAttempts(sql, current.message.id, current.attemptId)).toBe(0);
    expect(renewPromptAttachmentLease(sql, current.message.id, current.attemptId, config)).toBe(
      true
    );
    expect(currentAttachmentTransferAttempts(sql, current.message.id, current.attemptId)).toBe(1);
  });

  it('never lets an old attempt increment or clear a successor budget', () => {
    accept();
    const old = claim();
    expect(renewPromptAttachmentLease(sql, old.message.id, old.attemptId, config)).toBe(true);
    vi.setSystemTime(Date.now() + config.backgroundTimeoutMs + config.attachmentTransferTimeoutMs);
    const current = claim();
    expect(renewPromptAttachmentLease(sql, current.message.id, current.attemptId, config)).toBe(
      true
    );
    const metadata = raw().metadata;
    expect(renewPromptAttachmentLease(sql, old.message.id, old.attemptId, config)).toBe(false);
    expect(finishAttachmentTransfer(sql, old.message.id, old.attemptId)).toBe(false);
    expect(raw().metadata).toBe(metadata);
    expect(currentAttachmentTransferAttempts(sql, current.message.id, current.attemptId)).toBe(2);
    expect(finishAttachmentTransfer(sql, current.message.id, current.attemptId)).toBe(true);
    expect(currentAttachmentTransferAttempts(sql, current.message.id, current.attemptId)).toBe(0);
  });

  it('distinguishes an exhausted valid claim from a stale claim', () => {
    accept();
    const current = claim();
    sql.exec(
      'UPDATE session_inbox SET metadata=? WHERE id=?',
      JSON.stringify({ attachments, [key]: { attempts: config.maxAttempts, attemptId: null } }),
      current.message.id
    );
    expect(renewPromptAttachmentLease(sql, current.message.id, 'stale-attempt', config)).toBe(
      false
    );
    expect(() =>
      renewPromptAttachmentLease(sql, current.message.id, current.attemptId, config)
    ).toThrow(AttachmentTransferBudgetExhausted);
    expect(JSON.parse(String(raw().metadata))[key]).toEqual({
      attempts: config.maxAttempts,
      attemptId: null,
    });
  });

  it('refunds a positive guard deferral once and refuses any stale refund', () => {
    accept();
    const old = claim();
    expect(renewPromptAttachmentLease(sql, old.message.id, old.attemptId, config)).toBe(true);
    const retry = {
      kind: 'retry' as const,
      reason: 'not_ready' as const,
      error: 'Guard read unavailable',
      runtimeIdentity: null,
      capabilities: null,
    };
    expect(applyPromptDeliveryResult(sql, old, retry, config)).toBe(true);
    const refunded = raw().metadata;
    expect(JSON.parse(String(refunded))[key]).toBeUndefined();
    expect(applyPromptDeliveryResult(sql, old, retry, config)).toBe(false);
    expect(raw().metadata).toBe(refunded);
    vi.setSystemTime(Number(raw().next_attempt_at));
    const current = claim();
    expect(renewPromptAttachmentLease(sql, current.message.id, current.attemptId, config)).toBe(
      true
    );
    const successor = raw().metadata;
    expect(applyPromptDeliveryResult(sql, old, retry, config)).toBe(false);
    expect(raw().metadata).toBe(successor);
    expect(currentAttachmentTransferAttempts(sql, current.message.id, current.attemptId)).toBe(1);
  });

  it('ends repeatedly lost actual file transfers at their own cap', () => {
    accept();
    for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
      const current = claim();
      expect(current).toBeDefined();
      expect(renewPromptAttachmentLease(sql, current.message.id, current.attemptId, config)).toBe(
        true
      );
      expect(renewPromptAttachmentLease(sql, current.message.id, current.attemptId, config)).toBe(
        true
      );
      expect(currentAttachmentTransferAttempts(sql, current.message.id, current.attemptId)).toBe(
        attempt
      );
      vi.setSystemTime(
        Date.now() + config.backgroundTimeoutMs + config.attachmentTransferTimeoutMs
      );
    }
    expect(claim()).toBeUndefined();
    expect(raw().delivery_state).toBe('failed');
    expect(raw().terminal_reason).toBe('max_attempts_exceeded');
    expect(claim()).toBeUndefined();
  });

  it('still expires a waiting file message regardless of malformed or exhausted private metadata', () => {
    const accepted = accept();
    sql.exec(
      'UPDATE session_inbox SET metadata=? WHERE id=?',
      JSON.stringify({ attachments, [key]: { attempts: 'invalid' } }),
      accepted.message.id
    );
    vi.setSystemTime(accepted.message.expiresAt!);
    expireDuePromptDeliveries(sql, config, Date.now());
    expect(raw().delivery_state).toBe('expired');
    expect(claim()).toBeUndefined();
  });

  it('uses the file count and 5/10/20/40-second backoff after real readiness deferrals', async () => {
    accept();
    let uploading = false;
    const adapter: VmPromptDeliveryAdapter = {
      submit: async (input) => {
        if (!uploading)
          return {
            kind: 'retry',
            reason: 'not_ready',
            error: 'Wake still loading',
            runtimeIdentity: null,
            capabilities: null,
          };
        expect(input.beforeAttachmentTransfer?.()).toBe(true);
        return {
          kind: 'retry',
          reason: 'attachment_transfer',
          error: 'Synthetic transfer timeout',
          runtimeIdentity: null,
          capabilities: null,
        };
      },
      reconcile: vi.fn(),
    };
    for (let i = 0; i < config.maxAttempts + 1; i++) {
      await run(claim(), adapter);
      vi.setSystemTime(Number(raw().next_attempt_at));
    }
    uploading = true;
    const intervals = [5_000, 10_000, 20_000, 40_000];
    for (let i = 0; i < config.maxAttempts; i++) {
      const current = claim();
      expect(current.message.deliveryAttempts).toBe(config.maxAttempts);
      const before = Date.now();
      const result = await run(current, adapter);
      if (i < config.maxAttempts - 1) {
        expect(result).toMatchObject({ kind: 'retry', reason: 'attachment_transfer' });
        expect(Number(raw().next_attempt_at) - before).toBe(intervals[i]);
        vi.setSystemTime(Number(raw().next_attempt_at));
      } else {
        expect(result).toMatchObject({ kind: 'failed', reason: 'attachment_transfer' });
      }
    }
    expect(raw().delivery_state).toBe('failed');
    expect(claim()).toBeUndefined();
  });

  it('resets only on real file success so repeated correct copies followed by busy responses remain deliverable', async () => {
    accept();
    const capabilities = versionedPromptCapabilities('copied-files-runtime');
    let ready = false;
    const send = vi.fn();
    const adapter: VmPromptDeliveryAdapter = {
      submit: async (input) => {
        expect(input.beforeAttachmentTransfer?.()).toBe(true);
        expect(input.beforeAttachmentTransfer?.()).toBe(true);
        expect(
          currentAttachmentTransferAttempts(sql, input.claim.message.id, input.claim.attemptId)
        ).toBe(1);
        expect(input.afterAttachmentTransfer?.()).toBe(true);
        expect(
          currentAttachmentTransferAttempts(sql, input.claim.message.id, input.claim.attemptId)
        ).toBe(0);
        if (!ready)
          return {
            kind: 'retry',
            reason: 'busy',
            error: 'Prompt still active',
            runtimeIdentity: null,
            capabilities: null,
          };
        expect(input.beforeSubmit?.(capabilities)).toBe(true);
        send();
        return {
          kind: 'accepted',
          acpSessionId: 'budget-acp',
          promptEpoch: Date.now(),
          runtimeIdentity: capabilities.runtimeIdentity,
          capabilities,
          receipt: null,
        };
      },
      reconcile: vi.fn(),
    };
    for (let i = 0; i < config.maxAttempts + 2; i++) {
      await expect(run(claim(), adapter)).resolves.toMatchObject({ kind: 'retry', reason: 'busy' });
      vi.setSystemTime(Number(raw().next_attempt_at));
    }
    ready = true;
    await expect(run(claim(), adapter)).resolves.toMatchObject({ kind: 'accepted' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(raw().delivery_state).toBe('acked');
  });

  it('bounds actual runner file attempts that repeatedly disappear without a result', async () => {
    accept();
    const releases: Array<() => void> = [];
    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < config.maxAttempts; i++) {
      const current = claim();
      expect(current).toBeDefined();
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const barrier = new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      pending.push(
        run(current, {
          submit: async (input) => {
            const began = input.beforeAttachmentTransfer?.();
            entered();
            expect(began).toBe(true);
            await barrier;
            return {
              kind: 'retry',
              reason: 'attachment_transfer',
              error: 'No recorded result',
              runtimeIdentity: null,
              capabilities: null,
            };
          },
          reconcile: vi.fn(),
        })
      );
      await started;
      vi.setSystemTime(
        Date.now() + config.backgroundTimeoutMs + config.attachmentTransferTimeoutMs
      );
    }
    try {
      expect(claim()).toBeUndefined();
      expect(raw().delivery_state).toBe('failed');
      expect(raw().terminal_reason).toBe('max_attempts_exceeded');
    } finally {
      releases.forEach((release) => release());
      await Promise.all(pending);
    }
    expect(raw().delivery_state).toBe('failed');
    expect(claim()).toBeUndefined();
  });

  it('releases only the active file slot on a recorded guard deferral, preserving earlier lost transfers', async () => {
    accept();
    for (let i = 0; i < config.maxAttempts - 1; i++) {
      const current = claim();
      expect(renewPromptAttachmentLease(sql, current.message.id, current.attemptId, config)).toBe(
        true
      );
      vi.setSystemTime(
        Date.now() + config.backgroundTimeoutMs + config.attachmentTransferTimeoutMs
      );
    }
    const deferred = claim();
    await expect(
      run(deferred, {
        submit: async (input) => {
          expect(input.beforeAttachmentTransfer?.()).toBe(true);
          return {
            kind: 'retry',
            reason: 'not_ready',
            error: 'Source authority read temporarily unavailable',
            runtimeIdentity: null,
            capabilities: null,
          };
        },
        reconcile: vi.fn(),
      })
    ).resolves.toMatchObject({ kind: 'retry', reason: 'not_ready' });
    vi.setSystemTime(Number(raw().next_attempt_at));
    const current = claim();
    expect(() =>
      renewPromptAttachmentLease(sql, current.message.id, current.attemptId, config)
    ).not.toThrow();
    expect(currentAttachmentTransferAttempts(sql, current.message.id, current.attemptId)).toBe(
      config.maxAttempts
    );
    vi.setSystemTime(Date.now() + config.backgroundTimeoutMs + config.attachmentTransferTimeoutMs);
    expect(claim()).toBeUndefined();
    expect(raw().delivery_state).toBe('failed');
  });
});
