import { readFileSync } from 'node:fs';

import { AttachmentTransferBudgetExhausted } from '@simple-agent-manager/project-data/internal/do/prompt-attachment-budget';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import {
  DefaultVmPromptDeliveryAdapter,
  type VmPromptDeliveryAdapterInput,
} from '../../../src/services/vm-prompt-delivery-adapter';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';
import { acceptedPromptResponse } from '../../helpers/vm-prompt-delivery-fixtures';

const mocks = vi.hoisted(() => ({
  nodeAgentRequest: vi.fn(),
  transferWorkspaceAttachments: vi.fn(),
  sendPromptToAgentOnNode: vi.fn(),
  ensureSessionRecovery: vi.fn(),
  reportSessionRecoveryRefusal: vi.fn(),
  wakeSession: vi.fn(),
  markSessionSnapshotAwakeInPlace: vi.fn(),
  NodeAgentHttpError: class NodeAgentHttpError extends Error {
    constructor(
      public readonly statusCode: number,
      public readonly responseBody: string
    ) {
      super(`Node Agent request failed: ${statusCode} ${responseBody}`);
    }
  },
}));

vi.mock('../../../src/services/workspace-attachments', () => ({
  transferWorkspaceAttachments: mocks.transferWorkspaceAttachments,
}));

vi.mock('../../../src/services/node-agent', () => ({
  nodeAgentRequest: mocks.nodeAgentRequest,
  sendPromptToAgentOnNode: mocks.sendPromptToAgentOnNode,
  NodeAgentHttpError: mocks.NodeAgentHttpError,
}));

vi.mock('../../../src/services/session-recovery', () => ({
  ensureSessionRecovery: mocks.ensureSessionRecovery,
  reportSessionRecoveryRefusal: mocks.reportSessionRecoveryRefusal,
}));

vi.mock('../../../src/services/project-data', () => ({
  wakeSession: mocks.wakeSession,
}));

vi.mock('../../../src/services/session-snapshots', () => ({
  markSessionSnapshotAwakeInPlace: mocks.markSessionSnapshotAwakeInPlace,
}));

const protocolFixture = JSON.parse(
  readFileSync(
    new URL('../../../../../tests/fixtures/durable-execution-protocol-v1.json', import.meta.url),
    'utf8'
  )
) as {
  capabilities: Record<string, unknown>;
  ambiguousReceipt: Record<string, unknown>;
  injectedSteer: Record<string, unknown>;
  notConsumedSteer: Record<string, unknown>;
  ambiguousSteer: Record<string, unknown>;
  conflictPrompt: Record<string, unknown>;
  duplicatePrompt: Record<string, unknown>;
  newPrompt: Record<string, unknown>;
  notReadyPrompt: Record<string, unknown>;
  notSavedPrompt: Record<string, unknown>;
  notFoundReceipt: Record<string, unknown>;
};
const promptProtocolCapabilities = {
  // Prompt submission consumes its known capability projection, not optional restore metadata.
  protocolVersion: protocolFixture.capabilities.protocolVersion,
  runtimeIdentity: protocolFixture.capabilities.runtimeIdentity,
  promptReceipts: protocolFixture.capabilities.promptReceipts,
  checkpointRollover: protocolFixture.capabilities.checkpointRollover,
  steering: protocolFixture.capabilities.steering,
  interactions: {
    supported: true,
    version: 1,
    answerEndpoint: true,
    permissionBridge: true,
    formBridge: true,
    urlBridge: true,
  },
};
const targetRow = {
  workspace_id: 'workspace-1',
  user_id: 'user-1',
  workspace_status: 'running',
  node_id: 'node-1',
  node_status: 'running' as string | null,
  node_health_status: 'healthy',
  agent_version: 'v1',
  node_runtime: 'vm' as string | null,
  agent_session_id: 'acp-1',
  agent_session_status: 'running',
  agent_session_updated_at: '2026-08-09T00:00:00Z',
  snapshot_sleep_status: null as string | null,
  snapshot_runtime: null as string | null,
};

/** The rows the sleep writers leave behind for an idle-slept Instant runtime. */
const sleptContainerRow = {
  ...targetRow,
  workspace_status: 'sleeping',
  node_status: 'sleeping',
  node_health_status: 'unhealthy',
  node_runtime: 'cf-container',
  agent_session_status: 'sleeping',
  snapshot_sleep_status: 'sleeping',
  snapshot_runtime: 'cf-container',
};

function envWithTarget(row: typeof targetRow | null = targetRow): Env {
  return {
    DATABASE: {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => row),
        })),
      })),
    } as unknown as D1Database,
  } as Env;
}

function input(allowLegacyVm: boolean): VmPromptDeliveryAdapterInput {
  return {
    projectId: 'project-1',
    allowLegacyVm,
    requestTimeoutMs: 1_234,
    claim: {
      attemptId: 'attempt-1',
      mode: 'submit',
      message: {
        id: 'delivery-1',
        targetSessionId: 'chat-1',
        sourceTaskId: null,
        senderType: 'human',
        senderId: 'user-1',
        messageClass: 'deliver',
        deliveryState: 'delivering',
        content: 'hello',
        metadata: null,
        ackRequired: false,
        ackTimeoutMs: null,
        deliveryAttempts: 1,
        lastDeliveryAt: 1,
        expiresAt: 99,
        createdAt: 1,
        deliveredAt: null,
        ackedAt: null,
        sourceKind: 'user_followup',
        promptMessageId: 'delivery-1',
        nextAttemptAt: 1,
        lastError: null,
        terminalReason: null,
        attemptId: 'attempt-1',
        attemptStartedAt: 1,
        runtimeIdentity: null,
        receiptState: null,
        receiptRuntimeIdentity: null,
        receiptCheckedAt: null,
        acceptedAt: null,
        adapterProtocolVersion: null,
        receiptSupported: null,
      },
    },
  };
}

