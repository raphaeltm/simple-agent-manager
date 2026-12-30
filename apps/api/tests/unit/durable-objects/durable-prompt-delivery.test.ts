import { readFileSync } from 'node:fs';

import { configureProjectDataPort } from '@simple-agent-manager/project-data';
import {
  acceptPromptDelivery as acceptPromptDeliveryWithHooks,
  processPromptDeliveryAlarm,
} from '@simple-agent-manager/project-data/internal/do/durability-foundation';
import type { DurableExecutionConfig } from '@simple-agent-manager/project-data/internal/do/durable-execution-config';
import * as mailbox from '@simple-agent-manager/project-data/internal/do/mailbox';
import { runMigrations } from '@simple-agent-manager/project-data/internal/do/migrations';
import { admitProjectEvent } from '@simple-agent-manager/project-data/internal/do/project-events';
import {
  insertMatchIfAbsent,
  readSubscriptionById,
} from '@simple-agent-manager/project-data/internal/do/project-events-storage-helpers';
import {
  acceptPromptDelivery,
  applyPromptDeliveryResult,
  claimDuePromptDeliveries,
  computePromptDeliveryAlarmTime,
  expireDuePromptDeliveries,
  markPromptDeliverySubmitting,
  nudgePromptDeliveriesForTarget,
} from '@simple-agent-manager/project-data/internal/do/prompt-delivery';
import { renewPromptAttachmentLease } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-lease';
import { runPromptDeliveryClaim } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-runner';
import { labelInitialAttachmentDelivery } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-transcript';
import * as sessionState from '@simple-agent-manager/project-data/internal/do/session-state';
import type { PromptDeliverySource } from '@simple-agent-manager/shared';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NodeAgentHttpError } from '../../../src/services/node-agent';
import {
  DefaultVmPromptDeliveryAdapter,
  type VmPromptDeliveryAdapter,
} from '../../../src/services/vm-prompt-delivery-adapter';
import { acceptedPromptResponse } from '../../helpers/vm-prompt-delivery-fixtures';
import { createSqlStorage } from './sql-storage-test-utils';

const preparationMocks = vi.hoisted(() => ({
  recover: vi.fn(),
  capabilities: vi.fn(),
  send: vi.fn(),
  sign: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('../../../src/services/jwt', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/jwt')>()),
  signNodeManagementToken: preparationMocks.sign,
  signWorkspaceConnectionToken: async () => ({ token: 'synthetic-workspace-token' }),
}));
vi.mock('../../../src/services/session-recovery', () => ({
  ensureSessionRecovery: preparationMocks.recover,
}));
vi.mock('../../../src/services/node-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/node-agent')>()),
  nodeAgentRequest: preparationMocks.capabilities,
  // Network boundary only: multipart source and ownership/lease guards remain real.
  fetchNodeAgent: async (
    _node: string,
    _env: unknown,
    url: string,
    options: RequestInit,
    _timeout: number,
    controls?: { beforeExternalMutation?: () => Promise<void> }
  ) => {
    await controls?.beforeExternalMutation?.();
    return globalThis.fetch(url, options);
  },
  sendPromptToAgentOnNode: preparationMocks.send,
  cancelAgentSessionOnNode: preparationMocks.cancel,
}));

const config: DurableExecutionConfig = {
  deliveryEnabled: true,
  legacyVmCompatEnabled: false,
  supervisorEnabled: false,
  checkpointThresholdMs: 18_000_000,
  preemptGraceMs: 30_000,
  maxCandidatesPerAlarm: 5,
  maxAttempts: 3,
  retryBaseMs: 5_000,
  retryMaxMs: 20_000,
  ttlMs: 60_000,
  receiptTimeoutMs: 10_000,
  backgroundTimeoutMs: 5_000,
  minAlarmDelayMs: 1_000,
};

const capabilities = {
  protocolVersion: 1,
  runtimeIdentity: 'runtime-1',
  promptReceipts: {
    supported: true,
    lookup: true,
    states: ['accepted', 'in_flight', 'completed', 'not_found', 'ambiguous'] as const,
  },
  checkpointRollover: {
    supported: true,
    automatic: true,
    states: ['requested', 'stopping', 'resuming', 'completed', 'failed'] as const,
    defaultGraceMs: 30_000,
    maxGraceMs: 120_000,
    operationTimeoutMs: 300_000,
  },
};

