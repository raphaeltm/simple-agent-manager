import { resolveDurableExecutionConfig } from '@simple-agent-manager/project-data/internal/do/durable-execution-config';
import { runMigrations } from '@simple-agent-manager/project-data/internal/do/migrations';
import type { VmPromptDeliveryAdapter } from '@simple-agent-manager/project-data/internal/do/ports';
import { projectDataPorts } from '@simple-agent-manager/project-data/internal/do/ports';
import { createSchedule } from '@simple-agent-manager/project-data/internal/do/project-event-schedules-storage';
import {
  acceptPromptDelivery,
  type AcceptPromptDeliveryInput,
  claimDuePromptDeliveries,
  type PromptDeliveryClaim,
  type PromptDeliveryResult,
} from '@simple-agent-manager/project-data/internal/do/prompt-delivery';
import { runPromptDeliveryClaim } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-runner';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { versionedPromptCapabilities } from '../../helpers/vm-prompt-delivery-fixtures';
import { createSqlStorage } from './sql-storage-test-utils';

const config = resolveDurableExecutionConfig({});
const capabilities = versionedPromptCapabilities('runtime-budget-control');
const hooks = {
  projectId: null,
  recalculateAlarm: async () => {},
  broadcastEvent: () => {},
  armIdleCleanup: () => {},
  nudgeDeliveries: () => 0,
  scheduleSummarySync: () => {},
};

function accepted(): PromptDeliveryResult {
  return {
    kind: 'accepted',
    acpSessionId: 'acp-budget',
    promptEpoch: Date.now(),
    runtimeIdentity: capabilities.runtimeIdentity,
    capabilities,
    receipt: {
      deliveryId: 'delivery-budget',
      state: 'accepted',
      runtimeIdentity: capabilities.runtimeIdentity,
      acceptedAt: Date.now(),
      completedAt: null,
    },
  };
}