describe('VM prompt delivery adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureSessionRecovery.mockResolvedValue({
      status: 'unavailable',
      reason: 'snapshot_missing',
    });
    mocks.reportSessionRecoveryRefusal.mockResolvedValue({
      status: 'unavailable',
      reason: 'container_runtime_unavailable',
    });
  });

  describe('the question SAM asks before a sleep', () => {
    let sqlite: Database.Database;
    let env: Env;

    beforeEach(() => {
      sqlite = new Database(':memory:');
      createSchemaTables(sqlite, [
        schema.nodes,
        schema.workspaces,
        schema.agentSessions,
        schema.tasks,
        schema.sessionSnapshots,
      ]);
      sqlite.exec(`INSERT INTO nodes (id,user_id,runtime,status,health_status,agent_version)
        VALUES ('node-1','user-1','vm','running','healthy','v1');
        INSERT INTO workspaces (id,node_id,project_id,user_id,chat_session_id,status)
        VALUES ('workspace-1','node-1','project-1','user-1','chat-1','running');
        INSERT INTO agent_sessions (id,workspace_id,user_id,status)
        VALUES ('acp-1','workspace-1','user-1','running');
        INSERT INTO session_snapshots (id,project_id,user_id,chat_session_id,runtime,sleep_status,sleep_question_json)
        VALUES ('snapshot','project-1','user-1','chat-1','vm','scheduled','{"askedAt":"","open":true,"paths":[]}');`);
      env = { DATABASE: createSqliteD1(sqlite) } as Env;
      mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
      mocks.sendPromptToAgentOnNode.mockResolvedValue({
        ...protocolFixture.newPrompt,
        sessionId: 'acp-1',
        receipt: {
          ...(protocolFixture.newPrompt.receipt as Record<string, unknown>),
          deliveryId: 'delivery-1',
        },
      });
    });

    const submit = (sourceKind: 'sleep_question' | 'user_followup') => {
      const delivery = input(false);
      delivery.claim.message.sourceKind = sourceKind;
      return new DefaultVmPromptDeliveryAdapter(env).submit(delivery);
    };
    const housekeeping = () =>
      (mocks.sendPromptToAgentOnNode.mock.calls[0]?.[7] as { housekeeping?: boolean }).housekeeping;

    it('reaches the awake agent, marked as not being work on the task', async () => {
      await expect(submit('sleep_question')).resolves.toMatchObject({ kind: 'accepted' });
      expect(housekeeping()).toBe(true);
    });

    it('does not mark a message from a person', async () => {
      await expect(submit('user_followup')).resolves.toMatchObject({ kind: 'accepted' });
      expect(housekeeping()).toBeUndefined();
    });

    it('is dropped once a person has written, whose message still arrives', async () => {
      sqlite.exec(
        "UPDATE session_snapshots SET sleep_question_json = json_set(sleep_question_json, '$.open', json('false'))"
      );
      await expect(submit('sleep_question')).resolves.toMatchObject({
        kind: 'failed',
        reason: 'terminal_target',
      });
      expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
      await expect(submit('user_followup')).resolves.toMatchObject({ kind: 'accepted' });
    });

    it('never wakes a sleeping VM chat, which a message from a person does', async () => {
      sqlite.exec(`UPDATE workspaces SET status = 'deleted';
        UPDATE session_snapshots SET sleep_status = 'sleeping'`);
      await expect(submit('sleep_question')).resolves.toMatchObject({
        kind: 'failed',
        reason: 'terminal_target',
      });
      expect(mocks.ensureSessionRecovery).not.toHaveBeenCalled();
      await submit('user_followup');
      expect(mocks.ensureSessionRecovery).toHaveBeenCalledOnce();
    });
  });

  it.each([null, 0])(
    'committed wake authority result %s controls submission independently of transport success',
    async (released) => {
      const sqlite = new Database(':memory:');
      try {
        createSchemaTables(sqlite, [
          schema.nodes,
          schema.workspaces,
          schema.agentSessions,
          schema.tasks,
          schema.sessionSnapshots,
        ]);
        sqlite.exec(`INSERT INTO nodes (id,user_id,runtime,status,health_status,agent_version)
        VALUES ('node-1','user-1','vm','running','healthy','v1');
        INSERT INTO workspaces (id,node_id,project_id,user_id,chat_session_id,status)
        VALUES ('workspace-1','node-1','project-1','user-1','chat-1','running');
        INSERT INTO agent_sessions (id,workspace_id,user_id,status)
        VALUES ('acp-1','workspace-1','user-1','running');
        INSERT INTO tasks (id,project_id,user_id,chat_session_id,workspace_id,status)
        VALUES ('wake-task','project-1','user-1','chat-1','workspace-1','in_progress');
        INSERT INTO session_snapshots (id,project_id,user_id,chat_session_id,runtime,recovery_status,
          recovery_task_id,recovery_workspace_id,recovery_attempt_id)
        VALUES ('snapshot','project-1','user-1','chat-1','vm','restored','wake-task','workspace-1','wake-attempt');`);
        const env = { DATABASE: createSqliteD1(sqlite) } as Env;
        const signalSessionWakeReady = vi.fn().mockResolvedValue(released);
        env.PROJECT_DATA = {
          idFromName: vi.fn(),
          get: vi.fn(() => ({ signalSessionWakeReady })),
        } as unknown as Env['PROJECT_DATA'];
        mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
        mocks.sendPromptToAgentOnNode.mockResolvedValue({
          ...protocolFixture.newPrompt,
          sessionId: 'acp-1',
          receipt: {
            ...(protocolFixture.newPrompt.receipt as Record<string, unknown>),
            deliveryId: 'delivery-1',
          },
        });
        const result = await new DefaultVmPromptDeliveryAdapter(env).submit(input(false));
        expect(signalSessionWakeReady).toHaveBeenCalledOnce();
        expect(result).toMatchObject({ kind: released === null ? 'retry' : 'accepted' });
        if (released === null) {
          expect(mocks.nodeAgentRequest).not.toHaveBeenCalled();
          expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
        } else {
          expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledOnce();
        }
        // Receipt reconciliation is read-only even if the wake signal is unavailable.
        signalSessionWakeReady.mockClear().mockResolvedValue(null);
        mocks.nodeAgentRequest
          .mockReset()
          .mockResolvedValueOnce(protocolFixture.capabilities)
          .mockRejectedValueOnce(
            new mocks.NodeAgentHttpError(
              404,
              JSON.stringify({
                ...protocolFixture.notFoundReceipt,
                deliveryId: 'delivery-1',
              })
            )
          );
        const probe = input(false);
        probe.claim.mode = 'reconcile';
        expect(await new DefaultVmPromptDeliveryAdapter(env).reconcile(probe)).toMatchObject({
          kind: 'retry',
          reason: 'receipt_not_found',
        });
        expect(signalSessionWakeReady).not.toHaveBeenCalled();
      } finally {
        sqlite.close();
      }
    }
  );

  it('returns a terminal denial when source authority is revoked during transport preparation', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    let transportStarted!: () => void;
    let releaseTransport!: () => void;
    const started = new Promise<void>((resolve) => {
      transportStarted = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      releaseTransport = resolve;
    });
    const injected = vi.fn();
    mocks.sendPromptToAgentOnNode.mockImplementationOnce(async (...args: unknown[]) => {
      transportStarted();
      await barrier;
      const options = args[7] as { beforeExternalMutation?: () => Promise<void> };
      await options.beforeExternalMutation?.();
      injected();
      return protocolFixture.newPrompt;
    });
    let authorized = true;
    const adapterInput = input(false);
    adapterInput.beforeSideEffect = async () =>
      authorized
        ? null
        : {
            kind: 'failed',
            reason: 'terminal_target',
            error: 'Source membership revoked',
            runtimeIdentity: 'vm-01',
            capabilities: null,
          };
    const pending = new DefaultVmPromptDeliveryAdapter(envWithTarget()).submit(adapterInput);
    await started;
    authorized = false;
    releaseTransport();
    expect(await pending).toMatchObject({ kind: 'failed', reason: 'terminal_target' });
    expect(injected).not.toHaveBeenCalled();
    expect(mocks.nodeAgentRequest).toHaveBeenCalledOnce();
  });

  it('forwards no-recovery-on-timeout for a read-only capability probe', async () => {
    await new DefaultVmPromptDeliveryAdapter(envWithTarget()).submit(input(false));
    expect(mocks.nodeAgentRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ method: 'GET', recoverContainerOnTimeout: false })
    );
  });

  it('fails closed for an old VM unless compatibility is explicitly enabled', async () => {
    mocks.nodeAgentRequest.mockRejectedValue(new Error('Node Agent request failed: 404'));
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({ kind: 'failed', reason: 'unsupported_capability' });
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('retries a transient capability probe before submitting and never guesses acceptance', async () => {
    mocks.nodeAgentRequest.mockRejectedValue(new Error('connection timeout'));
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({ kind: 'retry', reason: 'not_ready' });
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it.each(['replaced', 'storage_failure'])(
    'never sends when the submission checkpoint is %s',
    async (failure) => {
      mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
      const beforeSubmit = vi.fn(() => {
        if (failure === 'storage_failure') throw new Error('SQLite temporarily unavailable');
        return false;
      });
      const externalSend = vi.fn();
      mocks.sendPromptToAgentOnNode.mockImplementationOnce(async (...args: unknown[]) => {
        // The transport owns this last pre-fetch hook; entering it is not a send.
        const options = args[7] as { beforeExternalMutation: () => Promise<void> };
        await options.beforeExternalMutation();
        return externalSend();
      });
      const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());
      await expect(adapter.submit({ ...input(false), beforeSubmit })).resolves.toMatchObject({
        kind: 'retry',
        reason: 'not_ready',
      });
      expect(beforeSubmit).toHaveBeenCalledWith(promptProtocolCapabilities);
      expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledTimes(1);
      expect(externalSend).not.toHaveBeenCalled();
    }
  );

  it('uses a probe-resolved target without reinterpreting a suspect D1 health mirror', async () => {
    const adapterEnv = envWithTarget({
      ...targetRow,
      node_health_status: 'unhealthy',
    });
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    mocks.sendPromptToAgentOnNode.mockResolvedValue({
      status: 'accepted',
      sessionId: 'acp-1',
      receipt: {
        deliveryId: 'delivery-1',
        state: 'accepted',
        runtimeIdentity: 'runtime-vm-01',
        acceptedAt: 1,
        completedAt: null,
      },
    });
    const adapterInput = input(false);
    adapterInput.resolvedTarget = {
      projectId: 'project-1',
      chatSessionId: 'chat-1',
      workspaceId: 'workspace-1',
      nodeId: 'node-1',
      agentSessionId: 'acp-1',
      userId: 'user-1',
      runtimeIdentity: 'node-1:acp-1',
      runtime: 'vm',
    };

    const result = await new DefaultVmPromptDeliveryAdapter(adapterEnv).submit(adapterInput);

    expect(result).toMatchObject({ kind: 'accepted', runtimeIdentity: 'runtime-vm-01' });
    expect(adapterEnv.DATABASE.prepare).not.toHaveBeenCalled();
  });

  it.each([410, 503])(
    'does not wake a runtime stopped after target resolution (%s)',
    async (status) => {
      mocks.nodeAgentRequest.mockRejectedValue(
        new mocks.NodeAgentHttpError(status, 'RUNTIME_STOPPED')
      );
      const result = await new DefaultVmPromptDeliveryAdapter(envWithTarget()).reconcile(
        input(false)
      );
      expect(result).toMatchObject({
        kind: 'ambiguous',
        reason: 'receipt_unavailable',
        capabilities: null,
      });
      expect(mocks.nodeAgentRequest).toHaveBeenCalledExactlyOnceWith(
        'node-1',
        expect.anything(),
        '/workspaces/workspace-1/agent-capabilities',
        expect.objectContaining({ noWakeContainer: true, recoverContainerOnTimeout: false })
      );
      expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
      expect(mocks.ensureSessionRecovery).not.toHaveBeenCalled();
    }
  );

  it('keeps a real capability endpoint 404 as legacy rather than a stopped runtime', async () => {
    mocks.nodeAgentRequest.mockRejectedValue(new mocks.NodeAgentHttpError(404, 'not found'));
    const result = await new DefaultVmPromptDeliveryAdapter(envWithTarget()).reconcile(
      input(false)
    );
    expect(result).toMatchObject({
      kind: 'ambiguous',
      reason: 'receipt_unavailable',
      capabilities: { protocolVersion: 0, promptReceipts: { supported: false } },
    });
    expect(mocks.nodeAgentRequest).toHaveBeenCalledOnce();
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it.each([410, 503])(
    'does not recover or replay when stop wins after capability lookup (%s)',
    async (status) => {
      mocks.nodeAgentRequest
        .mockResolvedValueOnce(protocolFixture.capabilities)
        .mockRejectedValueOnce(new mocks.NodeAgentHttpError(status, 'RUNTIME_STOPPED'));
      const result = await new DefaultVmPromptDeliveryAdapter(envWithTarget()).reconcile(
        input(false)
      );
      expect(result).toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
      expect(mocks.nodeAgentRequest).toHaveBeenCalledTimes(2);
      for (const [, , , options] of mocks.nodeAgentRequest.mock.calls) {
        expect(options).toMatchObject({ noWakeContainer: true, recoverContainerOnTimeout: false });
      }
      expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
      expect(mocks.ensureSessionRecovery).not.toHaveBeenCalled();
    }
  );

  it('still confirms a receipt the agent took using only no-wake reads', async () => {
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockResolvedValueOnce({
        deliveryId: 'delivery-1',
        state: 'in_flight',
        runtimeIdentity: 'runtime-vm-01',
        acceptedAt: 500,
        completedAt: null,
      });
    expect(
      await new DefaultVmPromptDeliveryAdapter(envWithTarget()).reconcile(input(false))
    ).toMatchObject({ kind: 'accepted', promptEpoch: 500 });
    for (const [, , , options] of mocks.nodeAgentRequest.mock.calls) {
      expect(options).toMatchObject({ noWakeContainer: true, recoverContainerOnTimeout: false });
    }
  });

  it('marks a transient capability failure during reconciliation ambiguous', async () => {
    mocks.nodeAgentRequest.mockRejectedValue(new Error('connection timeout'));
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.reconcile(input(false));

    expect(result).toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('terminalizes stale reconciliation when the target is temporarily not ready', async () => {
    const adapter = new DefaultVmPromptDeliveryAdapter(
      envWithTarget({
        ...targetRow,
        node_status: 'creating',
      })
    );

    const result = await adapter.reconcile(input(false));

    expect(result).toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
    expect(mocks.nodeAgentRequest).not.toHaveBeenCalled();
  });

  it('terminalizes stale reconciliation when its target is already terminal', async () => {
    const adapter = new DefaultVmPromptDeliveryAdapter(
      envWithTarget({
        ...targetRow,
        workspace_status: 'stopped',
      })
    );

    const result = await adapter.reconcile(input(false));

    expect(result).toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
    expect(mocks.nodeAgentRequest).not.toHaveBeenCalled();
  });

  it('starts one recovery task and retries delivery while a VM session wakes', async () => {
    mocks.ensureSessionRecovery.mockResolvedValue({ status: 'waking', taskId: 'wake-task-1' });
    const adapter = new DefaultVmPromptDeliveryAdapter(
      envWithTarget({
        ...targetRow,
        workspace_status: 'sleeping',
      })
    );

    const request = input(false);
    request.sourceTaskGuard = {
      taskId: 'parent-task-1',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
    };
    const result = await adapter.submit(request);

    expect(result).toMatchObject({ kind: 'retry', reason: 'not_ready' });
    expect(mocks.ensureSessionRecovery).toHaveBeenCalledWith(
      expect.anything(),
      'project-1',
      'chat-1',
      request.sourceTaskGuard,
      { isDeliveryStillAuthorized: expect.any(Function), requestedAt: expect.any(Number) }
    );
    expect(mocks.nodeAgentRequest).not.toHaveBeenCalled();
  });

  // A user who replies right after a session slept meets a replaced workspace
  // whose deletion still awaits its proof. That refusal clears on its own, so the
  // delivery must wait for it rather than drop the reply (`.claude/rules/72`).
  it.each([
    ['a sleeping workspace', { ...targetRow, workspace_status: 'sleeping' }],
    ['a deleted workspace row', null],
  ])(
    'retries delivery to %s while recovery refuses for a reason that clears on its own',
    async (_label, row) => {
      for (const reason of [
        'workspace_deletion_unconfirmed',
        'session_recovery_placement_lookup_failed',
        'session_recovery_placement_transient',
      ]) {
        mocks.ensureSessionRecovery.mockResolvedValueOnce({ status: 'unavailable', reason });
        const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget(row));

        await expect(adapter.submit(input(false))).resolves.toMatchObject({
          kind: 'retry',
          reason: 'not_ready',
          error: `Session cannot wake yet (${reason})`,
        });
      }
      expect(mocks.nodeAgentRequest).not.toHaveBeenCalled();
    }
  );

  it.each(['sleeping_snapshot_missing', 'source_task_not_wakeable', 'recovery_start_failed:boom'])(
    'ends delivery when recovery refuses for good (%s)',
    async (reason) => {
      mocks.ensureSessionRecovery.mockResolvedValue({ status: 'unavailable', reason });
      const adapter = new DefaultVmPromptDeliveryAdapter(
        envWithTarget({ ...targetRow, workspace_status: 'sleeping' })
      );

      await expect(adapter.submit(input(false))).resolves.toMatchObject({
        kind: 'failed',
        reason: 'wake_refused',
        error: expect.stringContaining(reason),
      });
    }
  );

  it('probes a slept container marked unhealthy, since the probe is what wakes it', async () => {
    mocks.nodeAgentRequest.mockRejectedValue(new Error('connection timeout'));
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget(sleptContainerRow));

    await expect(adapter.submit(input(false))).resolves.toMatchObject({
      kind: 'retry',
      reason: 'not_ready',
    });
    expect(mocks.nodeAgentRequest).toHaveBeenCalledOnce();
    expect(mocks.reportSessionRecoveryRefusal).not.toHaveBeenCalled();
    expect(mocks.nodeAgentRequest.mock.calls[0]?.[3]).toMatchObject({
      noWakeContainer: false,
      recoverContainerOnTimeout: false,
    });
  });

  // Control (`.claude/rules/61`): only the slept-container verdict stopped reading the health
  // mirror. A live VM target on an unhealthy node is still refused before any probe.
  it('still refuses a live VM target whose node is unhealthy, without probing it', async () => {
    const adapter = new DefaultVmPromptDeliveryAdapter(
      envWithTarget({ ...targetRow, node_health_status: 'unhealthy' })
    );

    await expect(adapter.submit(input(false))).resolves.toMatchObject({
      kind: 'failed',
      reason: 'dead_target',
    });
    expect(mocks.nodeAgentRequest).not.toHaveBeenCalled();
    expect(mocks.reportSessionRecoveryRefusal).not.toHaveBeenCalled();
  });

  it.each([
    ['deleted workspace', { workspace_status: 'deleted' }],
    ['deleted node', { node_status: 'deleted' }],
    ['node that is not a container', { node_runtime: 'vm' }],
    ['stopped agent session', { agent_session_status: 'stopped' }],
  ])('reports a failed wake for a sleeping container with a %s', async (_label, overrides) => {
    const adapter = new DefaultVmPromptDeliveryAdapter(
      envWithTarget({ ...sleptContainerRow, ...overrides })
    );

    await expect(adapter.submit(input(false))).resolves.toMatchObject({
      kind: 'failed',
      reason: 'wake_refused',
    });
    expect(mocks.ensureSessionRecovery).not.toHaveBeenCalled();
    expect(mocks.reportSessionRecoveryRefusal).toHaveBeenCalledWith(
      expect.anything(),
      'chat-1',
      'container_runtime_unavailable',
      expect.any(String)
    );
    expect(mocks.nodeAgentRequest).not.toHaveBeenCalled();
  });

  it('reports a sleeping container whose node row was deleted', async () => {
    const adapter = new DefaultVmPromptDeliveryAdapter(
      envWithTarget({
        ...targetRow,
        node_runtime: null,
        snapshot_runtime: 'cf-container',
        snapshot_sleep_status: 'sleeping',
        workspace_status: 'deleted',
        node_status: null,
      })
    );

    await expect(adapter.submit(input(false))).resolves.toMatchObject({
      kind: 'failed',
      reason: 'wake_refused',
    });
    expect(mocks.reportSessionRecoveryRefusal).toHaveBeenCalledOnce();
    expect(mocks.ensureSessionRecovery).not.toHaveBeenCalled();
  });

  it('reports a sleeping container whose workspace row was deleted', async () => {
    const database = {
      prepare: vi
        .fn()
        .mockReturnValueOnce({ bind: () => ({ first: async () => null }) })
        .mockReturnValueOnce({
          bind: () => ({
            first: async () => ({ runtime: 'cf-container', sleep_status: 'sleeping' }),
          }),
        }),
    } as unknown as D1Database;
    const adapter = new DefaultVmPromptDeliveryAdapter({ DATABASE: database } as Env);

    await expect(adapter.submit(input(false))).resolves.toMatchObject({
      kind: 'failed',
      reason: 'wake_refused',
    });
    expect(mocks.reportSessionRecoveryRefusal).toHaveBeenCalledOnce();
    expect(mocks.ensureSessionRecovery).not.toHaveBeenCalled();
  });

  it('does not report a terminal container session as a failed wake', async () => {
    const adapter = new DefaultVmPromptDeliveryAdapter(
      envWithTarget({
        ...targetRow,
        node_runtime: 'cf-container',
        workspace_status: 'deleted',
      })
    );

    await expect(adapter.submit(input(false))).resolves.toMatchObject({
      kind: 'failed',
      reason: 'terminal_target',
    });
  });

  it('revalidates a guarded parent before creating sleeping-session recovery', async () => {
    const adapter = new DefaultVmPromptDeliveryAdapter(
      envWithTarget({ ...targetRow, workspace_status: 'sleeping' })
    );
    const request = input(false);
    request.beforeSideEffect = vi.fn().mockResolvedValue({
      kind: 'failed',
      reason: 'terminal_target',
      error: 'parent completed',
      runtimeIdentity: null,
      capabilities: null,
    });
    request.sourceTaskGuard = {
      taskId: 'parent-task-1',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
    };

    await expect(adapter.submit(request)).resolves.toMatchObject({
      kind: 'failed',
      reason: 'terminal_target',
    });
    expect(request.beforeSideEffect).toHaveBeenCalledTimes(1);
    expect(mocks.ensureSessionRecovery).not.toHaveBeenCalled();
  });

  it('revalidates a guarded parent before a capability probe that may wake compute', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());
    const request = input(false);
    request.beforeSideEffect = vi.fn().mockResolvedValue({
      kind: 'failed',
      reason: 'terminal_target',
      error: 'parent completed before capability probe',
      runtimeIdentity: null,
      capabilities: null,
    });

    await expect(adapter.submit(request)).resolves.toMatchObject({
      kind: 'failed',
      reason: 'terminal_target',
    });
    expect(mocks.nodeAgentRequest).not.toHaveBeenCalled();
    expect(request.beforeSideEffect).toHaveBeenCalledTimes(1);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('revalidates a guarded parent before a reconciliation capability probe', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());
    const request = input(false);
    request.beforeSideEffect = vi.fn().mockResolvedValue({
      kind: 'failed',
      reason: 'terminal_target',
      error: 'parent completed before reconciliation probe',
      runtimeIdentity: null,
      capabilities: null,
    });
    request.sourceTaskGuard = {
      taskId: 'parent-task-1',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
    };

    await expect(adapter.reconcile(request)).resolves.toMatchObject({
      kind: 'failed',
      reason: 'terminal_target',
    });
    expect(mocks.nodeAgentRequest).not.toHaveBeenCalled();
  });

  it('carries the source guard through capability, prompt, and receipt requests', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    mocks.sendPromptToAgentOnNode.mockRejectedValue(new Error('connection reset'));
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockResolvedValueOnce({
        deliveryId: 'delivery-1',
        state: 'in_flight',
        runtimeIdentity: 'runtime-vm-01',
        acceptedAt: 500,
        completedAt: null,
      });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());
    const request = input(false);
    request.sourceTaskGuard = {
      taskId: 'parent-task-1',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
    };

    await expect(adapter.submit(request)).resolves.toMatchObject({ kind: 'accepted' });
    expect(mocks.nodeAgentRequest).toHaveBeenNthCalledWith(
      1,
      'node-1',
      expect.anything(),
      '/workspaces/workspace-1/agent-capabilities',
      expect.objectContaining({ sourceTaskGuard: request.sourceTaskGuard })
    );
    expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'acp-1',
      'hello',
      expect.anything(),
      'user-1',
      'delivery-1',
      expect.objectContaining({ sourceTaskGuard: request.sourceTaskGuard })
    );
    expect(mocks.nodeAgentRequest).toHaveBeenNthCalledWith(
      2,
      'node-1',
      expect.anything(),
      '/workspaces/workspace-1/agent-sessions/acp-1/prompt-receipts/delivery-1',
      expect.objectContaining({ sourceTaskGuard: request.sourceTaskGuard })
    );
  });

  it('revalidates again after capability I/O and before VM prompt submission', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());
    const request = input(false);
    request.beforeSideEffect = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({
      kind: 'failed',
      reason: 'terminal_target',
      error: 'parent completed during capability probe',
      runtimeIdentity: null,
      capabilities: null,
    });

    await expect(adapter.submit(request)).resolves.toMatchObject({
      kind: 'failed',
      reason: 'terminal_target',
    });
    expect(mocks.nodeAgentRequest).toHaveBeenCalledTimes(1);
    expect(request.beforeSideEffect).toHaveBeenCalledTimes(2);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('revalidates after container target lookup and before container wake mutations', async () => {
    const first = vi
      .fn()
      .mockResolvedValueOnce({ ...targetRow, node_runtime: 'cf-container' })
      .mockResolvedValueOnce({ id: 'task-1' });
    const env = {
      DATABASE: {
        prepare: vi.fn(() => ({ bind: vi.fn(() => ({ first })) })),
      } as unknown as D1Database,
    } as Env;
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    const adapter = new DefaultVmPromptDeliveryAdapter(env);
    const request = input(false);
    request.beforeSideEffect = vi.fn().mockResolvedValue({
      kind: 'failed',
      reason: 'terminal_target',
      error: 'parent completed during container target lookup',
      runtimeIdentity: null,
      capabilities: null,
    });

    await expect(adapter.submit(request)).resolves.toMatchObject({
      kind: 'failed',
      reason: 'terminal_target',
    });
    expect(request.beforeSideEffect).toHaveBeenCalledTimes(1);
    expect(mocks.nodeAgentRequest).not.toHaveBeenCalled();
    expect(mocks.wakeSession).not.toHaveBeenCalled();
    expect(mocks.markSessionSnapshotAwakeInPlace).not.toHaveBeenCalled();
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('preserves the old VM submit path only behind its explicit compatibility flag', async () => {
    mocks.nodeAgentRequest.mockRejectedValue(new Error('Node Agent request failed: 404'));
    mocks.sendPromptToAgentOnNode.mockResolvedValue({ status: 'accepted', sessionId: 'acp-1' });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(true));

    expect(result.kind).toBe('accepted');
    expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'acp-1',
      'hello',
      expect.anything(),
      'user-1',
      'delivery-1',
      { requestTimeoutMs: 1_234, beforeExternalMutation: expect.any(Function) }
    );
  });

  it('reconciles a lost submit response through the stable receipt endpoint', async () => {
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockResolvedValueOnce({
        deliveryId: 'delivery-1',
        state: 'in_flight',
        runtimeIdentity: 'runtime-vm-01',
        acceptedAt: 500,
        completedAt: null,
      });
    mocks.sendPromptToAgentOnNode.mockRejectedValue(new Error('connection reset'));
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({ kind: 'accepted', promptEpoch: 500 });
    expect(mocks.nodeAgentRequest).toHaveBeenLastCalledWith(
      'node-1',
      expect.anything(),
      '/workspaces/workspace-1/agent-sessions/acp-1/prompt-receipts/delivery-1',
      expect.objectContaining({ requestTimeoutMs: 1_234 })
    );
  });

  it('serializes protocolVersion and deliveryId in the real versioned request body', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    mocks.sendPromptToAgentOnNode.mockResolvedValue({
      ...protocolFixture.newPrompt,
      sessionId: 'acp-1',
      receipt: {
        ...(protocolFixture.newPrompt.receipt as Record<string, unknown>),
        deliveryId: 'delivery-1',
      },
    });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({ kind: 'accepted', runtimeIdentity: 'runtime-vm-01' });
    expect(mocks.nodeAgentRequest).toHaveBeenCalledWith(
      'node-1',
      expect.anything(),
      '/workspaces/workspace-1/agent-capabilities',
      expect.anything()
    );
    expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'acp-1',
      'hello',
      expect.anything(),
      'user-1',
      'delivery-1',
      {
        requestTimeoutMs: 1_234,
        protocolVersion: 1,
        deliveryId: 'delivery-1',
        beforeExternalMutation: expect.any(Function),
      }
    );
  });

  it('accepts the shared duplicate response as proof of the original delivery', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    mocks.sendPromptToAgentOnNode.mockResolvedValue({
      ...protocolFixture.duplicatePrompt,
      sessionId: 'acp-1',
      receipt: {
        ...(protocolFixture.duplicatePrompt.receipt as Record<string, unknown>),
        deliveryId: 'delivery-1',
      },
    });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({ kind: 'accepted', promptEpoch: 1_786_312_800_123 });
  });

  it('maps the shared not_ready response to a retry without claiming acceptance', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    mocks.sendPromptToAgentOnNode.mockRejectedValue(
      new mocks.NodeAgentHttpError(
        409,
        JSON.stringify({
          ...protocolFixture.notReadyPrompt,
          sessionId: 'acp-1',
          receipt: {
            ...(protocolFixture.notReadyPrompt.receipt as Record<string, unknown>),
            deliveryId: 'delivery-1',
          },
        })
      )
    );
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({ kind: 'retry', reason: 'busy' });
  });

  it('retries while a cold-restored agent session is not registered in the VM yet', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    mocks.sendPromptToAgentOnNode.mockRejectedValue(
      new mocks.NodeAgentHttpError(404, JSON.stringify({ error: 'no active agent session found' }))
    );
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({
      kind: 'retry',
      reason: 'not_ready',
      runtimeIdentity: 'runtime-vm-01',
    });
  });

  it.each([
    [404, JSON.stringify({ error: 'workspace not found' })],
    [410, JSON.stringify({ error: 'agent session stopped' })],
  ])('keeps terminal VM HTTP %s responses terminal', async (status, body) => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    mocks.sendPromptToAgentOnNode.mockRejectedValue(new mocks.NodeAgentHttpError(status, body));
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({ kind: 'failed', reason: 'terminal_target' });
  });

  it('replays only after a positive same-runtime 404 not_found receipt', async () => {
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockRejectedValueOnce(
        new mocks.NodeAgentHttpError(
          404,
          JSON.stringify({ ...protocolFixture.notFoundReceipt, deliveryId: 'delivery-1' })
        )
      );
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.reconcile(input(false));

    expect(result).toMatchObject({ kind: 'retry', reason: 'receipt_not_found' });
    for (const [, , , options] of mocks.nodeAgentRequest.mock.calls) {
      expect(options).toMatchObject({ noWakeContainer: true, recoverContainerOnTimeout: false });
    }
  });

  it('does not replay a 200 not_found receipt', async () => {
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockResolvedValueOnce({
        ...protocolFixture.notFoundReceipt,
        deliveryId: 'delivery-1',
      });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.reconcile(input(false));

    expect(result).toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
  });

  it('does not replay contradictory 404 not_found receipt timestamps', async () => {
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockRejectedValueOnce(
        new mocks.NodeAgentHttpError(
          404,
          JSON.stringify({
            ...protocolFixture.notFoundReceipt,
            deliveryId: 'delivery-1',
            acceptedAt: 500,
          })
        )
      );
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.reconcile(input(false));

    expect(result).toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
  });

  it('sends again when the VM receipt shows the agent never took the prompt', async () => {
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockResolvedValueOnce({ ...protocolFixture.unclaimedReceipt, deliveryId: 'delivery-1' });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.reconcile(input(false));

    expect(result).toMatchObject({ kind: 'retry', reason: 'receipt_not_found' });
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('sends again after a lost refusal leaves the receipt untaken', async () => {
    mocks.sendPromptToAgentOnNode.mockRejectedValue(new Error('connection reset'));
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockResolvedValueOnce({ ...protocolFixture.unclaimedReceipt, deliveryId: 'delivery-1' });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({ kind: 'retry', reason: 'receipt_not_found' });
  });

  it('does not send again on an untaken receipt for another delivery', async () => {
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockResolvedValueOnce({ ...protocolFixture.unclaimedReceipt, deliveryId: 'delivery-other' });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.reconcile(input(false));

    expect(result).toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
  });

  it('rejects blank runtime identity as unproven receipt evidence', async () => {
    mocks.nodeAgentRequest.mockResolvedValueOnce({
      ...protocolFixture.capabilities,
      runtimeIdentity: '   ',
    });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.reconcile(input(false));

    expect(result).toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
    expect(mocks.nodeAgentRequest).toHaveBeenCalledTimes(1);
  });

  it('rejects receipt evidence for another delivery on every reconciliation status', async () => {
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockRejectedValueOnce(
        new mocks.NodeAgentHttpError(
          404,
          JSON.stringify({ ...protocolFixture.notFoundReceipt, deliveryId: 'delivery-other' })
        )
      );
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.reconcile(input(false));

    expect(result).toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
  });

  it('fails a canonical delivery conflict without retrying', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    mocks.sendPromptToAgentOnNode.mockRejectedValue(
      new mocks.NodeAgentHttpError(
        409,
        JSON.stringify({
          ...protocolFixture.conflictPrompt,
          sessionId: 'acp-1',
          receipt: {
            ...(protocolFixture.conflictPrompt.receipt as Record<string, unknown>),
            deliveryId: 'delivery-1',
          },
        })
      )
    );
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({ kind: 'failed', reason: 'delivery_conflict' });
    expect(mocks.nodeAgentRequest).toHaveBeenCalledTimes(1);
  });

  it('does not honor a 409 response for another delivery', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    mocks.sendPromptToAgentOnNode.mockRejectedValue(
      new mocks.NodeAgentHttpError(
        409,
        JSON.stringify({
          ...protocolFixture.conflictPrompt,
          sessionId: 'acp-1',
          receipt: {
            ...(protocolFixture.conflictPrompt.receipt as Record<string, unknown>),
            deliveryId: 'delivery-other',
          },
        })
      )
    );
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({ kind: 'ambiguous' });
  });

  it('does not accept a successful response for another delivery', async () => {
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    mocks.sendPromptToAgentOnNode.mockResolvedValue({
      ...protocolFixture.newPrompt,
      sessionId: 'acp-1',
      receipt: {
        ...(protocolFixture.newPrompt.receipt as Record<string, unknown>),
        deliveryId: 'delivery-other',
      },
    });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(input(false));

    expect(result).toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
  });

  it('preserves a canonical ambiguous receipt as terminal ambiguity', async () => {
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockResolvedValueOnce({
        ...protocolFixture.ambiguousReceipt,
        deliveryId: 'delivery-1',
      });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.reconcile(input(false));

    expect(result).toMatchObject({
      kind: 'ambiguous',
      reason: 'lost_response',
      receipt: { ...protocolFixture.ambiguousReceipt, deliveryId: 'delivery-1' },
    });
  });

  it('treats changed or unproven runtime receipt absence as terminal ambiguity', async () => {
    const changedRuntime = {
      ...protocolFixture.capabilities,
      runtimeIdentity: 'runtime-vm-02',
    };
    const claim = input(false);
    claim.claim.message.runtimeIdentity = 'runtime-vm-01';
    mocks.nodeAgentRequest.mockResolvedValueOnce(changedRuntime);
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const changed = await adapter.reconcile(claim);
    expect(changed).toMatchObject({ kind: 'ambiguous', reason: 'runtime_changed' });

    vi.clearAllMocks();
    mocks.nodeAgentRequest
      .mockResolvedValueOnce(protocolFixture.capabilities)
      .mockRejectedValueOnce(
        new mocks.NodeAgentHttpError(
          404,
          JSON.stringify({
            ...protocolFixture.notFoundReceipt,
            runtimeIdentity: 'runtime-vm-02',
          })
        )
      );
    const unproven = await adapter.reconcile(input(false));
    expect(unproven).toMatchObject({ kind: 'ambiguous', reason: 'receipt_unavailable' });
  });
});