describe('ProjectData durable prompt delivery', () => {
  let db: Database.Database;
  let sql: SqlStorage;

  const fileWakeFailure = vi.fn();
  beforeEach(() => {
    fileWakeFailure.mockReset().mockResolvedValue({ ref: 'ask:w1', id: 'w1', created: true });
    configureProjectDataPort('inboxErrors', { fileWakeFailure });
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    db = new Database(':memory:');
    sql = createSqlStorage(db);
    runMigrations(sql);
    sql.exec(
      // Owned by the human sender: production only queues human follow-ups from the session
      // owner or an active grantee, and the delivery runner re-checks that before sending.
      `INSERT INTO chat_sessions
       (id, workspace_id, topic, status, message_count, started_at, created_at, updated_at,
        created_by_user_id)
       VALUES ('chat-1', 'workspace-1', 'Test', 'active', 0, 10000, 10000, 10000, 'user-1')`
    );
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  function accept(
    deliveryId = 'delivery-1',
    ttlMs = config.ttlMs,
    sourceKind: PromptDeliverySource = 'user_followup',
    metadata?: Record<string, unknown>
  ) {
    return acceptPromptDelivery(
      sql,
      {},
      {
        deliveryId,
        targetSessionId: 'chat-1',
        displayContent: 'Visible follow-up',
        deliveryContent: 'Enriched follow-up',
        senderType: 'human',
        senderId: 'user-1',
        messageClass: 'deliver',
        sourceKind,
        ttlMs,
        metadata,
      },
      Date.now()
    );
  }

  it.each(['inbox_reply', 'user_followup'] as const)(
    'broadcasts %s with the same whitespace as its canonical transcript',
    async (sourceKind) => {
      const content = '  Please explain this.\n\nKeep the indentation.  ';
      const expected = sourceKind === 'inbox_reply' ? content : content.trim();
      const broadcastEvent = vi.fn();
      const accepted = await acceptPromptDeliveryWithHooks(
        sql,
        {},
        {
          getProjectId: () => null,
          transactionSync: (callback) => db.transaction(callback)(),
          waitUntil: () => {},
          recalculateAlarm: async () => {},
          scheduleSummarySync: () => {},
          broadcastEvent,
          armIdleCleanup: () => {},
          nudgeDeliveries: () => 0,
        },
        {
          targetSessionId: 'chat-1',
          displayContent: content,
          deliveryContent: `SAM delivery guidance\n\n${content}`,
          senderType: 'human',
          senderId: 'user-1',
          messageClass: 'deliver',
          sourceKind,
          ttlMs: config.ttlMs,
        }
      );
      const transcript = sql
        .exec('SELECT content FROM chat_messages WHERE id = ?', accepted.transcriptMessageId)
        .toArray()[0];
      expect(transcript?.content).toBe(expected);
      expect(broadcastEvent).toHaveBeenCalledWith(
        'message.new',
        expect.objectContaining({
          sessionId: 'chat-1',
          messageId: accepted.transcriptMessageId,
          content: expected,
        }),
        'chat-1'
      );
    }
  );

  function acceptParentWake(deliveryId: string) {
    acceptPromptDelivery(
      sql,
      {},
      {
        deliveryId,
        targetSessionId: 'chat-1',
        displayContent: 'trusted wake',
        sourceTaskId: 'parent-task-1',
        senderType: 'system',
        sourceKind: 'parent_wakeup',
        metadata: { waitId: 'wait-1', childTaskIds: ['child-task-1'] },
      },
      Date.now()
    );
    return claimDuePromptDeliveries(sql, config, Date.now())[0];
  }

  function acceptProjectEventWake(
    deliveryId: string,
    options: { sourceTaskId?: string; targetTaskId?: string } = {}
  ) {
    const sourceTaskId = options.sourceTaskId ?? 'source-task-1';
    const targetTaskId = options.targetTaskId ?? sourceTaskId;
    acceptPromptDelivery(
      sql,
      {},
      {
        deliveryId,
        targetSessionId: 'chat-1',
        displayContent: 'Project event wake batch is ready. Event IDs: event-1.',
        sourceTaskId,
        senderType: 'system',
        sourceKind: 'project_event_wake',
        metadata: {
          projectEventWake: true,
          batchId: deliveryId,
          subscriptionId: 'sub-event-wake',
          eventIds: ['event-1'],
        },
      },
      Date.now()
    );
    sql.exec(
      `INSERT INTO project_event_subscriptions
       (id, project_id, contract_version, owner_type, owner_id, owner_name,
        idempotency_key, idempotency_fingerprint, filter_version, filter_json,
        filter_fingerprint, match_key_count, requested_delivery, resolved_delivery,
        target_session_id, target_task_id, target_runtime_id, target_agent_id,
        lifecycle_state, reason, created_at, updated_at, expires_at,
        owner_version, owner_project_id, owner_chat_session_id, owner_task_id,
        owner_runtime_id, prompt_delivery_count, prompt_delivery_last_at,
        delivery_cooldown_until, delivery_lifetime_expires_at)
       VALUES ('sub-event-wake', 'project-1', 2, 'agent', 'project-1:chat-1', NULL,
        'idem-event-wake', 'fp-event-wake', 1, '{"version":1}', 'filter-event-wake', 0,
        'existing_session_prompt', 'queued_for_prompt_delivery', 'chat-1', ?,
        NULL, 'agent-1', 'active', NULL, 10000, 10000, NULL, 2, 'project-1', 'chat-1',
        ?, NULL, 0, NULL, NULL, 70000)`,
      targetTaskId,
      sourceTaskId
    );
    sql.exec(
      `INSERT INTO project_event_delivery_batches
       (id, project_id, subscription_id, idempotency_key, idempotency_fingerprint, state,
        delivery_channel, delivery_expires_at, readable_until, ack_required,
        requested_delivery, resolved_delivery, adapter_decision_json,
       target_session_id, target_task_id, target_runtime_id, target_agent_id,
       match_ids_json, event_count, created_at, updated_at, terminal_reason)
       VALUES (?, 'project-1', 'sub-event-wake', ?, ?, 'pending', 'prompt_queue',
        70000, 70000, 1, 'existing_session_prompt', 'queued_for_prompt_delivery', '{}',
        'chat-1', ?, NULL, 'agent-1', '[]', 1, 10000, 10000, NULL)`,
      deliveryId,
      `event-wake:${deliveryId}`,
      `fp:event-wake:${deliveryId}`,
      targetTaskId
    );
    const event = admitProjectEvent(sql, {}, 'project-1', {
      projectId: 'project-1',
      source: 'sam.lifecycle',
      eventType: 'task.completed',
      subject: { type: 'task', id: sourceTaskId },
      deliveryKey: `event:${deliveryId}`,
      payloadFingerprint: `event-fingerprint:${deliveryId}`,
    }).event;
    const subscription = readSubscriptionById(sql, 'project-1', 'sub-event-wake');
    const match = insertMatchIfAbsent(sql, event, subscription, Date.now());
    sql.exec(
      `UPDATE project_event_matches SET batch_id = ?, state = 'batch_created' WHERE id = ?`,
      deliveryId,
      match.id
    );
    sql.exec(
      `UPDATE project_event_delivery_batches SET match_ids_json = ? WHERE id = ?`,
      JSON.stringify([match.id]),
      deliveryId
    );
    return claimDuePromptDeliveries(sql, config, Date.now())[0];
  }

  function taskRow(
    id: string,
    status: string,
    overrides: Partial<{
      chat_session_id: string | null;
      superseded_by_task_id: string | null;
      parent_task_id: string | null;
      recovery_source_task_id: string | null;
      triggered_by: string;
    }> = {}
  ) {
    return {
      id,
      status,
      chat_session_id: id === 'child-task-1' ? 'child-chat-1' : 'chat-1',
      superseded_by_task_id: null,
      parent_task_id: id === 'child-task-1' ? 'parent-task-1' : null,
      recovery_source_task_id: null,
      triggered_by: 'mcp',
      ...overrides,
    };
  }

  function envWithTaskRows(results: ReturnType<typeof taskRow>[]) {
    return {
      DATABASE: {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({
            all: vi.fn().mockResolvedValue({ results }),
          })),
        })),
      },
    } as never;
  }

  function envWithSourceGuard(first: () => Promise<{ id: string } | null>) {
    return {
      PROJECT_EVENT_WAKE_ENABLED: 'true',
      DATABASE: {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({ first })),
        })),
      },
    } as never;
  }

  function acceptedSubmit() {
    return vi.fn<VmPromptDeliveryAdapter['submit']>().mockResolvedValue({
      kind: 'accepted',
      acpSessionId: 'acp-1',
      promptEpoch: Date.now(),
      runtimeIdentity: 'runtime-1',
      capabilities,
      receipt: null,
    });
  }

  const hooks = {
    projectId: 'project-1',
    recalculateAlarm: vi.fn(async () => {}),
    broadcastEvent: vi.fn(),
    scheduleSummarySync: vi.fn(),
    armIdleCleanup: vi.fn(),
    nudgeDeliveries: vi.fn((chatSessionId: string) =>
      nudgePromptDeliveriesForTarget(sql, chatSessionId)
    ),
  };

  it('keeps a slow recovery retryable and sends once after the late preparation finishes', async () => {
    let finishRecovery!: (result: { status: 'waking'; taskId: string }) => void;
    preparationMocks.recover.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishRecovery = resolve;
        })
    );
    preparationMocks.capabilities.mockResolvedValue(capabilities);
    preparationMocks.send.mockImplementation(async () =>
      acceptedPromptResponse('acp-1', 'delivery-1', 'runtime-1', Date.now())
    );
    const target = {
      workspace_id: 'workspace-1',
      user_id: 'user-1',
      workspace_status: 'sleeping',
      node_id: 'node-1',
      node_status: 'running',
      node_health_status: 'healthy',
      node_runtime: 'vm',
      agent_session_id: 'acp-1',
      agent_session_status: 'running',
    };
    const env = {
      DATABASE: { prepare: () => ({ bind: () => ({ first: async () => target }) }) },
    } as never;
    const adapter = new DefaultVmPromptDeliveryAdapter(env);
    accept();
    const claim = claimDuePromptDeliveries(sql, config)[0]!;
    const attempt = runPromptDeliveryClaim(sql, env, config, claim, adapter, hooks);
    await vi.advanceTimersByTimeAsync(config.backgroundTimeoutMs);

    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'retry_wait',
      terminalReason: null,
      acceptedAt: null,
    });
    await expect(attempt).resolves.toMatchObject({ kind: 'retry', reason: 'not_ready' });
    finishRecovery({ status: 'waking', taskId: 'recovery-1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(preparationMocks.send).not.toHaveBeenCalled();
    target.workspace_status = 'running';
    await vi.advanceTimersByTimeAsync(config.retryBaseMs);
    const retry = claimDuePromptDeliveries(sql, config)[0]!;
    expect(retry.mode).toBe('submit');
    await expect(
      runPromptDeliveryClaim(sql, env, config, retry, adapter, hooks)
    ).resolves.toMatchObject({ kind: 'accepted' });
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'acked',
      terminalReason: null,
    });
    expect(preparationMocks.send).toHaveBeenCalledTimes(1);
    expect(preparationMocks.recover).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT COUNT(*) AS count FROM chat_messages').get()).toEqual({ count: 1 });
  });

  it('never submits from a capability preparation that completes after its deadline', async () => {
    let finishProbe!: (result: typeof capabilities) => void;
    preparationMocks.capabilities.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishProbe = resolve;
        })
    );
    const env = {} as never;
    const adapter = new DefaultVmPromptDeliveryAdapter(env);
    accept();
    const claim = claimDuePromptDeliveries(sql, config)[0]!;
    const pending = adapter.submit({
      projectId: 'project-1',
      claim,
      allowLegacyVm: false,
      requestTimeoutMs: config.backgroundTimeoutMs,
      resolvedTarget: {
        projectId: 'project-1',
        chatSessionId: 'chat-1',
        workspaceId: 'workspace-1',
        nodeId: 'node-1',
        agentSessionId: 'acp-1',
        userId: 'user-1',
        runtimeIdentity: 'runtime-1',
        runtime: 'vm',
      },
    });
    await vi.advanceTimersByTimeAsync(config.backgroundTimeoutMs);
    await expect(pending).resolves.toMatchObject({ kind: 'retry', reason: 'not_ready' });
    finishProbe(capabilities);
    await vi.advanceTimersByTimeAsync(0);
    expect(preparationMocks.send).not.toHaveBeenCalled();
  });

  it('retries a recovery exception before any prompt could have been sent', async () => {
    preparationMocks.recover.mockRejectedValue(
      new Error('Recovery storage temporarily unavailable')
    );
    const env = {
      DATABASE: { prepare: () => ({ bind: () => ({ first: async () => null }) }) },
    } as never;
    accept();
    const claim = claimDuePromptDeliveries(sql, config)[0]!;
    await expect(
      runPromptDeliveryClaim(
        sql,
        env,
        config,
        claim,
        new DefaultVmPromptDeliveryAdapter(env),
        hooks
      )
    ).resolves.toMatchObject({ kind: 'retry', reason: 'not_ready' });
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'retry_wait',
      terminalReason: null,
    });
    expect(preparationMocks.send).not.toHaveBeenCalled();
  });

  it('persists one transcript message and one queue record idempotently', () => {
    const first = accept();
    const second = accept();

    expect(first.transcriptInserted).toBe(true);
    expect(second.transcriptInserted).toBe(false);
    expect(second.message.id).toBe(first.message.id);
    expect(db.prepare('SELECT COUNT(*) AS count FROM chat_messages').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM session_inbox').get()).toEqual({ count: 1 });
    expect(first.message.promptMessageId).toBe(first.transcriptMessageId);
  });

  it('claims same-priority same-timestamp comment directives in insertion order', () => {
    accept('comment-directive-thread-1', config.ttlMs, 'comment_directive');
    accept('comment-directive-thread-2', config.ttlMs, 'comment_directive');

    sql.exec(
      `UPDATE session_inbox
       SET created_at = ?, next_attempt_at = ?
       WHERE id IN ('comment-directive-thread-1', 'comment-directive-thread-2')`,
      10_000,
      10_000
    );

    expect(mailbox.getPendingMessages(sql, 'chat-1').map((message) => message.id)).toEqual([
      'comment-directive-thread-1',
      'comment-directive-thread-2',
    ]);

    const claims = claimDuePromptDeliveries(sql, config, 10_000);
    expect(claims.map((claim) => claim.message.id)).toEqual(['comment-directive-thread-1']);
    expect(claims[0]!.message.sourceKind).toBe('comment_directive');
    expect(claimDuePromptDeliveries(sql, config, 10_001)).toEqual([]);
    applyPromptDeliveryResult(
      sql,
      claims[0]!,
      {
        kind: 'accepted',
        acpSessionId: 'acp',
        promptEpoch: 10_001,
        runtimeIdentity: 'runtime-1',
        capabilities,
        receipt: null,
      },
      config,
      10_001
    );
    const next = claimDuePromptDeliveries(sql, config, 10_001);
    expect(next.map((claim) => claim.message.id)).toEqual(['comment-directive-thread-2']);
    expect(next[0]!.message.sourceKind).toBe('comment_directive');
  });

  it('rejects reuse of a stable delivery identity for different prompt intent', () => {
    accept();
    expect(() =>
      acceptPromptDelivery(
        sql,
        {},
        {
          deliveryId: 'delivery-1',
          targetSessionId: 'chat-1',
          displayContent: 'different',
          deliveryContent: 'different',
          senderType: 'human',
          sourceKind: 'user_followup',
        },
        Date.now()
      )
    ).toThrow('different prompt intent');
  });

  it('retries busy delivery on readiness and accepts it exactly once despite duplicate alarms', async () => {
    accept();
    const submit = vi
      .fn<VmPromptDeliveryAdapter['submit']>()
      .mockResolvedValueOnce({
        kind: 'retry',
        reason: 'busy',
        error: 'prompt in flight',
        runtimeIdentity: 'runtime-1',
        capabilities,
      })
      .mockResolvedValueOnce({
        kind: 'accepted',
        acpSessionId: 'acp-1',
        promptEpoch: 12_000,
        runtimeIdentity: 'runtime-1',
        capabilities,
        receipt: {
          deliveryId: 'delivery-1',
          state: 'accepted',
          runtimeIdentity: 'runtime-1',
          acceptedAt: 12_000,
          completedAt: null,
        },
      });
    const adapter: VmPromptDeliveryAdapter = {
      submit,
      reconcile: vi.fn(),
    };

    const firstClaim = claimDuePromptDeliveries(sql, config, 10_000);
    expect(firstClaim).toHaveLength(1);
    expect(claimDuePromptDeliveries(sql, config, 10_000)).toHaveLength(0);
    await runPromptDeliveryClaim(sql, {}, config, firstClaim[0]!, adapter, hooks);
    expect(mailbox.getMessage(sql, 'delivery-1')?.deliveryState).toBe('retry_wait');
    expect(mailbox.getMessage(sql, 'delivery-1')?.nextAttemptAt).toBe(15_000);
    expect(claimDuePromptDeliveries(sql, config, 14_999)).toHaveLength(0);

    expect(nudgePromptDeliveriesForTarget(sql, 'chat-1', 12_000)).toBe(1);
    vi.setSystemTime(12_000);
    const readyClaim = claimDuePromptDeliveries(sql, config, 12_000);
    expect(readyClaim).toHaveLength(1);
    expect(claimDuePromptDeliveries(sql, config, 12_000)).toHaveLength(0);
    await runPromptDeliveryClaim(sql, {}, config, readyClaim[0]!, adapter, hooks);

    expect(submit).toHaveBeenCalledTimes(2);
    expect(mailbox.getMessage(sql, 'delivery-1')?.deliveryState).toBe('acked');
    expect(mailbox.getMessage(sql, 'delivery-1')?.acceptedAt).toBe(12_000);
    expect(claimDuePromptDeliveries(sql, config, 40_000)).toHaveLength(0);
  });

  it('fails a parent wake claim before adapter recovery when the parent is terminal', async () => {
    const claim = acceptParentWake('parent-wake-1');
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>();
    const adapter: VmPromptDeliveryAdapter = { submit, reconcile: vi.fn() };
    const env = envWithTaskRows([
      taskRow('parent-task-1', 'completed'),
      taskRow('child-task-1', 'completed'),
    ]);

    await expect(
      runPromptDeliveryClaim(sql, env, config, claim, adapter, hooks)
    ).resolves.toMatchObject({ kind: 'failed', reason: 'terminal_target' });
    expect(submit).not.toHaveBeenCalled();
    expect(mailbox.getMessage(sql, 'parent-wake-1')).toMatchObject({
      deliveryState: 'failed',
      terminalReason: 'terminal_target',
    });
  });

  it('blocks a cancelled event wake at the real VM fetch boundary after token signing stalls', async () => {
    const claim = acceptProjectEventWake('event-wake-transport-cancel');
    const env = {
      BASE_DOMAIN: 'example.com',
      PROJECT_EVENT_WAKE_ENABLED: 'true',
      DATABASE: {
        prepare: () => ({
          bind: () => ({
            first: async () => ({ id: 'source-task-1' }),
            raw: async () => [['vm']],
          }),
        }),
      },
    } as never;
    const realNodeAgent = await vi.importActual<typeof import('../../../src/services/node-agent')>(
      '../../../src/services/node-agent'
    );
    preparationMocks.send.mockImplementationOnce(realNodeAgent.sendPromptToAgentOnNode);
    preparationMocks.capabilities.mockResolvedValue(capabilities);
    let signingStarted!: () => void;
    let releaseSigning!: () => void;
    const started = new Promise<void>((resolve) => {
      signingStarted = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      releaseSigning = resolve;
    });
    preparationMocks.sign.mockImplementationOnce(async () => {
      signingStarted();
      await barrier;
      return { token: 'test-management-token' };
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const realAdapter = new DefaultVmPromptDeliveryAdapter(env);
    const adapter: VmPromptDeliveryAdapter = {
      submit: (input) =>
        realAdapter.submit({
          ...input,
          resolvedTarget: {
            projectId: 'project-1',
            chatSessionId: 'chat-1',
            workspaceId: 'workspace-1',
            nodeId: 'node-1',
            agentSessionId: 'acp-1',
            userId: 'user-1',
            runtimeIdentity: 'runtime-1',
            runtime: 'vm',
          },
        }),
      reconcile: (input) => realAdapter.reconcile(input),
    };
    try {
      const pending = runPromptDeliveryClaim(sql, env, config, claim, adapter, hooks);
      await started;
      sql.exec(
        "UPDATE project_event_subscriptions SET lifecycle_state = 'cancelled' WHERE id = ?",
        'sub-event-wake'
      );
      releaseSigning();
      expect(await pending).toMatchObject({ kind: 'failed', reason: 'terminal_target' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mailbox.getMessage(sql, claim.message.id)?.deliveryState).toBe('failed');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('fails an event wake claim before adapter side effects when source authority is revoked', async () => {
    const claim = acceptProjectEventWake('event-wake-revoked-source');
    const first = vi.fn().mockResolvedValue(null);
    const env = envWithSourceGuard(first);
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>();

    await expect(
      runPromptDeliveryClaim(sql, env, config, claim, { submit, reconcile: vi.fn() }, hooks)
    ).resolves.toMatchObject({
      kind: 'failed',
      reason: 'terminal_target',
      error: 'Project event wake source task authority was revoked',
    });
    expect(first).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(mailbox.getMessage(sql, 'event-wake-revoked-source')).toMatchObject({
      deliveryState: 'failed',
      terminalReason: 'terminal_target',
    });
  });

  it('validates event wake delivery against the original source task when target task differs', async () => {
    const claim = acceptProjectEventWake('event-wake-recovery-target-revoked-source', {
      sourceTaskId: 'source-task-1',
      targetTaskId: 'recovery-task-1',
    });
    const first = vi.fn().mockResolvedValue(null);
    const env = envWithSourceGuard(first);
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>();

    await expect(
      runPromptDeliveryClaim(sql, env, config, claim, { submit, reconcile: vi.fn() }, hooks)
    ).resolves.toMatchObject({
      kind: 'failed',
      reason: 'terminal_target',
      error: 'Project event wake source task authority was revoked',
    });
    expect(first).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(mailbox.getMessage(sql, 'event-wake-recovery-target-revoked-source')).toMatchObject({
      sourceTaskId: 'source-task-1',
      deliveryState: 'failed',
      terminalReason: 'terminal_target',
    });
  });

  it('rejects event wake delivery when the subscription source binding changes', async () => {
    const claim = acceptProjectEventWake('event-wake-source-binding-changed', {
      sourceTaskId: 'recovery-task-1',
      targetTaskId: 'recovery-task-1',
    });
    sql.exec(
      `UPDATE project_event_subscriptions
       SET owner_task_id = 'source-task-1'
       WHERE id = 'sub-event-wake'`
    );
    const first = vi.fn().mockResolvedValue({ id: 'recovery-task-1' });
    const env = envWithSourceGuard(first);
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>();

    await expect(
      runPromptDeliveryClaim(sql, env, config, claim, { submit, reconcile: vi.fn() }, hooks)
    ).resolves.toMatchObject({
      kind: 'failed',
      reason: 'terminal_target',
      error: 'Project event wake source task binding changed',
    });
    expect(first).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(mailbox.getMessage(sql, 'event-wake-source-binding-changed')).toMatchObject({
      sourceTaskId: 'recovery-task-1',
      deliveryState: 'failed',
      terminalReason: 'terminal_target',
    });
  });

  it('passes an event wake source guard through adapter boundaries when D1 authority is live', async () => {
    const claim = acceptProjectEventWake('event-wake-live-source');
    const first = vi.fn().mockResolvedValue({ id: 'source-task-1' });
    const env = envWithSourceGuard(first);
    const expectedGuard = {
      taskId: 'source-task-1',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
      projectEventWake: {
        batchId: 'event-wake-live-source',
        subscriptionId: 'sub-event-wake',
      },
    };
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>(async (input) => {
      expect(input.sourceTaskGuard).toEqual(expectedGuard);
      await expect(input.beforeSideEffect?.()).resolves.toBeNull();
      return {
        kind: 'accepted',
        acpSessionId: 'acp-1',
        promptEpoch: Date.now(),
        runtimeIdentity: 'runtime-1',
        capabilities,
        receipt: null,
      };
    });

    await expect(
      runPromptDeliveryClaim(sql, env, config, claim, { submit, reconcile: vi.fn() }, hooks)
    ).resolves.toMatchObject({ kind: 'accepted' });
    // Authority and provider-wait reads both run before each side-effect boundary.
    expect(first).toHaveBeenCalled();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('accepts the recovery task as session owner while preserving the live source parent', async () => {
    const claim = acceptParentWake('parent-wake-recovery-owner');
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>().mockResolvedValue({
      kind: 'retry',
      reason: 'not_ready',
      error: 'replacement runtime is starting',
      runtimeIdentity: null,
      capabilities: null,
    });
    const env = envWithTaskRows([
      taskRow('parent-task-1', 'awaiting_followup', { chat_session_id: null }),
      taskRow('child-task-1', 'completed'),
      taskRow('recovery-task-1', 'queued', {
        recovery_source_task_id: 'parent-task-1',
        triggered_by: 'session-recovery',
      }),
    ]);

    await expect(
      runPromptDeliveryClaim(sql, env, config, claim, { submit, reconcile: vi.fn() }, hooks)
    ).resolves.toMatchObject({ kind: 'retry', reason: 'not_ready' });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('accepts parent wake delivery when a cancelled source is superseded by a live owner', async () => {
    const claim = acceptParentWake('parent-wake-cancelled-superseded');
    const env = envWithTaskRows([
      taskRow('parent-task-1', 'cancelled', {
        chat_session_id: null,
        superseded_by_task_id: 'recovery-task-1',
      }),
      taskRow('child-task-1', 'completed'),
      taskRow('recovery-task-1', 'in_progress', {
        recovery_source_task_id: 'parent-task-1',
        triggered_by: 'session-recovery',
      }),
    ]);
    const submit = acceptedSubmit();

    await expect(
      runPromptDeliveryClaim(sql, env, config, claim, { submit, reconcile: vi.fn() }, hooks)
    ).resolves.toMatchObject({ kind: 'accepted' });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('retries a parent wake when target validation storage is temporarily unavailable', async () => {
    const claim = acceptParentWake('parent-wake-read-retry');
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>();
    const env = {
      DATABASE: {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({ all: vi.fn().mockRejectedValue(new Error('D1 unavailable')) })),
        })),
      },
    } as never;

    await expect(
      runPromptDeliveryClaim(sql, env, config, claim, { submit, reconcile: vi.fn() }, hooks)
    ).resolves.toMatchObject({ kind: 'retry', reason: 'not_ready' });
    expect(submit).not.toHaveBeenCalled();
    expect(mailbox.getMessage(sql, 'parent-wake-read-retry')).toMatchObject({
      deliveryState: 'retry_wait',
      terminalReason: null,
    });
  });

  it('revalidates parent state inside the adapter boundary before side effects', async () => {
    const claim = acceptParentWake('parent-wake-race');
    let validationCount = 0;
    const all = vi.fn(async () => {
      validationCount++;
      return {
        results: [
          {
            id: 'parent-task-1',
            status: validationCount === 1 ? 'in_progress' : 'completed',
            chat_session_id: 'chat-1',
            parent_task_id: null,
          },
          {
            id: 'child-task-1',
            status: 'completed',
            chat_session_id: 'child-chat-1',
            parent_task_id: 'parent-task-1',
          },
        ],
      };
    });
    const env = {
      DATABASE: { prepare: vi.fn(() => ({ bind: vi.fn(() => ({ all })) })) },
    } as never;
    const sideEffect = vi.fn();
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>(async (input) => {
      const guarded = await input.beforeSideEffect?.();
      if (guarded) return guarded;
      sideEffect();
      throw new Error('guard unexpectedly allowed side effect');
    });

    await expect(
      runPromptDeliveryClaim(sql, env, config, claim, { submit, reconcile: vi.fn() }, hooks)
    ).resolves.toMatchObject({ kind: 'failed', reason: 'terminal_target' });
    expect(validationCount).toBe(2);
    expect(sideEffect).not.toHaveBeenCalled();
  });

  it('allows a queued parent wake when a child was reparented inside the same project', async () => {
    const claim = acceptParentWake('parent-wake-reparented');
    const env = envWithTaskRows([
      taskRow('parent-task-1', 'in_progress'),
      taskRow('child-task-1', 'completed', { parent_task_id: 'other-parent' }),
    ]);
    const submit = acceptedSubmit();

    await expect(
      runPromptDeliveryClaim(sql, env, config, claim, { submit, reconcile: vi.fn() }, hooks)
    ).resolves.toMatchObject({ kind: 'accepted' });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('fails a queued parent wake when a child is no longer in the project', async () => {
    const claim = acceptParentWake('parent-wake-missing-child');
    const env = envWithTaskRows([taskRow('parent-task-1', 'in_progress')]);
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>();

    await expect(
      runPromptDeliveryClaim(sql, env, config, claim, { submit, reconcile: vi.fn() }, hooks)
    ).resolves.toMatchObject({ kind: 'failed', reason: 'terminal_target' });
    expect(submit).not.toHaveBeenCalled();
  });

  it('keeps a cold-start busy delivery retryable at the attempt cap until TTL', () => {
    accept();
    let now = 10_000;

    for (let attempt = 0; attempt < config.maxAttempts + 2; attempt += 1) {
      const [claim] = claimDuePromptDeliveries(sql, config, now);
      expect(claim?.mode).toBe('submit');
      expect(
        applyPromptDeliveryResult(
          sql,
          claim!,
          {
            kind: 'retry',
            reason: 'not_ready',
            error: 'replacement agent is still starting',
            runtimeIdentity: 'runtime-1',
            capabilities,
          },
          config,
          now
        )
      ).toBe(true);

      const pending = mailbox.getMessage(sql, 'delivery-1');
      expect(pending?.deliveryState).toBe('retry_wait');
      expect(pending?.terminalReason).toBeNull();
      expect(pending?.deliveryAttempts).toBeLessThan(config.maxAttempts);
      now = pending!.nextAttemptAt!;
    }

    expect(expireDuePromptDeliveries(sql, config, 69_999)).toEqual({
      expired: 0,
      failed: 0,
      expiredWakeFailures: [],
    });
    expect(mailbox.getMessage(sql, 'delivery-1')?.deliveryState).toBe('retry_wait');
    // The chat is awake, so the person's lost message is reported for the chat to say so.
    expect(expireDuePromptDeliveries(sql, config, 70_000)).toEqual({
      expired: 1,
      failed: 0,
      expiredWakeFailures: [
        {
          deliveryId: 'delivery-1',
          targetSessionId: 'chat-1',
          sourceTaskId: null,
          lastError: 'replacement agent is still starting',
          terminalReason: 'ttl_expired',
          senderType: 'human',
          awake: true,
          maybeStarted: false,
        },
      ],
    });
    expect(mailbox.getMessage(sql, 'delivery-1')?.terminalReason).toBe('ttl_expired');
  });

  it('reconciles a stale in-flight attempt without replaying it', () => {
    accept();
    const [claim] = claimDuePromptDeliveries(sql, config, 10_000);
    expect(claim?.mode).toBe('submit');
    expect(markPromptDeliverySubmitting(sql, claim!, capabilities)).toBe(true);

    const [reconciliation] = claimDuePromptDeliveries(sql, config, 20_000);
    expect(reconciliation?.mode).toBe('reconcile');
    expect(reconciliation?.message.deliveryAttempts).toBe(2);
    expect(claimDuePromptDeliveries(sql, config, 20_000)).toHaveLength(0);
  });

  it('reclaims interrupted preparation and fences the previous attempt before sending', () => {
    accept();
    const original = claimDuePromptDeliveries(sql, config, 10_000)[0]!;
    const replacement = claimDuePromptDeliveries(sql, config, 20_000)[0]!;
    expect(replacement.mode).toBe('submit');
    expect(replacement.message.deliveryAttempts).toBe(2);
    expect(replacement.attemptId).not.toBe(original.attemptId);
    expect(markPromptDeliverySubmitting(sql, original, capabilities)).toBe(false);
    expect(markPromptDeliverySubmitting(sql, replacement, capabilities)).toBe(true);
    expect(markPromptDeliverySubmitting(sql, replacement, capabilities)).toBe(false);
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      runtimeIdentity: 'runtime-1',
      adapterProtocolVersion: 1,
      receiptSupported: true,
    });
  });

  it('reconciles legacy claims without a positive preparation checkpoint', () => {
    accept();
    claimDuePromptDeliveries(sql, config, 10_000);
    sql.exec('UPDATE session_inbox SET prompt_delivery_phase = NULL WHERE id = ?', 'delivery-1');
    expect(claimDuePromptDeliveries(sql, config, 20_000)[0]?.mode).toBe('reconcile');
  });

  it('prevents late preparation from sending after another alarm reclaims the attempt', async () => {
    let finishProbe!: (result: typeof capabilities) => void;
    preparationMocks.capabilities.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishProbe = resolve;
        })
    );
    preparationMocks.capabilities.mockResolvedValue(capabilities);
    preparationMocks.send.mockImplementation(async (...args) => {
      // The production transport calls this after token signing, just before fetch.
      await args[7]?.beforeExternalMutation?.();
      expect(
        db.prepare('SELECT prompt_delivery_phase, runtime_identity FROM session_inbox').get()
      ).toEqual({ prompt_delivery_phase: 'submitting', runtime_identity: 'runtime-1' });
      return acceptedPromptResponse('acp-1', 'delivery-1', 'runtime-1', Date.now());
    });
    const target = {
      workspace_id: 'workspace-1',
      user_id: 'user-1',
      workspace_status: 'running',
      node_id: 'node-1',
      node_status: 'running',
      node_health_status: 'healthy',
      node_runtime: 'vm',
      agent_session_id: 'acp-1',
      agent_session_status: 'running',
    };
    const env = {
      DATABASE: { prepare: () => ({ bind: () => ({ first: async () => target }) }) },
    } as never;
    const adapter = new DefaultVmPromptDeliveryAdapter(env);
    // A suspended preparation may outlive its lease, even before its timeout fires.
    const suspendedConfig = { ...config, backgroundTimeoutMs: config.receiptTimeoutMs * 3 };
    accept();
    const original = claimDuePromptDeliveries(sql, suspendedConfig)[0]!;
    const pending = runPromptDeliveryClaim(sql, env, suspendedConfig, original, adapter, hooks);
    await vi.advanceTimersByTimeAsync(config.receiptTimeoutMs);
    const replacement = claimDuePromptDeliveries(sql, suspendedConfig)[0]!;
    expect(replacement.mode).toBe('submit');
    finishProbe(capabilities);
    // The live claim fence rejects stale preparation before it reaches beforeSubmit.
    // Its result cannot retire or requeue the replacement's exact attempt.
    await expect(pending).resolves.toMatchObject({ kind: 'failed', reason: 'terminal_target' });
    expect(preparationMocks.send).not.toHaveBeenCalled();
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'delivering',
      attemptId: replacement.attemptId,
    });
    await expect(
      runPromptDeliveryClaim(sql, env, suspendedConfig, replacement, adapter, hooks)
    ).resolves.toMatchObject({ kind: 'accepted' });
    expect(preparationMocks.send).toHaveBeenCalledTimes(1);
    expect(mailbox.getMessage(sql, 'delivery-1')?.deliveryState).toBe('acked');
  });

  it.each([
    ['terminal_target', 'Target session completed'],
    ['dead_target', 'Target node is unavailable'],
  ] as const)('fails %s targets explicitly', (reason, error) => {
    accept();
    const [claim] = claimDuePromptDeliveries(sql, config, 10_000);
    expect(
      applyPromptDeliveryResult(
        sql,
        claim!,
        {
          kind: 'failed',
          reason,
          error,
          runtimeIdentity: null,
          capabilities: null,
        },
        config,
        10_100
      )
    ).toBe(true);

    const message = mailbox.getMessage(sql, 'delivery-1');
    expect(message?.deliveryState).toBe('failed');
    expect(message?.terminalReason).toBe(reason);
    expect(message?.lastError).toBe(error);
  });

  it.each([0, 25000])(
    'keeps the real upload claim while R2 preparation adds %ims',
    async (overhead) => {
      const attachment = {
        uploadId: 'lease-file',
        filename: 'lease.bin',
        size: 1,
        contentType: 'application/octet-stream',
      };
      acceptPromptDelivery(
        sql,
        {},
        {
          deliveryId: 'delivery-1',
          targetSessionId: 'chat-1',
          displayContent: 'Read file',
          senderType: 'human',
          senderId: 'user-1',
          sourceKind: 'user_followup',
          ttlMs: 300000,
          metadata: { attachments: [attachment] },
        },
        10000
      );
      const target = {
        workspace_id: 'workspace-1',
        user_id: 'user-1',
        workspace_status: 'running',
        node_id: 'node-1',
        node_status: 'running',
        node_health_status: 'healthy',
        agent_version: 'v1',
        node_runtime: 'vm',
        agent_session_id: 'acp-1',
        agent_session_status: 'running',
      };
      const source = {
        size: 1,
        httpMetadata: { contentType: attachment.contentType },
        body: new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([7]));
            c.close();
          },
        }),
      };
      const runtimeEnv = {
        BASE_DOMAIN: 'example.test',
        VM_AGENT_PROTOCOL: 'http',
        DATABASE: { prepare: () => ({ bind: () => ({ first: async () => target }) }) },
        R2: {
          head: async () => {
            vi.setSystemTime(10000 + overhead);
            return { size: 1 };
          },
          get: async () => source,
        },
      } as never;
      preparationMocks.capabilities.mockResolvedValue(capabilities);
      preparationMocks.send.mockImplementation(async (_n, _w, _a, _p, _e, _u, _m, options) => {
        await options?.beforeExternalMutation?.();
        return acceptedPromptResponse('acp-1', 'delivery-1', 'runtime-1', Date.now());
      });
      const leaseConfig = { ...config, attachmentTransferTimeoutMs: 60000 };
      const claim = claimDuePromptDeliveries(sql, leaseConfig, 10000)[0]!;
      const reclaimed: string[] = [];
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const body = input instanceof Request ? input.body : init?.body;
        await new Response(body as BodyInit).arrayBuffer();
        vi.setSystemTime(overhead ? 75000 : 69000);
        reclaimed.push(
          ...claimDuePromptDeliveries(sql, leaseConfig, Date.now()).map((c) => c.attemptId)
        );
        vi.setSystemTime(69000 + overhead);
        return Response.json({ files: [] });
      });
      try {
        const result = await runPromptDeliveryClaim(
          sql,
          runtimeEnv,
          leaseConfig,
          claim,
          new DefaultVmPromptDeliveryAdapter(runtimeEnv),
          hooks
        );
        expect(reclaimed).toEqual([]);
        expect(result, JSON.stringify(result)).toMatchObject({ kind: 'accepted' });
        expect(mailbox.getMessage(sql, 'delivery-1')?.deliveryState).toBe('acked');
        expect(preparationMocks.send).toHaveBeenCalledTimes(1);
      } finally {
        fetch.mockRestore();
      }
    }
  );

  it.each(['current', 'replaced', 'submitting', 'retired'] as const)(
    'renews only the owned preparing claim (%s)',
    (kind) => {
      accept();
      const claim = claimDuePromptDeliveries(sql, config, 10000)[0]!;
      if (kind === 'replaced')
        expect(claimDuePromptDeliveries(sql, config, 20000)[0]?.attemptId).not.toBe(
          claim.attemptId
        );
      if (kind === 'submitting')
        expect(markPromptDeliverySubmitting(sql, claim, capabilities)).toBe(true);
      if (kind === 'retired')
        sql.exec("UPDATE session_inbox SET delivery_state='expired' WHERE id=?", claim.message.id);
      const before = mailbox.getMessage(sql, claim.message.id)!.nextAttemptAt;
      expect(
        renewPromptAttachmentLease(sql, claim.message.id, claim.attemptId, config, 25000)
      ).toBe(kind === 'current');
      expect(mailbox.getMessage(sql, claim.message.id)!.nextAttemptAt).toBe(
        kind === 'current' ? 90000 : before
      );
    }
  );

  it('raises a visible wake failure when a real claim applies wake_refused', async () => {
    sql.exec(
      "UPDATE chat_sessions SET status = 'sleeping', task_id = 'task-1' WHERE id = 'chat-1'"
    );
    accept('wake-refused');
    const [claim] = claimDuePromptDeliveries(sql, config, 10_000);
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>().mockResolvedValue({
      kind: 'failed',
      reason: 'wake_refused',
      error: 'The retained sleep snapshot has expired. (snapshot_expired)',
      runtimeIdentity: null,
      capabilities: null,
    });

    await expect(
      runPromptDeliveryClaim(sql, {}, config, claim!, { submit, reconcile: vi.fn() }, hooks)
    ).resolves.toMatchObject({ kind: 'failed', reason: 'wake_refused' });

    expect(mailbox.getMessage(sql, 'wake-refused')).toMatchObject({
      deliveryState: 'failed',
      terminalReason: 'wake_refused',
    });
    // The failure is one inbox error item (slice E), never an attention marker.
    expect(fileWakeFailure).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ projectId: 'project-1', sessionId: 'chat-1' })
    );
    expect(sql.exec(`SELECT COUNT(*) AS n FROM session_attention_markers`).toArray()[0]).toEqual({
      n: 0,
    });
    expect(
      sql
        .exec(
          `SELECT role, content
             FROM chat_messages
            WHERE session_id = 'chat-1'
            ORDER BY sequence DESC
            LIMIT 1`
        )
        .toArray()[0]
    ).toEqual({
      role: 'system',
      content: 'Wake failed: The retained sleep snapshot has expired. (snapshot_expired)',
    });
    expect(hooks.broadcastEvent).toHaveBeenCalledWith(
      'session.wake_failed',
      expect.objectContaining({ sessionId: 'chat-1', reason: 'wake_refused' }),
      'chat-1'
    );
    expect(hooks.broadcastEvent).toHaveBeenCalledWith(
      'message.new',
      expect.objectContaining({ sessionId: 'chat-1', role: 'system' }),
      'chat-1'
    );
    expect(hooks.scheduleSummarySync).toHaveBeenCalled();
  });

  it('posts no second chat message while the wake failure item is still open', async () => {
    sql.exec(
      "UPDATE chat_sessions SET status = 'sleeping', task_id = 'task-1' WHERE id = 'chat-1'"
    );
    fileWakeFailure.mockResolvedValue({ ref: 'ask:a1', id: 'a1', created: false });
    accept('wake-refused-again');
    const [claim] = claimDuePromptDeliveries(sql, config, 10_000);
    const before = sql.exec(`SELECT COUNT(*) AS n FROM chat_messages`).toArray()[0];
    await runPromptDeliveryClaim(
      sql,
      {},
      config,
      claim!,
      {
        submit: vi.fn<VmPromptDeliveryAdapter['submit']>().mockResolvedValue({
          kind: 'failed',
          reason: 'wake_refused',
          error: 'still refused',
          runtimeIdentity: null,
          capabilities: null,
        }),
        reconcile: vi.fn(),
      },
      hooks
    );
    // Liveness: the item was updated for this failure.
    expect(fileWakeFailure).toHaveBeenCalledTimes(1);
    expect(sql.exec(`SELECT COUNT(*) AS n FROM chat_messages`).toArray()[0]).toEqual(before);
    expect(hooks.broadcastEvent).not.toHaveBeenCalledWith(
      'session.wake_failed',
      expect.anything(),
      'chat-1'
    );
  });

  it('marks cross-runtime uncertainty ambiguous and never requeues it', () => {
    accept();
    const [claim] = claimDuePromptDeliveries(sql, config, 10_000);
    expect(
      applyPromptDeliveryResult(
        sql,
        claim!,
        {
          kind: 'ambiguous',
          reason: 'runtime_changed',
          error: 'runtime identity changed',
          runtimeIdentity: 'runtime-2',
          capabilities,
          receipt: null,
        },
        config,
        10_100
      )
    ).toBe(true);

    const message = mailbox.getMessage(sql, 'delivery-1');
    expect(message?.deliveryState).toBe('ambiguous');
    expect(message?.terminalReason).toBe('runtime_changed');
    expect(claimDuePromptDeliveries(sql, config, 100_000)).toHaveLength(0);
  });

  it('expires by TTL and fails exhausted attempts without claiming either row', () => {
    accept('ttl-delivery', 100);
    accept('attempt-delivery');
    sql.exec(
      `UPDATE session_inbox SET delivery_attempts = ? WHERE id = 'attempt-delivery'`,
      config.maxAttempts
    );

    // Only the TTL expiry is reported; the exhausted row fails without an expiry notice.
    expect(expireDuePromptDeliveries(sql, config, 10_100)).toEqual({
      expired: 1,
      failed: 1,
      expiredWakeFailures: [
        {
          deliveryId: 'ttl-delivery',
          targetSessionId: 'chat-1',
          sourceTaskId: null,
          lastError: null,
          terminalReason: 'ttl_expired',
          senderType: 'human',
          awake: true,
          maybeStarted: false,
        },
      ],
    });
    expect(mailbox.getMessage(sql, 'ttl-delivery')?.deliveryState).toBe('expired');
    expect(mailbox.getMessage(sql, 'attempt-delivery')?.deliveryState).toBe('failed');
    expect(claimDuePromptDeliveries(sql, config, 10_100)).toHaveLength(0);
  });

  it('keeps a prompt accepted during TTL expiry unconfirmed through the real runner and alarm', async () => {
    const accepted = accept('delivery-1', 100);
    const claim = claimDuePromptDeliveries(sql, config, 10_000)[0]!;
    let started!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish!: (value: Awaited<ReturnType<VmPromptDeliveryAdapter['submit']>>) => void;
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>().mockImplementation(async (input) => {
      expect(input.beforeSubmit(capabilities)).toBe(true);
      started();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const adapter = { submit, reconcile: vi.fn() };
    const pending = runPromptDeliveryClaim(sql, {}, config, claim, adapter, hooks);
    await began;
    vi.setSystemTime(10_100);
    const waitUntil = vi.fn((promise: Promise<unknown>) => promise);
    const broadcastEvent = vi.fn();
    const alarmHooks = {
      ...hooks,
      getProjectId: () => 'project-1',
      transactionSync: <T>(fn: () => T) => fn(),
      waitUntil,
      broadcastEvent,
    };
    processPromptDeliveryAlarm(sql, {}, alarmHooks);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    expect(
      broadcastEvent.mock.calls.filter(([type]) => type === 'mailbox.delivery_updated')
    ).toEqual([
      [
        'mailbox.delivery_updated',
        expect.objectContaining({
          promptMessageId: accepted.transcriptMessageId,
          deliveryState: 'ambiguous',
        }),
        'chat-1',
      ],
    ]);
    expect(broadcastEvent.mock.calls.filter(([type]) => type === 'message.new')).toEqual([
      [
        'message.new',
        expect.objectContaining({
          role: 'system',
          content: expect.stringContaining('SAM could not confirm in time'),
        }),
        'chat-1',
      ],
    ]);
    finish({
      kind: 'accepted',
      acpSessionId: 'acp-1',
      promptEpoch: 1,
      runtimeIdentity: 'runtime-1',
      capabilities,
      receipt: null,
    });
    await pending;
    expect(mailbox.getMessage(sql, 'delivery-1')?.deliveryState).toBe('ambiguous');
    expect(claimDuePromptDeliveries(sql, config)).toEqual([]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(adapter.reconcile).not.toHaveBeenCalled();
  });

  it.each(
    (['delivering', 'retry_wait'] as const).flatMap((state) =>
      (['active', 'sleeping'] as const).map((sessionStatus) => ({ state, sessionStatus }))
    )
  )(
    'expires $state possible sends truthfully in $sessionStatus chats',
    ({ state, sessionStatus }) => {
      for (const phase of ['preparing', 'submitting', null]) {
        const id = `ttl-${state}-${phase}`;
        const accepted = accept(id, 100);
        const claim = claimDuePromptDeliveries(sql, config, 10_000)[0]!;
        expect(claim.message.id).toBe(id);
        sql.exec(
          'UPDATE session_inbox SET delivery_state=?, prompt_delivery_phase=? WHERE id=?',
          state,
          phase,
          id
        );
        if (phase === null)
          sql.exec('UPDATE session_inbox SET attempt_started_at=NULL WHERE id=?', id);
        const retired = vi.fn();
        sql.exec("UPDATE chat_sessions SET status=? WHERE id='chat-1'", sessionStatus);
        const expired = expireDuePromptDeliveries(sql, config, 10_100, retired);
        expect(expired.expiredWakeFailures).toHaveLength(
          sessionStatus === 'active' || phase === 'preparing' ? 1 : 0
        );
        if (sessionStatus === 'active')
          expect(expired.expiredWakeFailures[0]).toMatchObject({
            awake: true,
            maybeStarted: phase !== 'preparing',
          });
        sql.exec("UPDATE chat_sessions SET status='active' WHERE id='chat-1'");
        const expected = phase === 'preparing' ? 'expired' : 'ambiguous';
        expect(mailbox.getMessage(sql, id)).toMatchObject({
          deliveryState: expected,
          terminalReason: 'ttl_expired',
        });
        expect(
          sql
            .exec(
              'SELECT tool_metadata FROM chat_messages WHERE id=?',
              accepted.transcriptMessageId
            )
            .toArray()[0]?.tool_metadata
        ).toContain(`"deliveryState":"${expected}"`);
        expect(retired).toHaveBeenCalledExactlyOnceWith(id);
        expect(
          applyPromptDeliveryResult(
            sql,
            claim,
            {
              kind: 'accepted',
              runtimeIdentity: 'runtime-1',
              capabilities,
              receipt: null,
              acpSessionId: 'acp-1',
              promptEpoch: 1,
            },
            config,
            10_101
          )
        ).toBe(false);
        expect(claimDuePromptDeliveries(sql, config, 10_101)).toEqual([]);
      }
    }
  );

  it.each(['preparing', 'submitting', null])(
    'keeps possible sends unconfirmed when the configured attempt cap shrinks (phase=%s)',
    (phase) => {
      accept();
      const claim = claimDuePromptDeliveries(sql, config, 10_000)[0]!;
      sql.exec(
        "UPDATE session_inbox SET delivery_state='retry_wait',prompt_delivery_phase=?,delivery_attempts=? WHERE id=?",
        phase,
        config.maxAttempts + 1,
        claim.message.id
      );
      expireDuePromptDeliveries(sql, config, 10_001);
      expect(mailbox.getMessage(sql, claim.message.id)?.deliveryState).toBe(
        phase === 'preparing' ? 'failed' : 'ambiguous'
      );
      expect(claimDuePromptDeliveries(sql, config, 10_001)).toEqual([]);
    }
  );

  it('gives a live attachment its transfer budget before reclaim, including a configured override', () => {
    acceptPromptDelivery(
      sql,
      {},
      {
        deliveryId: 'large-file',
        targetSessionId: 'chat-1',
        displayContent: 'Read the synthetic file',
        senderType: 'human',
        senderId: 'user-1',
        sourceKind: 'user_followup',
        ttlMs: 300_000,
        metadata: {
          attachments: [
            {
              uploadId: 'synthetic',
              filename: 'synthetic.bin',
              size: 50 * 1024 * 1024,
              contentType: 'application/octet-stream',
            },
          ],
        },
      },
      Date.now()
    );
    const attachmentConfig = { ...config, attachmentTransferTimeoutMs: 90_000 };
    claimDuePromptDeliveries(sql, attachmentConfig, Date.now());
    // 90s file transfer + 5s target preparation; a 10s receipt probe must not reclaim it.
    expect(computePromptDeliveryAlarmTime(sql, attachmentConfig, Date.now())).toBe(105_000);
    expect(claimDuePromptDeliveries(sql, attachmentConfig, 104_999)).toEqual([]);
    expect(
      claimDuePromptDeliveries(sql, attachmentConfig, 105_000)[0]?.message.deliveryAttempts
    ).toBe(2);
  });

  it('fails the last recorded attachment error without laundering its attempt budget', async () => {
    accept('delivery-1', config.ttlMs, 'user_followup', {
      attachments: [
        {
          uploadId: 'recorded-file',
          filename: 'synthetic.bin',
          size: 4,
          contentType: 'application/octet-stream',
        },
      ],
    });
    const submit = vi.fn<VmPromptDeliveryAdapter['submit']>().mockImplementation(async (input) => {
      expect(input.beforeAttachmentTransfer?.()).toBe(true);
      return {
        kind: 'retry',
        reason: 'attachment_transfer',
        error: 'Synthetic transfer deadline',
        runtimeIdentity: null,
        capabilities: null,
      };
    });
    const adapter = { submit, reconcile: vi.fn() };
    for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
      const [claim] = claimDuePromptDeliveries(sql, config);
      expect(claim?.message.deliveryAttempts).toBe(attempt);
      const result = await runPromptDeliveryClaim(sql, {}, config, claim!, adapter, hooks);
      expect(result.kind).toBe(attempt === config.maxAttempts ? 'failed' : 'retry');
      if (attempt < config.maxAttempts)
        vi.setSystemTime(mailbox.getMessage(sql, 'delivery-1')!.nextAttemptAt!);
    }
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'failed',
      deliveryAttempts: config.maxAttempts,
    });
    expect(claimDuePromptDeliveries(sql, config)).toEqual([]);
    expect(submit).toHaveBeenCalledTimes(config.maxAttempts);
    expect(adapter.reconcile).not.toHaveBeenCalled();
  });

  it('only labels initial attachment feedback from the currently linked workspace', () => {
    const accepted = acceptPromptDelivery(
      sql,
      {},
      {
        deliveryId: 'initial-scope',
        targetSessionId: 'chat-1',
        displayContent: 'Read this file',
        senderType: 'human',
        senderId: 'user-1',
        sourceKind: 'user_followup',
        ttlMs: config.ttlMs,
        metadata: {
          attachments: [
            {
              uploadId: 'synthetic',
              filename: 'tiny.bin',
              size: 1,
              contentType: 'application/octet-stream',
            },
          ],
        },
      }
    );
    expect(labelInitialAttachmentDelivery(sql, 'chat-1', 'workspace-1', 'failed')).toBe(
      accepted.transcriptMessageId
    );
    expect(labelInitialAttachmentDelivery(sql, 'chat-1', 'stale-workspace', 'queued')).toBeNull();
    expect(
      sql
        .exec('SELECT tool_metadata FROM chat_messages WHERE id=?', accepted.transcriptMessageId)
        .toArray()[0]?.tool_metadata
    ).toContain('"deliveryState":"failed"');
    expect(labelInitialAttachmentDelivery(sql, 'chat-1', 'workspace-1', 'queued')).toBe(
      accepted.transcriptMessageId
    );
  });

  it('raises a visible wake failure when the real alarm expires a sleeping wake delivery', async () => {
    sql.exec(
      "UPDATE chat_sessions SET status = 'sleeping', task_id = 'task-1' WHERE id = 'chat-1'"
    );
    accept('ttl-wake', 100, 'user_followup');
    const waitUntil = vi.fn((promise: Promise<unknown>) => void promise.catch(() => undefined));
    const alarmHooks = {
      getProjectId: () => 'project-1',
      transactionSync: <T>(callback: () => T) => callback(),
      waitUntil,
      recalculateAlarm: vi.fn(async () => {}),
      scheduleSummarySync: vi.fn(),
      broadcastEvent: vi.fn(),
      armIdleCleanup: vi.fn(),
      nudgeDeliveries: vi.fn((chatSessionId: string) =>
        nudgePromptDeliveriesForTarget(sql, chatSessionId)
      ),
    };

    vi.setSystemTime(10_100);
    processPromptDeliveryAlarm(sql, {}, alarmHooks);
    // Filing the item is a D1 write, run through `waitUntil` after the synchronous step.
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

    expect(mailbox.getMessage(sql, 'ttl-wake')).toMatchObject({
      deliveryState: 'expired',
      terminalReason: 'ttl_expired',
    });
    expect(fileWakeFailure).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ projectId: 'project-1', sessionId: 'chat-1' })
    );
    expect(sql.exec(`SELECT COUNT(*) AS n FROM session_attention_markers`).toArray()[0]).toEqual({
      n: 0,
    });
    expect(
      sql
        .exec(
          `SELECT role, content FROM chat_messages WHERE session_id = 'chat-1' ORDER BY sequence DESC LIMIT 1`
        )
        .toArray()[0]
    ).toEqual({
      role: 'system',
      content:
        'Wake failed: SAM retried the wake until the delivery expired, but the session did not wake.',
    });
    expect(alarmHooks.broadcastEvent).toHaveBeenCalledWith(
      'session.wake_failed',
      expect.objectContaining({ sessionId: 'chat-1', reason: 'ttl_expired' }),
      'chat-1'
    );
    expect(alarmHooks.broadcastEvent).toHaveBeenCalledWith(
      'message.new',
      expect.objectContaining({ sessionId: 'chat-1', role: 'system' }),
      'chat-1'
    );
    expect(alarmHooks.scheduleSummarySync).toHaveBeenCalled();
  });

  it.each([false, true])(
    'the real alarm broadcasts exhausted files or expired possible sends once (possibleSend=%s)',
    async (possibleSend) => {
      const actualConfig = possibleSend
        ? config
        : { ...config, receiptTimeoutMs: 1_000, attachmentTransferTimeoutMs: 1_000 };
      const accepted = accept(
        'delivery-1',
        config.ttlMs,
        'user_followup',
        possibleSend
          ? undefined
          : {
              attachments: [
                {
                  uploadId: 'alarm-file',
                  filename: 'synthetic.bin',
                  size: 4,
                  contentType: 'application/octet-stream',
                },
              ],
            }
      );
      const lease = possibleSend
        ? config.receiptTimeoutMs
        : actualConfig.backgroundTimeoutMs + 1_000;
      let claim = claimDuePromptDeliveries(sql, actualConfig, Date.now())[0]!;
      if (possibleSend) expect(markPromptDeliverySubmitting(sql, claim, capabilities)).toBe(true);
      else
        expect(
          renewPromptAttachmentLease(sql, claim.message.id, claim.attemptId, actualConfig)
        ).toBe(true);
      for (let attempt = 2; attempt <= config.maxAttempts; attempt++) {
        vi.setSystemTime(10_000 + lease * (attempt - 1));
        claim = claimDuePromptDeliveries(sql, actualConfig, Date.now())[0]!;
        if (!possibleSend)
          expect(
            renewPromptAttachmentLease(sql, claim.message.id, claim.attemptId, actualConfig)
          ).toBe(true);
      }
      const waitUntil = vi.fn((promise: Promise<unknown>) => void promise.catch(() => undefined));
      const broadcastEvent = vi.fn();
      const alarmHooks = {
        getProjectId: () => 'project-1',
        transactionSync: <T>(callback: () => T) => callback(),
        waitUntil,
        recalculateAlarm: vi.fn(async () => {}),
        scheduleSummarySync: vi.fn(),
        broadcastEvent,
        armIdleCleanup: vi.fn(),
        nudgeDeliveries: vi.fn(() => 0),
      };
      const alarmEnv = {
        PROMPT_DELIVERY_MAX_ATTEMPTS: String(config.maxAttempts),
        PROMPT_DELIVERY_RECEIPT_TIMEOUT_MS: String(actualConfig.receiptTimeoutMs),
        ATTACHMENT_TRANSFER_TIMEOUT_MS: String(actualConfig.attachmentTransferTimeoutMs ?? 60_000),
      };
      vi.setSystemTime(
        possibleSend ? accepted.message.expiresAt! : 10_000 + lease * config.maxAttempts
      );
      processPromptDeliveryAlarm(sql, alarmEnv, alarmHooks);
      await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
      expect(broadcastEvent).toHaveBeenCalledWith(
        'mailbox.delivery_updated',
        expect.objectContaining({
          promptMessageId: accepted.transcriptMessageId,
          deliveryState: possibleSend ? 'ambiguous' : 'failed',
        }),
        'chat-1'
      );
      expect(
        broadcastEvent.mock.calls.filter(([type]) => type === 'mailbox.delivery_updated')
      ).toHaveLength(1);
      expect(mailbox.getMessage(sql, 'delivery-1')?.deliveryAttempts).toBe(config.maxAttempts);
      broadcastEvent.mockClear();
      processPromptDeliveryAlarm(sql, alarmEnv, alarmHooks);
      expect(broadcastEvent).not.toHaveBeenCalled();
      expect(claimDuePromptDeliveries(sql, config)).toEqual([]);
      accept('next-message');
      expect(claimDuePromptDeliveries(sql, config)[0]?.message.id).toBe('next-message');
    }
  );

  it('keeps durable delivery states out of the legacy mailbox expiry sweep', () => {
    accept('durable-expired', 100, 'agent_mailbox');
    accept('durable-exhausted', config.ttlMs, 'agent_mailbox');
    mailbox.enqueueMessage(sql, {
      id: 'legacy-expired',
      targetSessionId: 'chat-1',
      sourceTaskId: null,
      senderType: 'system',
      senderId: null,
      messageClass: 'deliver',
      content: 'legacy mailbox delivery',
      sourceKind: 'agent_mailbox',
      ttlMs: 100,
      now: 10_000,
    });
    sql.exec(
      `UPDATE session_inbox SET delivery_attempts = ? WHERE id = 'durable-exhausted'`,
      config.maxAttempts
    );

    vi.setSystemTime(10_100);
    expect(mailbox.expireStaleMessages(sql, config.maxAttempts)).toBe(1);
    expect(mailbox.getMessage(sql, 'durable-expired')?.deliveryState).toBe('queued');
    expect(mailbox.getMessage(sql, 'durable-exhausted')?.deliveryState).toBe('queued');
    expect(mailbox.getMessage(sql, 'legacy-expired')?.deliveryState).toBe('expired');

    expect(expireDuePromptDeliveries(sql, config, 10_100)).toEqual({
      expired: 1,
      failed: 1,
      expiredWakeFailures: [],
    });
    expect(mailbox.getMessage(sql, 'durable-expired')?.terminalReason).toBe('ttl_expired');
    expect(mailbox.getMessage(sql, 'durable-exhausted')?.terminalReason).toBe(
      'max_attempts_exceeded'
    );
  });

  // ─── Stop-and-deliver (urgent delivery phase 1) ────────────────────────────

  const busyTargetRow = {
    workspace_id: 'workspace-1',
    user_id: 'user-1',
    workspace_status: 'running',
    node_id: 'node-1',
    node_status: 'running',
    node_health_status: 'healthy',
    agent_version: 'v1',
    node_runtime: 'vm',
    agent_session_id: 'acp-1',
    agent_session_status: 'running',
    agent_session_updated_at: '2026-08-09T00:00:00Z',
  };

  function seedBusyTargetSession() {
    sql.exec(
      `INSERT INTO acp_sessions (id, chat_session_id, status)
       VALUES ('acp-1', 'chat-1', 'running')`
    );
    sessionState.upsertActivityState(sql, 'acp-1', {
      activity: 'prompting',
      observedAt: 9_000,
      promptStartedAt: 9_000,
      source: 'vm_report',
    });
  }

  function busyEnv() {
    return {
      DATABASE: {
        prepare: () => ({ bind: () => ({ first: async () => busyTargetRow }) }),
      },
    } as never;
  }

  function mockBusySubmit() {
    preparationMocks.capabilities.mockResolvedValue(capabilities);
    preparationMocks.send.mockRejectedValue(
      new NodeAgentHttpError(
        409,
        JSON.stringify({
          status: 'not_ready',
          sessionId: 'acp-1',
          receipt: {
            deliveryId: 'delivery-1',
            state: 'accepted',
            runtimeIdentity: 'runtime-1',
            acceptedAt: 1_786_312_800_123,
            completedAt: null,
          },
        })
      )
    );
  }

  async function runBusyClaim(messageClass: 'interrupt' | 'deliver') {
    acceptPromptDelivery(
      sql,
      {},
      {
        deliveryId: 'delivery-1',
        targetSessionId: 'chat-1',
        displayContent: 'stop doing that',
        deliveryContent: 'stop doing that',
        sourceTaskId: 'task-2',
        senderType: 'agent',
        senderId: 'workspace-2',
        messageClass,
        sourceKind: 'agent_mailbox',
        ttlMs: config.ttlMs,
      },
      Date.now()
    );
    const claim = claimDuePromptDeliveries(sql, config)[0]!;
    const env = busyEnv();
    const attempt = runPromptDeliveryClaim(
      sql,
      env,
      config,
      claim,
      new DefaultVmPromptDeliveryAdapter(env),
      hooks
    );
    await vi.advanceTimersByTimeAsync(config.backgroundTimeoutMs);
    return attempt;
  }

  it('stops a busy turn for an interrupt-class claim and parks the delivery for retry', async () => {
    seedBusyTargetSession();
    mockBusySubmit();
    preparationMocks.cancel.mockResolvedValue({ success: true, status: 200 });

    await expect(runBusyClaim('interrupt')).resolves.toMatchObject({
      kind: 'retry',
      reason: 'busy',
    });

    // The stop used the existing cancel transport against the resolved target,
    // with the background timeout tier (this runs in the DO alarm context).
    expect(preparationMocks.cancel).toHaveBeenCalledTimes(1);
    expect(preparationMocks.cancel).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'acp-1',
      expect.anything(),
      'user-1',
      { requestTimeoutMs: config.backgroundTimeoutMs }
    );

    // The turn end was recorded from the control plane with the turn_start
    // guard semantics — the session is idle, not stopped.
    expect(sessionState.getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'idle',
      activitySource: 'control_plane',
      activityReason: 'cancelled',
      promptStartedAt: null,
    });

    // Provenance for this specific path stays diagnosable, including the
    // rule-49 observation instant captured before the VM call.
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM activity_events
           WHERE event_type = 'prompt_delivery.turn_interrupted' AND session_id = 'chat-1'`
        )
        .get()
    ).toEqual({ count: 1 });
    const provenance = db
      .prepare(
        `SELECT payload FROM activity_events
           WHERE event_type = 'prompt_delivery.turn_interrupted' AND session_id = 'chat-1'`
      )
      .get() as { payload: string };
    expect(JSON.parse(provenance.payload)).toMatchObject({
      deliveryId: 'delivery-1',
      messageClass: 'interrupt',
      targetAgentSessionId: 'acp-1',
      observedAt: expect.any(Number),
    });
    expect(
      (JSON.parse(provenance.payload) as { observedAt: number }).observedAt
    ).toBeLessThanOrEqual(Date.now());

    // The turn-end fan-out released the queue surface and re-armed idle.
    expect(hooks.nudgeDeliveries).toHaveBeenCalledWith('chat-1');
    expect(hooks.armIdleCleanup).toHaveBeenCalledWith('chat-1');
    expect(hooks.broadcastEvent).toHaveBeenCalledWith(
      'session.activity',
      expect.objectContaining({ sessionId: 'chat-1', activity: 'idle' }),
      'chat-1'
    );

    // The urgent delivery parked in retry_wait and was then re-nudged due
    // immediately: it was still `delivering` when the turn-end fan-out ran, so
    // without this release a nudged lower-urgency sibling could be claimed as
    // the next prompt ahead of the urgent message that caused the stop.
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'retry_wait',
      terminalReason: null,
      // The runner settles at t=10_000 before the advanced clock reaches
      // t=15_000, so the re-nudge pins the attempt to the stop instant.
      nextAttemptAt: 10_000,
    });
  });

  it('does not stop a busy turn for informational classes', async () => {
    seedBusyTargetSession();
    mockBusySubmit();

    await expect(runBusyClaim('deliver')).resolves.toMatchObject({
      kind: 'retry',
      reason: 'busy',
    });

    expect(preparationMocks.cancel).not.toHaveBeenCalled();
    expect(sessionState.getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'prompting',
    });
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM activity_events WHERE event_type = 'prompt_delivery.turn_interrupted'`
        )
        .get()
    ).toEqual({ count: 0 });
    // No turn ended and no stop happened, so nothing nudged the queue: the
    // informational delivery keeps its ordinary backoff.
    expect(hooks.nudgeDeliveries).not.toHaveBeenCalled();
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'retry_wait',
      nextAttemptAt: 10_000 + config.retryBaseMs,
    });
  });

  it('sends a refused prompt again when the VM could not record its turn, stopping nothing', async () => {
    // The VM's exact refusal (shared fixture `notSavedPrompt`, written by `writeTurnNotSavedResponse`
    // in packages/vm-agent): no turn is running and the receipt is open, with acceptedAt set. Order
    // is fixed: the first submit is refused, the retry is accepted. The row comes back as a fresh
    // submit with no receipt read; an urgent class must not stop a turn that does not exist, and
    // keeps its ordinary backoff rather than being re-nudged at a VM that cannot save.
    const fixture = JSON.parse(
      readFileSync(
        new URL(
          '../../../../../tests/fixtures/durable-execution-protocol-v1.json',
          import.meta.url
        ),
        'utf8'
      )
    ) as { notSavedPrompt: { receipt: Record<string, unknown> } & Record<string, unknown> };
    preparationMocks.capabilities.mockResolvedValue(capabilities);
    preparationMocks.send
      .mockRejectedValueOnce(
        new NodeAgentHttpError(
          409,
          JSON.stringify({
            ...fixture.notSavedPrompt,
            sessionId: 'acp-1',
            receipt: {
              ...fixture.notSavedPrompt.receipt,
              deliveryId: 'delivery-1',
              runtimeIdentity: 'runtime-1',
            },
          })
        )
      )
      .mockImplementationOnce(async () =>
        acceptedPromptResponse('acp-1', 'delivery-1', 'runtime-1', Date.now())
      );

    await expect(runBusyClaim('interrupt')).resolves.toMatchObject({
      kind: 'retry',
      reason: 'not_ready',
    });
    expect(preparationMocks.cancel).not.toHaveBeenCalled();
    expect(hooks.nudgeDeliveries).not.toHaveBeenCalled();
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'retry_wait',
      terminalReason: null,
      acceptedAt: null,
      nextAttemptAt: 10_000 + config.retryBaseMs,
    });

    await vi.advanceTimersByTimeAsync(config.retryMaxMs);
    const retry = claimDuePromptDeliveries(sql, config)[0]!;
    expect(retry.mode).toBe('submit');
    const env = busyEnv();
    await expect(
      runPromptDeliveryClaim(
        sql,
        env,
        config,
        retry,
        new DefaultVmPromptDeliveryAdapter(env),
        hooks
      )
    ).resolves.toMatchObject({ kind: 'accepted' });
    expect(preparationMocks.send).toHaveBeenCalledTimes(2);
    expect(preparationMocks.cancel).not.toHaveBeenCalled();
    expect(
      preparationMocks.capabilities.mock.calls.some((call) =>
        JSON.stringify(call).includes('receipt')
      )
    ).toBe(false);
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({ terminalReason: null });
    expect(mailbox.getMessage(sql, 'delivery-1')?.acceptedAt).not.toBeNull();
  });

  it.each([
    { state: 'completed' as const, activity: 'idle' },
    // Control: a turn still running is the chat's current turn.
    { state: 'in_flight' as const, activity: 'prompting' },
  ])(
    'marks the chat working for a duplicate only while its turn runs ($state)',
    async ({ state, activity }) => {
      // Order is fixed, as on a wake whose fresh agent took the queued message at admission: the
      // agent answered and reported idle before the runner's retry heard "duplicate".
      seedBusyTargetSession();
      sessionState.upsertActivityState(sql, 'acp-1', {
        activity: 'idle',
        observedAt: 9_500,
        source: 'vm_report',
      });
      expect(sessionState.getSessionState(sql, 'acp-1')).toMatchObject({ activity: 'idle' });
      preparationMocks.capabilities.mockResolvedValue(capabilities);
      preparationMocks.send.mockImplementationOnce(async () => ({
        status: 'duplicate',
        sessionId: 'acp-1',
        receipt: {
          deliveryId: 'delivery-1',
          state,
          runtimeIdentity: 'runtime-1',
          acceptedAt: 9_000,
          completedAt: state === 'completed' ? 9_400 : null,
        },
      }));

      await expect(runBusyClaim('deliver')).resolves.toMatchObject({ kind: 'accepted' });
      expect(mailbox.getMessage(sql, 'delivery-1')?.acceptedAt).not.toBeNull();
      expect(sessionState.getSessionState(sql, 'acp-1')).toMatchObject({ activity });
    }
  );

  it('sends a prompt again when the refusal was lost and the receipt shows it was never taken', async () => {
    // Order is fixed: the refusal's reply is lost (the transport fails after the VM refused), so the
    // adapter reads the receipt. The VM's stored record for a prompt it never took is the shared
    // fixture `unclaimedReceipt` (still accepted, no runtime identity), produced by its real store
    // in TestUnclaimedPromptReceiptMatchesSharedProtocolFixture. That record decides: the row goes
    // back to a fresh submit, nothing is stopped, and the second send is accepted once.
    const fixture = JSON.parse(
      readFileSync(
        new URL(
          '../../../../../tests/fixtures/durable-execution-protocol-v1.json',
          import.meta.url
        ),
        'utf8'
      )
    ) as { unclaimedReceipt: Record<string, unknown> };
    preparationMocks.capabilities.mockImplementation(async (...args: unknown[]) =>
      String(args[2]).includes('/prompt-receipts/')
        ? { ...fixture.unclaimedReceipt, deliveryId: 'delivery-1' }
        : capabilities
    );
    preparationMocks.send
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockImplementationOnce(async () =>
        acceptedPromptResponse('acp-1', 'delivery-1', 'runtime-1', Date.now())
      );

    await expect(runBusyClaim('interrupt')).resolves.toMatchObject({
      kind: 'retry',
      reason: 'receipt_not_found',
    });
    expect(preparationMocks.cancel).not.toHaveBeenCalled();
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'retry_wait',
      terminalReason: null,
      acceptedAt: null,
    });

    await vi.advanceTimersByTimeAsync(config.retryMaxMs);
    const retry = claimDuePromptDeliveries(sql, config)[0]!;
    expect(retry.mode).toBe('submit');
    const env = busyEnv();
    await expect(
      runPromptDeliveryClaim(
        sql,
        env,
        config,
        retry,
        new DefaultVmPromptDeliveryAdapter(env),
        hooks
      )
    ).resolves.toMatchObject({ kind: 'accepted' });
    expect(preparationMocks.send).toHaveBeenCalledTimes(2);
    expect(preparationMocks.cancel).not.toHaveBeenCalled();
    expect(
      preparationMocks.capabilities.mock.calls.filter((call) =>
        String(call[2]).includes('/prompt-receipts/')
      )
    ).toHaveLength(1);
    expect(mailbox.getMessage(sql, 'delivery-1')?.acceptedAt).not.toBeNull();
  });

  it('keeps the urgent delivery retryable when the cancel transport fails', async () => {
    seedBusyTargetSession();
    mockBusySubmit();
    preparationMocks.cancel.mockResolvedValue({ success: false, status: 500 });

    await expect(runBusyClaim('interrupt')).resolves.toMatchObject({
      kind: 'retry',
      reason: 'busy',
    });

    expect(preparationMocks.cancel).toHaveBeenCalledTimes(1);
    // No turn end was recorded — the busy turn is untouched and the delivery
    // degrades to today's parked-in-retry_wait behaviour with ordinary backoff
    // (a broken node must not be hot-looped by immediate retries).
    expect(sessionState.getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'prompting',
    });
    expect(hooks.nudgeDeliveries).not.toHaveBeenCalled();
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'retry_wait',
      nextAttemptAt: 10_000 + config.retryBaseMs,
    });
  });

  it('treats a 409 from the cancel transport as an already-ended turn and repairs the mirror', async () => {
    seedBusyTargetSession();
    mockBusySubmit();
    preparationMocks.cancel.mockResolvedValue({ success: false, status: 409 });

    await expect(runBusyClaim('interrupt')).resolves.toMatchObject({
      kind: 'retry',
      reason: 'busy',
    });

    // Like the user stop button on 409, the control plane still records the
    // turn end so a lost VM `idle` report cannot wedge a stale prompting
    // mirror (.claude/rules/57).
    expect(sessionState.getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'idle',
      activitySource: 'control_plane',
      activityReason: 'cancelled',
    });
    // No stop signal reached the VM, so this is a repair, not an interruption.
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM activity_events WHERE event_type = 'prompt_delivery.turn_interrupted'`
        )
        .get()
    ).toEqual({ count: 0 });
    // The busy turn already ended, so the parked urgent delivery is due
    // immediately.
    expect(hooks.nudgeDeliveries).toHaveBeenCalledWith('chat-1');
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'retry_wait',
      nextAttemptAt: 10_000,
    });
  });

  it('does not stomp a newer turn that started after the stop was observed', async () => {
    seedBusyTargetSession();
    mockBusySubmit();
    // The cancel call observes at t=10_000, but a NEWER turn began at t=10_500
    // while the cancel round-trip was in flight.
    preparationMocks.cancel.mockImplementation(async () => {
      // The old turn ends, then a NEW turn begins at t=10_500 while the
      // cancel round-trip is still in flight (observed at t=10_000).
      sessionState.upsertActivityState(sql, 'acp-1', {
        activity: 'idle',
        observedAt: 10_400,
        source: 'vm_report',
      });
      sessionState.upsertActivityState(sql, 'acp-1', {
        activity: 'prompting',
        observedAt: 10_500,
        promptStartedAt: 10_500,
        source: 'vm_report',
      });
      return { success: true, status: 200 };
    });

    await expect(runBusyClaim('interrupt')).resolves.toMatchObject({
      kind: 'retry',
      reason: 'busy',
    });

    // The turn_start guard refused the stomp: the newer turn survives.
    expect(sessionState.getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'prompting',
      promptStartedAt: 10_500,
    });
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM activity_events WHERE event_type = 'prompt_delivery.turn_interrupted'`
        )
        .get()
    ).toEqual({ count: 0 });
    // A stop signal still reached the VM, so the parked delivery re-nudges due
    // immediately — it will stop the newer turn on its next claim if that turn
    // is still in flight when it lands.
    expect(hooks.nudgeDeliveries).toHaveBeenCalledWith('chat-1');
    expect(mailbox.getMessage(sql, 'delivery-1')).toMatchObject({
      deliveryState: 'retry_wait',
      nextAttemptAt: 10_000,
    });
  });
});