describe('readiness deferrals do not exhaust interrupted-file work', () => {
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
      VALUES ('chat-budget','workspace-budget','Retry budget','active',0,10000,10000,10000,'user-budget')`);
  });
  afterEach(() => {
    db.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function queue(overrides: Partial<AcceptPromptDeliveryInput> = {}) {
    return acceptPromptDelivery(
      sql,
      {},
      {
        deliveryId: 'delivery-budget',
        targetSessionId: 'chat-budget',
        displayContent: 'Please continue after waking',
        senderType: 'human',
        senderId: 'user-budget',
        sourceKind: 'user_followup',
        ttlMs: config.ttlMs,
        ...overrides,
      }
    );
  }

  function row() {
    return sql.exec('SELECT * FROM session_inbox WHERE id=?', 'delivery-budget').toArray()[0]!;
  }
  function claim() {
    return claimDuePromptDeliveries(sql, config, Date.now())[0];
  }
  function run(
    current: PromptDeliveryClaim,
    adapter: VmPromptDeliveryAdapter,
    environment = {},
    runHooks = hooks
  ) {
    return runPromptDeliveryClaim(sql, environment, config, current, adapter, runHooks);
  }
  async function waitToCap(
    overrides: Partial<AcceptPromptDeliveryInput> = {},
    environment = {},
    runHooks = hooks
  ) {
    queue(overrides);
    const adapter: VmPromptDeliveryAdapter = {
      submit: vi.fn(async () => ({
        kind: 'retry' as const,
        reason: 'not_ready' as const,
        error: 'Wake handoff is pending',
        runtimeIdentity: null,
        capabilities: null,
      })),
      reconcile: vi.fn(),
    };
    for (let i = 0; i < config.maxAttempts + 2; i++) {
      const current = claim();
      expect(current).toBeDefined();
      await expect(run(current!, adapter, environment, runHooks)).resolves.toMatchObject({
        kind: 'retry',
      });
      vi.setSystemTime(Number(row().next_attempt_at));
    }
    expect(adapter.submit).toHaveBeenCalledTimes(config.maxAttempts + 2);
    const current = claim();
    expect(current).toBeDefined();
    expect(current!.message.deliveryAttempts).toBe(config.maxAttempts);
    return current!;
  }

  it.each(['lost', 'slow'] as const)(
    'reclaims a no-file %s attempt after ordinary waits and delivers exactly once',
    async (kind) => {
      const current = await waitToCap();
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const send = vi.fn();
      const adapter: VmPromptDeliveryAdapter = {
        submit: async (input) => {
          if (input.claim.attemptId === current.attemptId) await barrier;
          if (!input.beforeSubmit(capabilities))
            return {
              kind: 'failed',
              reason: 'terminal_target',
              error: 'Stale attempt',
              runtimeIdentity: null,
              capabilities: null,
            };
          send();
          return accepted();
        },
        reconcile: vi.fn(),
      };
      const pending = kind === 'slow' ? run(current, adapter) : null;
      try {
        vi.setSystemTime(Date.now() + config.receiptTimeoutMs);
        const replacement = claim();
        expect(replacement, 'one lost readiness attempt must remain reclaimable').toBeDefined();
        expect(replacement!.mode).toBe('submit');
        await expect(run(replacement!, adapter)).resolves.toMatchObject({ kind: 'accepted' });
      } finally {
        release();
        if (pending) await pending;
      }
      expect(send).toHaveBeenCalledTimes(1);
      expect(row().delivery_state).toBe('acked');
    }
  );

  it('reconciles an accepted receipt at the cap instead of declaring ambiguity', async () => {
    const current = await waitToCap();
    let release!: () => void;
    let sent!: () => void;
    const observed = new Promise<void>((resolve) => {
      sent = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = vi.fn();
    const adapter: VmPromptDeliveryAdapter = {
      submit: async (input) => {
        expect(input.beforeSubmit(capabilities)).toBe(true);
        send();
        sent();
        await barrier;
        return accepted();
      },
      reconcile: vi.fn(async () => accepted()),
    };
    const pending = run(current, adapter);
    await observed;
    try {
      vi.setSystemTime(Date.now() + config.receiptTimeoutMs);
      const replacement = claim();
      expect(replacement, 'the accepted receipt must still be looked up').toBeDefined();
      expect(replacement!.mode).toBe('reconcile');
      await expect(run(replacement!, adapter)).resolves.toMatchObject({ kind: 'accepted' });
    } finally {
      release();
      await pending;
    }
    expect(adapter.reconcile).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(row().delivery_state).toBe('acked');
  });

  it('retries one interrupted file transfer after readiness waits saturated the shared count', async () => {
    const current = await waitToCap({
      metadata: {
        attachments: [
          {
            uploadId: 'budget-file',
            filename: 'synthetic.bin',
            size: 50 * 1024 * 1024,
            contentType: 'application/octet-stream',
          },
        ],
      },
    });
    let release!: () => void;
    let entered!: () => void;
    const observed = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = vi.fn();
    const adapter: VmPromptDeliveryAdapter = {
      submit: async (input) => {
        if (input.claim.attemptId === current.attemptId) {
          expect(input.beforeAttachmentTransfer?.()).toBe(true);
          entered();
          await barrier;
          return {
            kind: 'retry',
            reason: 'attachment_transfer',
            error: 'Lost upload result',
            runtimeIdentity: null,
            capabilities: null,
          };
        }
        expect(input.beforeSubmit(capabilities)).toBe(true);
        send();
        return accepted();
      },
      reconcile: vi.fn(),
    };
    const pending = run(current, adapter);
    await observed;
    try {
      vi.setSystemTime(
        Date.now() + config.backgroundTimeoutMs + config.attachmentTransferTimeoutMs
      );
      const replacement = claim();
      expect(replacement, 'normal waits must not spend the file failure budget').toBeDefined();
      await expect(run(replacement!, adapter)).resolves.toMatchObject({ kind: 'accepted' });
    } finally {
      release();
      await pending;
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(row().delivery_state).toBe('acked');
  });

  it('reconciles an accepted provider continuation when its durable checkpoint initially fails at the cap', async () => {
    const scheduleKey = 'provider-limit:budget-control';
    const schedule = createSchedule(
      sql,
      {},
      'project-budget',
      {
        userId: 'user-budget',
        chatSessionId: 'chat-budget',
        promptAuthor: 'sam',
      },
      {
        idempotencyKey: scheduleKey,
        dueAt: Date.now() + 1_000,
        displayTimezone: 'UTC',
        action: {
          kind: 'message_session',
          sessionId: 'chat-budget',
          prompt: 'Continue the provider wait',
        },
      },
      Date.now()
    ).schedule;
    sql.exec(
      "UPDATE project_schedules SET state='admitted',delivery_id=? WHERE id=?",
      'delivery-budget',
      schedule.id
    );
    const wait = JSON.stringify({
      version: 1,
      phase: 'waiting',
      origin: 'callback',
      attempts: 1,
      credentialKey: null,
      incidentId: 'synthetic-incident',
      observedAt: Date.now(),
      resetsAt: null,
      nextRetryAt: Date.now(),
      deadlineAt: Date.now() + config.ttlMs,
      scheduleKey,
      sourceAgentSessionId: 'acp-budget',
      sourceCredentialGeneration: 1,
      reason: 'Synthetic provider wait',
    });
    let checkpointAvailable = false;
    const releaseCheckpoint = vi.fn(async () => ({ meta: { changes: 1 } }));
    const environment = {
      DATABASE: {
        prepare: (query: string) => ({
          bind: () => ({
            first: async () => {
              if (query.includes('project_members')) return { user_id: 'user-budget' };
              if (query.includes('workspace_id,provider_limit_wait_json')) {
                if (!checkpointAvailable) throw new Error('Synthetic D1 checkpoint unavailable');
                return { workspace_id: 'workspace-budget', provider_limit_wait_json: wait };
              }
              return { provider_limit_wait_json: wait };
            },
            run: releaseCheckpoint,
          }),
        }),
      },
    };
    vi.spyOn(projectDataPorts().sessions, 'isSourceTaskGuardValid').mockResolvedValue(true);
    const runHooks = { ...hooks, projectId: 'project-budget' };
    const current = await waitToCap(
      {
        sourceKind: 'scheduled_action',
        sourceTaskId: 'task-budget',
        metadata: { scheduleId: schedule.id },
      },
      environment as never,
      runHooks as never
    );
    const send = vi.fn();
    const adapter: VmPromptDeliveryAdapter = {
      submit: async (input) => {
        expect(input.beforeSubmit(capabilities)).toBe(true);
        send();
        return accepted();
      },
      reconcile: vi.fn(async () => accepted()),
    };
    await expect(
      run(current, adapter, environment as never, runHooks as never)
    ).resolves.toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
    expect(row().delivery_state).toBe('delivering');
    checkpointAvailable = true;
    vi.setSystemTime(Date.now() + config.receiptTimeoutMs);
    const replacement = claim();
    expect(replacement, 'the accepted continuation must still reconcile').toBeDefined();
    expect(replacement!.mode).toBe('reconcile');
    await expect(
      run(replacement!, adapter, environment as never, runHooks as never)
    ).resolves.toMatchObject({ kind: 'accepted' });
    expect(adapter.reconcile).toHaveBeenCalledTimes(1);
    expect(releaseCheckpoint).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(row().delivery_state).toBe('acked');
  });
});