describe('VM prompt delivery adapter — urgent busy-turn stop hook', () => {
  function urgentInput(messageClass: 'interrupt' | 'deliver'): VmPromptDeliveryAdapterInput {
    const base = input(false);
    base.claim.message.messageClass = messageClass;
    return base;
  }

  function busyRejection(): Error {
    return new mocks.NodeAgentHttpError(
      409,
      JSON.stringify({
        ...protocolFixture.notReadyPrompt,
        sessionId: 'acp-1',
        receipt: {
          ...(protocolFixture.notReadyPrompt.receipt as Record<string, unknown>),
          deliveryId: 'delivery-1',
        },
      })
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureSessionRecovery.mockResolvedValue({
      status: 'unavailable',
      reason: 'snapshot_missing',
    });
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    mocks.sendPromptToAgentOnNode.mockRejectedValue(busyRejection());
  });

  it('invokes onBusyTurn with the resolved target for an interrupt-class claim', async () => {
    const onBusyTurn = vi.fn(async () => {});
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit({ ...urgentInput('interrupt'), onBusyTurn });

    expect(result).toMatchObject({ kind: 'retry', reason: 'busy' });
    expect(onBusyTurn).toHaveBeenCalledTimes(1);
    expect(onBusyTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        agentSessionId: 'acp-1',
        userId: 'user-1',
      })
    );
  });

  it('invokes onBusyTurn for every urgent class', async () => {
    for (const messageClass of ['preempt_and_replan', 'shutdown_with_final_prompt'] as const) {
      const onBusyTurn = vi.fn(async () => {});
      const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

      const result = await adapter.submit({ ...urgentInput(messageClass), onBusyTurn });

      expect(result).toMatchObject({ kind: 'retry', reason: 'busy' });
      expect(onBusyTurn).toHaveBeenCalledTimes(1);
    }
  });

  it('never stops a turn when the VM refused because it could not record the turn', async () => {
    // The shared fixture is what the VM writes (`writeTurnNotSavedResponse`): no turn is running and
    // the receipt is open, so it is a plain not-ready retry and nothing is stopped, for any class.
    mocks.sendPromptToAgentOnNode.mockRejectedValue(
      new mocks.NodeAgentHttpError(
        409,
        JSON.stringify({
          ...protocolFixture.notSavedPrompt,
          sessionId: 'acp-1',
          receipt: {
            ...(protocolFixture.notSavedPrompt.receipt as Record<string, unknown>),
            deliveryId: 'delivery-1',
          },
        })
      )
    );
    for (const messageClass of [
      'interrupt',
      'preempt_and_replan',
      'shutdown_with_final_prompt',
    ] as const) {
      const onBusyTurn = vi.fn(async () => {});
      const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

      const result = await adapter.submit({ ...urgentInput(messageClass), onBusyTurn });

      expect(result).toMatchObject({
        kind: 'retry',
        reason: 'not_ready',
        error: 'Target VM could not record the turn and refused the prompt',
      });
      expect(onBusyTurn).not.toHaveBeenCalled();
    }
  });

  it('never invokes onBusyTurn for informational classes', async () => {
    const onBusyTurn = vi.fn(async () => {});
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit({ ...urgentInput('deliver'), onBusyTurn });

    expect(result).toMatchObject({ kind: 'retry', reason: 'busy' });
    expect(onBusyTurn).not.toHaveBeenCalled();
  });

  it('never invokes onBusyTurn when no hook is supplied', async () => {
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit(urgentInput('interrupt'));

    expect(result).toMatchObject({ kind: 'retry', reason: 'busy' });
  });

  it('keeps the busy retry result even when the hook throws', async () => {
    const onBusyTurn = vi.fn(async () => {
      throw new Error('stop-and-deliver bookkeeping failed');
    });
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.submit({ ...urgentInput('interrupt'), onBusyTurn });

    expect(result).toMatchObject({ kind: 'retry', reason: 'busy' });
    expect(onBusyTurn).toHaveBeenCalledTimes(1);
  });

  it('never invokes onBusyTurn while reconciling an urgent claim', async () => {
    // Reconcile mode re-reads receipts for an attempt that may already have
    // sent; it must never gain stop powers, so a busy classification there
    // would be a bug. Pin the invariant.
    const onBusyTurn = vi.fn(async () => {});
    const claim = urgentInput('interrupt');
    claim.claim.mode = 'reconcile';
    claim.claim.message.runtimeIdentity = 'runtime-vm-01';
    mocks.nodeAgentRequest.mockResolvedValue(protocolFixture.capabilities);
    const adapter = new DefaultVmPromptDeliveryAdapter(envWithTarget());

    const result = await adapter.reconcile({ ...claim, onBusyTurn });

    expect(result.kind).toBeOneOf(['accepted', 'ambiguous', 'retry']);
    expect(onBusyTurn).not.toHaveBeenCalled();
  });
});

describe('attachment delivery ordering', () => {
  const attachment = {
    uploadId: 'upload-1',
    filename: 'photo.png',
    size: 4,
    contentType: 'image/png',
  };
  it('records exhausted file work as terminal before reading R2 or sending', async () => {
    vi.clearAllMocks();
    const env = envWithTarget();
    env.R2 = { head: vi.fn() } as unknown as R2Bucket;
    const request = input(false);
    request.claim.message.metadata = { attachments: [attachment] };
    request.beforeAttachmentTransfer = () => {
      throw new AttachmentTransferBudgetExhausted();
    };
    mocks.nodeAgentRequest.mockResolvedValue(promptProtocolCapabilities);
    await expect(new DefaultVmPromptDeliveryAdapter(env).submit(request)).resolves.toMatchObject({
      kind: 'failed',
      reason: 'attachment_transfer',
    });
    expect(env.R2.head).not.toHaveBeenCalled();
    expect(mocks.transferWorkspaceAttachments).not.toHaveBeenCalled();
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    'requires current whole-batch completion before sending (owned=%s)',
    async (owned) => {
      vi.clearAllMocks();
      const env = envWithTarget();
      env.R2 = { head: vi.fn().mockResolvedValue({ size: 4 }) } as unknown as R2Bucket;
      const request = input(false);
      request.claim.message.metadata = { attachments: [attachment] };
      request.beforeAttachmentTransfer = vi.fn(() => true);
      request.afterAttachmentTransfer = vi.fn(() => owned);
      mocks.nodeAgentRequest.mockResolvedValue(promptProtocolCapabilities);
      mocks.transferWorkspaceAttachments.mockImplementation(async (transfer) => {
        expect(request.beforeAttachmentTransfer).toHaveBeenCalledTimes(1);
        expect(request.beforeAttachmentTransfer.mock.invocationCallOrder[0]).toBeLessThan(
          vi.mocked(env.R2.head).mock.invocationCallOrder[0]!
        );
        expect(request.afterAttachmentTransfer).not.toHaveBeenCalled();
        await transfer.beforeTransfer?.();
      });
      mocks.sendPromptToAgentOnNode.mockResolvedValue(
        acceptedPromptResponse(
          'acp-1',
          request.claim.message.id,
          String(promptProtocolCapabilities.runtimeIdentity),
          Date.now()
        )
      );
      const result = await new DefaultVmPromptDeliveryAdapter(env).submit(request);
      expect(request.afterAttachmentTransfer).toHaveBeenCalledOnce();
      expect(result.kind).toBe(owned ? 'accepted' : 'retry');
      expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledTimes(owned ? 1 : 0);
      if (owned)
        expect(request.afterAttachmentTransfer.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.sendPromptToAgentOnNode.mock.invocationCallOrder[0]!
        );
    }
  );
  it('copies owned staged files before sending an agent prompt and keeps bytes for retries', async () => {
    const env = envWithTarget();
    env.R2 = { head: vi.fn().mockResolvedValue({ size: 4 }) } as unknown as R2Bucket;
    const request = input(false);
    request.claim.message.metadata = { attachments: [attachment] };
    mocks.nodeAgentRequest.mockResolvedValue(promptProtocolCapabilities);
    mocks.transferWorkspaceAttachments.mockResolvedValue(undefined);
    mocks.sendPromptToAgentOnNode.mockResolvedValue(protocolFixture.newPrompt);
    await new DefaultVmPromptDeliveryAdapter(env).submit(request);
    expect(mocks.transferWorkspaceAttachments).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [attachment],
        userId: 'user-1',
        workspaceId: 'workspace-1',
        retainStaged: true,
      })
    );
    expect(mocks.transferWorkspaceAttachments.mock.invocationCallOrder.at(-1)).toBeLessThan(
      mocks.sendPromptToAgentOnNode.mock.invocationCallOrder.at(-1)!
    );
  });
  it.each([false, true])('honors the attachment lease fence (owned=%s)', async (owned) => {
    vi.clearAllMocks();
    const env = envWithTarget();
    env.R2 = { head: vi.fn().mockResolvedValue({ size: 4 }) } as unknown as R2Bucket;
    const request = input(false);
    request.claim.message.metadata = { attachments: [attachment] };
    request.beforeAttachmentTransfer = vi.fn(() => owned);
    mocks.nodeAgentRequest.mockResolvedValue(promptProtocolCapabilities);
    mocks.transferWorkspaceAttachments.mockImplementation(async (transfer) => {
      await transfer.beforeTransfer?.();
    });
    mocks.sendPromptToAgentOnNode.mockResolvedValue(
      acceptedPromptResponse(
        'acp-1',
        request.claim.message.id,
        String(promptProtocolCapabilities.runtimeIdentity),
        Date.now()
      )
    );
    const result = await new DefaultVmPromptDeliveryAdapter(env).submit(request);
    expect(request.beforeAttachmentTransfer).toHaveBeenCalledTimes(owned ? 2 : 1);
    expect(mocks.transferWorkspaceAttachments).toHaveBeenCalledTimes(owned ? 1 : 0);
    expect(result.kind).toBe(owned ? 'accepted' : 'retry');
    expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledTimes(owned ? 1 : 0);
  });

  it.each([false, true])(
    'does not submit when file transfer fails (permanent=%s)',
    async (permanent) => {
      vi.clearAllMocks();
      const env = envWithTarget();
      env.R2 = { head: vi.fn().mockResolvedValue({ size: 4 }) } as unknown as R2Bucket;
      const request = input(false);
      request.claim.message.metadata = { attachments: [attachment] };
      mocks.nodeAgentRequest.mockResolvedValue(promptProtocolCapabilities);
      mocks.transferWorkspaceAttachments.mockRejectedValue(
        Object.assign(new Error('transfer unavailable'), { permanent })
      );
      const result = await new DefaultVmPromptDeliveryAdapter(env).submit(request);
      expect(result).toMatchObject({
        kind: permanent ? 'failed' : 'retry',
        reason: 'attachment_transfer',
      });
      expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
    }
  );
  it('rejects attachments from a sender other than the workspace owner', async () => {
    vi.clearAllMocks();
    const request = input(false);
    request.claim.message.senderId = 'other-user';
    request.claim.message.metadata = { attachments: [attachment] };
    mocks.nodeAgentRequest.mockResolvedValue(promptProtocolCapabilities);
    const result = await new DefaultVmPromptDeliveryAdapter(envWithTarget()).submit(request);
    expect(result.kind).toBe('retry');
    expect(mocks.transferWorkspaceAttachments).not.toHaveBeenCalled();
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });
  it('copies a teammate’s own uploads into the owner’s workspace for a prompt sent on their behalf', async () => {
    vi.clearAllMocks();
    const env = envWithTarget();
    env.R2 = { head: vi.fn().mockResolvedValue({ size: 4 }) } as unknown as R2Bucket;
    const request = input(false);
    request.claim.message.senderId = 'teammate-1';
    request.claim.message.metadata = { attachments: [attachment], onBehalfOfUserId: 'user-1' };
    mocks.nodeAgentRequest.mockResolvedValue(promptProtocolCapabilities);
    mocks.transferWorkspaceAttachments.mockResolvedValue(undefined);
    mocks.sendPromptToAgentOnNode.mockResolvedValue(protocolFixture.newPrompt);
    await new DefaultVmPromptDeliveryAdapter(env).submit(request);
    expect(env.R2.head).toHaveBeenCalledWith('temp-uploads/teammate-1/upload-1/photo.png');
    expect(mocks.transferWorkspaceAttachments).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', uploaderUserId: 'teammate-1' })
    );
  });
  it('rejects a teammate’s attachments for a prompt sent on behalf of someone else', async () => {
    vi.clearAllMocks();
    const request = input(false);
    request.claim.message.senderId = 'teammate-1';
    request.claim.message.metadata = { attachments: [attachment], onBehalfOfUserId: 'other-owner' };
    mocks.nodeAgentRequest.mockResolvedValue(promptProtocolCapabilities);
    const result = await new DefaultVmPromptDeliveryAdapter(envWithTarget()).submit(request);
    expect(result.kind).toBe('retry');
    expect(mocks.transferWorkspaceAttachments).not.toHaveBeenCalled();
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });
});

describe('issued prompt receipt reconciliation never wakes a runtime', () => {
  beforeEach(() => vi.clearAllMocks());
  it.each([
    ['sleeping VM', { ...targetRow, workspace_status: 'sleeping' }],
    ['deleted VM', { ...targetRow, workspace_status: 'deleted' }],
    ['sleeping Instant', sleptContainerRow],
    ['missing workspace', null],
  ])('keeps %s ambiguous without replay, recovery, or provisioning', async (_label, row) => {
    mocks.ensureSessionRecovery.mockResolvedValue({ status: 'waking', taskId: 'task-1' });
    const request = input(false);
    request.claim.mode = 'reconcile';
    request.claim.message.sourceKind = 'scheduled_action';
    request.claim.message.runtimeIdentity = 'issued-runtime-1';
    // The schedule was cancelled after issue; the source guard allows only a
    // receipt lookup. Target resolution itself must not provision a new runtime.
    request.beforeSideEffect = async () => null;
    const result = await new DefaultVmPromptDeliveryAdapter(envWithTarget(row)).reconcile(request);
    expect(result.kind).toBe('ambiguous');
    expect(mocks.ensureSessionRecovery).not.toHaveBeenCalled();
    expect(mocks.wakeSession).not.toHaveBeenCalled();
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
    expect(mocks.nodeAgentRequest).not.toHaveBeenCalled();
  });
});
