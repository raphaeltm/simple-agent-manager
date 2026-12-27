/**
 * Miniflare integration tests for the TaskRunner Durable Object.
 *
 * Exercises state persistence, idempotency, and failure handling with
 * real D1 transactions and DO storage. Step handlers that make external
 * HTTP calls (Hetzner, VM agent) cannot be tested end-to-end in Miniflare,
 * so these tests focus on:
 *
 * 1. start() persists correct initial state
 * 2. start() idempotency (second call is no-op)
 * 3. getStatus() returns state with redacted mcpToken
 * 4. advanceWorkspaceReady() stores signal
 * 5. failTask() updates D1 and records status events (via alarm error path)
 *
 * TaskRunner DO: apps/api/src/durable-objects/task-runner/index.ts
 * State machine: apps/api/src/durable-objects/task-runner/state-machine.ts
 */
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';

import type {
  StartTaskInput,
  TaskRunner,
  TaskRunnerState,
} from '../../src/durable-objects/task-runner';
import { encrypt } from '../../src/services/encryption';
import { assertReplacementDeletionConfirmed } from '../../src/services/replacement-deletion-fence';
import { WORKSPACE_DELETION_DIAGNOSTIC_PREFIX } from '../../src/services/workspace-deletion';
import {
  seedInstallation,
  seedNode,
  seedProject,
  seedTask,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getStub(taskId: string): DurableObjectStub<TaskRunner> {
  const id = env.TASK_RUNNER.idFromName(taskId);
  return env.TASK_RUNNER.get(id) as DurableObjectStub<TaskRunner>;
}

const TEST_USER_ID = 'user-tr-test-001';
const TEST_PROJECT_ID = 'project-tr-test-001';
const TEST_INSTALLATION_ID = 'install-tr-test-001';

async function seedTestData(): Promise<void> {
  await seedUser(TEST_USER_ID, { githubId: 'gh-tr-test', email: 'tr-test@test.com' });
  await seedInstallation(TEST_INSTALLATION_ID, TEST_USER_ID);
  await seedProject(TEST_PROJECT_ID, TEST_USER_ID, TEST_INSTALLATION_ID);

  const { ciphertext, iv } = await encrypt(
    'hetzner-token-for-task-runner-tests',
    env.ENCRYPTION_KEY
  );
  await env.DATABASE.prepare(
    `INSERT OR IGNORE INTO credentials
       (id, user_id, provider, credential_type, credential_kind, is_active, encrypted_token, iv, created_at, updated_at)
     VALUES ('cred-tr-test-cloud', ?, 'hetzner', 'cloud-provider', 'api-key', 1, ?, ?, datetime('now'), datetime('now'))`
  )
    .bind(TEST_USER_ID, ciphertext, iv)
    .run();
}

async function seedTestTask(taskId: string): Promise<void> {
  await seedTask(taskId, TEST_PROJECT_ID, TEST_USER_ID);
}

/**
 * Build a minimal StartTaskInput for testing.
 */
function buildStartInput(taskId: string): StartTaskInput {
  return {
    taskId,
    projectId: TEST_PROJECT_ID,
    userId: TEST_USER_ID,
    config: {
      vmSize: 'medium',
      vmLocation: 'nbg1',
      branch: 'main',
      defaultBranch: 'main',
      preferredNodeId: null,
      userName: 'Test User',
      userEmail: 'test@test.com',
      githubId: 'gh-12345',
      taskTitle: `Test task ${taskId}`,
      taskDescription: 'A test task for Miniflare integration testing',
      repository: 'test-org/test-repo',
      installationId: TEST_INSTALLATION_ID,
      outputBranch: null,
      projectDefaultVmSize: null,
      chatSessionId: null,
      agentType: 'claude-code',
      workspaceProfile: null,
      devcontainerConfigName: null,
      cloudProvider: null,
      taskMode: 'task',
      model: null,
      permissionMode: null,
      opencodeProvider: null,
      opencodeBaseUrl: null,
      systemPromptAppend: null,
      attachments: null,
    },
  };
}

async function seedRecoveryAuthorization(input: {
  sourceTaskId: string;
  recoveryTaskId: string;
  workspaceId: string;
  chatSessionId: string;
}): Promise<StartTaskInput> {
  await seedWorkspace(input.workspaceId, null, TEST_USER_ID, {
    projectId: TEST_PROJECT_ID,
    status: 'sleeping',
  });
  await seedTask(input.sourceTaskId, TEST_PROJECT_ID, TEST_USER_ID, {
    status: 'awaiting_followup',
    workspaceId: input.workspaceId,
    taskMode: 'conversation',
  });
  await seedTask(input.recoveryTaskId, TEST_PROJECT_ID, TEST_USER_ID, {
    status: 'queued',
    taskMode: 'conversation',
  });
  await env.DATABASE.prepare(
    `UPDATE tasks
        SET chat_session_id = ?, recovery_source_task_id = ?,
            triggered_by = 'session-recovery', updated_at = datetime('now')
      WHERE id = ?`
  )
    .bind(input.chatSessionId, input.sourceTaskId, input.recoveryTaskId)
    .run();
  await env.DATABASE.prepare(
    `INSERT INTO session_snapshots
       (id, project_id, workspace_id, user_id, chat_session_id, runtime, status,
        degradation, manifest_r2_key, expires_at, sleeping_at, recovery_status,
        recovery_task_id, recovery_attempts, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'vm', 'available', 'none', ?, '2099-01-01T00:00:00.000Z',
             '2026-08-16T00:00:00.000Z', 'waking', ?, 1, datetime('now'), datetime('now'))`
  )
    .bind(
      `snapshot-${input.recoveryTaskId}`,
      TEST_PROJECT_ID,
      input.workspaceId,
      TEST_USER_ID,
      input.chatSessionId,
      `snapshots/${input.chatSessionId}/manifest.json`,
      input.recoveryTaskId
    )
    .run();

  const startInput = buildStartInput(input.recoveryTaskId);
  startInput.config.chatSessionId = input.chatSessionId;
  startInput.config.resumeSnapshotChatSessionId = input.chatSessionId;
  startInput.config.recoverySourceTaskId = input.sourceTaskId;
  startInput.config.taskMode = 'conversation';
  return startInput;
}

async function getTaskFromD1(
  taskId: string
): Promise<{ status: string; execution_step: string | null; error_message: string | null } | null> {
  return await env.DATABASE.prepare(
    `SELECT status, execution_step, error_message FROM tasks WHERE id = ?`
  )
    .bind(taskId)
    .first<{ status: string; execution_step: string | null; error_message: string | null }>();
}

async function getStatusEvents(
  taskId: string
): Promise<Array<{ from_status: string | null; to_status: string; reason: string | null }>> {
  const result = await env.DATABASE.prepare(
    `SELECT from_status, to_status, reason FROM task_status_events WHERE task_id = ? ORDER BY created_at ASC`
  )
    .bind(taskId)
    .all<{ from_status: string | null; to_status: string; reason: string | null }>();
  return result.results;
}

async function startWithoutAlarm(
  stub: DurableObjectStub<TaskRunner>,
  input: StartTaskInput
): Promise<void> {
  await runInDurableObject(stub, async (instance) => {
    await instance.start(input);
    await instance.ctx.storage.deleteAlarm();
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('TaskRunner DO — state persistence and idempotency', () => {
  it('allows an unguarded human follow-up to recover a completed conversation', async () => {
    await seedTestData();
    const taskId = 'tr-test-human-recovery-001';
    await seedTestTask(taskId);
    const input = buildStartInput(taskId);
    input.config.chatSessionId = 'tr-test-human-recovery-chat';
    input.config.resumeSnapshotChatSessionId = 'tr-test-human-recovery-chat';
    input.config.recoverySourceTaskId = null;

    const stub = getStub(taskId);
    await startWithoutAlarm(stub, input);

    expect(await stub.getStatus()).toMatchObject({
      taskId,
      config: {
        resumeSnapshotChatSessionId: 'tr-test-human-recovery-chat',
        recoverySourceTaskId: null,
      },
    });
  });

  it('fences an unguarded recovery at TaskRunner start when predecessor deletion becomes unconfirmed', async () => {
    await seedTestData();
    const sourceTaskId = 'tr-human-recovery-delete-source';
    const recoveryTaskId = 'tr-human-recovery-delete-replacement';
    const workspaceId = 'tr-human-recovery-delete-workspace';
    await seedWorkspace(workspaceId, null, TEST_USER_ID, {
      projectId: TEST_PROJECT_ID,
      status: 'sleeping',
    });
    await seedTask(sourceTaskId, TEST_PROJECT_ID, TEST_USER_ID, {
      status: 'completed',
      workspaceId,
      taskMode: 'conversation',
    });
    await seedTestTask(recoveryTaskId);

    // This is the session-recovery preflight. The race begins after it passes.
    await expect(
      assertReplacementDeletionConfirmed(env, {
        sourceTaskId,
        projectId: TEST_PROJECT_ID,
        userId: TEST_USER_ID,
      })
    ).resolves.toBeUndefined();

    await env.DATABASE.prepare(
      `UPDATE workspaces SET status = 'stopping', error_message = ? WHERE id = ?`
    )
      .bind(`${WORKSPACE_DELETION_DIAGNOSTIC_PREFIX}timeout`, workspaceId)
      .run();

    const input = buildStartInput(recoveryTaskId);
    input.config.chatSessionId = 'tr-human-recovery-delete-chat';
    input.config.resumeSnapshotChatSessionId = 'tr-human-recovery-delete-chat';
    input.config.recoverySourceTaskId = null;
    input.config.retrySourceTaskId = sourceTaskId;
    input.config.taskMode = 'conversation';
    const stub = getStub(recoveryTaskId);

    await runInDurableObject(stub, async (instance) => {
      await expect(instance.start(input)).rejects.toThrow(
        `Replacement is fenced while workspace ${workspaceId} deletion is unconfirmed`
      );
      expect(await instance.ctx.storage.get('state')).toBeUndefined();
      expect(await instance.ctx.storage.getAlarm()).toBeNull();
    });

    expect(await stub.getStatus()).toBeNull();
    expect(
      await env.DATABASE.prepare(`SELECT COUNT(*) AS count FROM nodes WHERE user_id = ?`)
        .bind(TEST_USER_ID)
        .first<{ count: number }>()
    ).toEqual({ count: 0 });
  });

  it('rejects a recovery whose source authority is revoked at the start boundary', async () => {
    await seedTestData();
    const input = await seedRecoveryAuthorization({
      sourceTaskId: 'tr-recovery-source-revoked-start',
      recoveryTaskId: 'tr-recovery-revoked-start',
      workspaceId: 'tr-recovery-workspace-revoked-start',
      chatSessionId: 'tr-recovery-chat-revoked-start',
    });
    await env.DATABASE.prepare(`UPDATE tasks SET status = 'completed' WHERE id = ?`)
      .bind(input.config.recoverySourceTaskId)
      .run();
    const stub = getStub(input.taskId);

    await runInDurableObject(stub, async (instance) => {
      await expect(instance.start(input)).rejects.toThrow('Session recovery authority was revoked');
    });
    expect(await stub.getStatus()).toBeNull();
    await runInDurableObject(stub, async (instance) => {
      expect(await instance.ctx.storage.getAlarm()).toBeNull();
    });
  });

  it('start() persists initial state with correct shape', async () => {
    await seedTestData();
    const taskId = 'tr-test-start-001';
    await seedTestTask(taskId);

    const stub = getStub(taskId);
    const input = buildStartInput(taskId);

    await startWithoutAlarm(stub, input);

    // Read internal state via getStatus
    const status = await stub.getStatus();

    expect(status).toBeTruthy();
    expect(status!.taskId).toBe(taskId);
    expect(status!.projectId).toBe(TEST_PROJECT_ID);
    expect(status!.userId).toBe(TEST_USER_ID);
    expect(status!.currentStep).toBe('node_selection');
    expect(status!.retryCount).toBe(0);
    expect(status!.completed).toBe(false);
    expect(status!.version).toBe(1);

    // Step results should be initialized
    expect(status!.stepResults.nodeId).toBeNull();
    expect(status!.stepResults.workspaceId).toBeNull();
    expect(status!.stepResults.agentSessionId).toBeNull();
    expect(status!.stepResults.autoProvisioned).toBe(false);
  });

  it('start() is idempotent — second call is a no-op', async () => {
    await seedTestData();
    const taskId = 'tr-test-idempotent-001';
    await seedTestTask(taskId);

    const stub = getStub(taskId);
    const input = buildStartInput(taskId);

    // First call
    await startWithoutAlarm(stub, input);
    const statusAfterFirst = await stub.getStatus();
    const createdAt = statusAfterFirst!.createdAt;

    // Second call — should be a no-op
    await startWithoutAlarm(stub, input);
    const statusAfterSecond = await stub.getStatus();

    // CreatedAt should not change (state was not re-initialized)
    expect(statusAfterSecond!.createdAt).toBe(createdAt);
    expect(statusAfterSecond!.currentStep).toBe('node_selection');
  });

  it('getStatus() redacts mcpToken', async () => {
    await seedTestData();
    const taskId = 'tr-test-redact-001';
    await seedTestTask(taskId);

    const stub = getStub(taskId);
    const input = buildStartInput(taskId);
    await startWithoutAlarm(stub, input);

    // Manually inject a mock mcpToken into DO state
    await runInDurableObject(stub, async (instance) => {
      const state = await instance.ctx.storage.get<TaskRunnerState>('state');
      if (state) {
        state.stepResults.mcpToken = 'secret-token-12345';
        await instance.ctx.storage.put('state', state);
      }
    });

    const status = await stub.getStatus();
    expect(status!.stepResults.mcpToken).toBe('[redacted]');
  });

  it('getStatus() returns null when no state exists', async () => {
    const stub = getStub('tr-test-nostate-001');
    const status = await stub.getStatus();
    expect(status).toBeNull();
  });
});

describe('TaskRunner DO — advanceWorkspaceReady', () => {
  it('stores the workspace-ready signal in state', async () => {
    await seedTestData();
    const taskId = 'tr-test-ws-ready-001';
    await seedTestTask(taskId);

    const stub = getStub(taskId);
    await startWithoutAlarm(stub, buildStartInput(taskId));

    await runInDurableObject(stub, async (instance) => {
      const state = (await instance.ctx.storage.get<TaskRunnerState>('state'))!;
      state.stepResults.workspaceId = 'current-workspace';
      await instance.ctx.storage.put('state', state);
    });

    // Send workspace ready signal
    await stub.advanceWorkspaceReady('running', null, 'current-workspace');

    const status = await stub.getStatus();
    expect(status!.workspaceReadyReceived).toBe(true);
    expect(status!.workspaceReadyStatus).toBe('running');
    expect(status!.workspaceErrorMessage).toBeNull();
  });

  it('stores error signal when workspace reports error', async () => {
    await seedTestData();
    const taskId = 'tr-test-ws-error-001';
    await seedTestTask(taskId);

    const stub = getStub(taskId);
    await startWithoutAlarm(stub, buildStartInput(taskId));

    await runInDurableObject(stub, async (instance) => {
      const state = (await instance.ctx.storage.get<TaskRunnerState>('state'))!;
      state.stepResults.workspaceId = 'current-workspace';
      await instance.ctx.storage.put('state', state);
    });
    await stub.advanceWorkspaceReady('error', 'container failed to start', 'current-workspace');

    const status = await stub.getStatus();
    expect(status!.workspaceReadyReceived).toBe(true);
    expect(status!.workspaceReadyStatus).toBe('error');
    expect(status!.workspaceErrorMessage).toBe('container failed to start');
  });

  it.each(['running', 'error'] as const)(
    'ignores a delayed %s callback from the previous wake workspace',
    async (signal) => {
      await seedTestData();
      const taskId = 'tr-stale-callback-' + signal;
      await seedTestTask(taskId);
      const stub = getStub(taskId);
      await startWithoutAlarm(stub, buildStartInput(taskId));
      await runInDurableObject(stub, async (instance) => {
        const state = (await instance.ctx.storage.get<TaskRunnerState>('state'))!;
        state.stepResults.workspaceId = 'new-wake-workspace';
        state.config.recoveryAttemptId = 'new-wake';
        await instance.ctx.storage.put('state', state);
      });

      await stub.advanceWorkspaceReady(
        signal,
        signal === 'error' ? 'Old runtime failed' : null,
        'old-wake-workspace'
      );

      expect(await stub.getStatus()).toMatchObject({
        workspaceReadyReceived: false,
        workspaceReadyStatus: null,
        workspaceErrorMessage: null,
        stepResults: { workspaceId: 'new-wake-workspace' },
        config: { recoveryAttemptId: 'new-wake' },
      });
    }
  );

  it('is a no-op when state is completed', async () => {
    await seedTestData();
    const taskId = 'tr-test-ws-completed-001';
    await seedTestTask(taskId);

    const stub = getStub(taskId);
    await startWithoutAlarm(stub, buildStartInput(taskId));

    // Mark DO as completed
    await runInDurableObject(stub, async (instance) => {
      const state = await instance.ctx.storage.get<TaskRunnerState>('state');
      if (state) {
        state.completed = true;
        await instance.ctx.storage.put('state', state);
      }
    });

    // Should not throw, just return
    await stub.advanceWorkspaceReady('running', null, 'current-workspace');

    // workspaceReadyReceived should still be false (no-op)
    await runInDurableObject(stub, async (instance) => {
      const state = await instance.ctx.storage.get<TaskRunnerState>('state');
      expect(state!.workspaceReadyReceived).toBe(false);
    });
  });
});

describe('TaskRunner DO — failure handling', () => {
  it('revalidates recovery authority before the first resource-creating alarm step', async () => {
    await seedTestData();
    const input = await seedRecoveryAuthorization({
      sourceTaskId: 'tr-recovery-source-revoked-alarm',
      recoveryTaskId: 'tr-recovery-revoked-alarm',
      workspaceId: 'tr-recovery-workspace-revoked-alarm',
      chatSessionId: 'tr-recovery-chat-revoked-alarm',
    });
    const stub = getStub(input.taskId);
    await startWithoutAlarm(stub, input);
    await env.DATABASE.prepare(`UPDATE tasks SET status = 'completed' WHERE id = ?`)
      .bind(input.config.recoverySourceTaskId)
      .run();

    await runInDurableObject(stub, async (instance) => {
      await instance.alarm();
    });

    expect(await stub.getStatus()).toMatchObject({
      completed: true,
      currentStep: 'node_selection',
    });
    expect(await getTaskFromD1(input.taskId)).toMatchObject({
      status: 'failed',
      error_message: expect.stringContaining('Session recovery authority was revoked'),
    });
    expect(
      await env.DATABASE.prepare(`SELECT chat_session_id FROM tasks WHERE id = ?`)
        .bind(input.config.recoverySourceTaskId)
        .first()
    ).toEqual({ chat_session_id: input.config.chatSessionId });
  });

  it('revalidates again after alarm entry and before allocating a node', async () => {
    await seedTestData();
    const input = await seedRecoveryAuthorization({
      sourceTaskId: 'tr-recovery-source-mid-step',
      recoveryTaskId: 'tr-recovery-mid-step',
      workspaceId: 'tr-recovery-workspace-mid-step',
      chatSessionId: 'tr-recovery-chat-mid-step',
    });
    input.config.credentialAttributionUserId = TEST_USER_ID;
    input.config.credentialAttributionProjectId = null;
    input.config.credentialAttributionSource = 'user';
    const stub = getStub(input.taskId);
    await startWithoutAlarm(stub, input);
    await runInDurableObject(stub, async (instance) => {
      const state = await instance.ctx.storage.get<TaskRunnerState>('state');
      if (!state) throw new Error('TaskRunner state was not initialized');
      state.currentStep = 'node_provisioning';
      state.provisioningStartedAt = Date.now();
      await instance.ctx.storage.put('state', state);
    });
    await env.DATABASE.prepare(`UPDATE tasks SET execution_step = 'node_selection' WHERE id = ?`)
      .bind(input.taskId)
      .run();
    // Deterministic adversarial barrier: alarm-entry authorization reads the
    // live source first. The handler's first execution-step write then
    // terminalizes that source in D1 before allocation-boundary validation.
    await env.DATABASE.prepare(
      `
      CREATE TRIGGER revoke_source_during_node_provisioning
      AFTER UPDATE OF execution_step ON tasks
      WHEN NEW.id = '${input.taskId}' AND NEW.execution_step = 'node_provisioning'
      BEGIN
        UPDATE tasks
           SET status = 'completed'
         WHERE id = '${input.config.recoverySourceTaskId}';
      END;
    `
    ).run();
    const before = await env.DATABASE.prepare(
      `SELECT COUNT(*) AS count FROM nodes WHERE user_id = ?`
    )
      .bind(TEST_USER_ID)
      .first<{ count: number }>();

    await runInDurableObject(stub, async (instance) => instance.alarm());

    const after = await env.DATABASE.prepare(
      `SELECT COUNT(*) AS count FROM nodes WHERE user_id = ?`
    )
      .bind(TEST_USER_ID)
      .first<{ count: number }>();
    expect(after?.count).toBe(before?.count);
    expect(await getTaskFromD1(input.taskId)).toMatchObject({
      status: 'failed',
      error_message: expect.stringContaining('Session recovery authority was revoked'),
    });
  });

  it('terminalizes a task whose reused claimed node was deleted without returning the node to warm reuse', async () => {
    await seedTestData();
    const taskId = 'tr-test-claimed-node-deleted-001';
    const nodeId = 'tr-test-node-deleted-001';
    await seedNode(nodeId, TEST_USER_ID, {
      status: 'deleted',
      healthStatus: 'stale',
      warmSince: null,
    });
    await seedTask(taskId, TEST_PROJECT_ID, TEST_USER_ID, {
      autoProvisionedNodeId: nodeId,
      executionStep: 'node_agent_ready',
    });

    const stub = getStub(taskId);
    await runInDurableObject(stub, async (instance) => {
      await instance.start(buildStartInput(taskId));
      await instance.ctx.storage.deleteAlarm();
      const state = await instance.ctx.storage.get<TaskRunnerState>('state');
      if (!state) throw new Error('TaskRunner state was not initialized');
      state.currentStep = 'node_agent_ready';
      state.stepResults.nodeId = nodeId;
      state.stepResults.autoProvisioned = false;
      state.agentReadyStartedAt = Date.now() - 65_000;
      await instance.ctx.storage.put('state', state);

      await instance.alarm();

      expect(await instance.ctx.storage.getAlarm()).toBeNull();
    });

    const status = await stub.getStatus();
    expect(status).toMatchObject({
      completed: true,
      currentStep: 'node_agent_ready',
      stepResults: {
        nodeId,
        autoProvisioned: false,
      },
    });

    const dbTask = await getTaskFromD1(taskId);
    expect(dbTask).toMatchObject({
      status: 'failed',
      execution_step: null,
      error_message: expect.stringContaining(
        `Provisioned node ${nodeId} disappeared during node_agent_ready`
      ),
    });
    expect(await getStatusEvents(taskId)).toContainEqual(
      expect.objectContaining({
        from_status: 'delegated',
        to_status: 'failed',
        reason: expect.stringContaining(
          `Provisioned node ${nodeId} disappeared during node_agent_ready`
        ),
      })
    );

    const node = await env.DATABASE.prepare(`SELECT status, warm_since FROM nodes WHERE id = ?`)
      .bind(nodeId)
      .first<{ status: string; warm_since: string | null }>();
    expect(node).toEqual({ status: 'deleted', warm_since: null });
  });

  it('an unknown execution step fails the task and records a status event', async () => {
    await seedTestData();
    const taskId = 'tr-test-fail-001';
    await seedTestTask(taskId);

    const stub = getStub(taskId);
    await runInDurableObject(stub, async (instance) => {
      await instance.start(buildStartInput(taskId));
      await instance.ctx.storage.deleteAlarm();
      const state = await instance.ctx.storage.get<TaskRunnerState>('state');
      if (state) {
        state.currentStep = 'unsupported_test_step' as TaskRunnerState['currentStep'];
        await instance.ctx.storage.put('state', state);
      }
      await instance.alarm();
    });

    const status = await stub.getStatus();
    expect(status!.completed).toBe(true);

    const dbTask = await getTaskFromD1(taskId);
    expect(dbTask!.status).toBe('failed');
    expect(dbTask!.error_message).toContain('Unknown execution step: unsupported_test_step');

    const events = await getStatusEvents(taskId);
    expect(events).toContainEqual(
      expect.objectContaining({
        from_status: 'delegated',
        to_status: 'failed',
        reason: expect.stringContaining('Unknown execution step: unsupported_test_step'),
      })
    );
  });

  it('alarm is a no-op on completed state', async () => {
    await seedTestData();
    const taskId = 'tr-test-alarm-noop-001';
    await seedTestTask(taskId);

    const stub = getStub(taskId);
    await startWithoutAlarm(stub, buildStartInput(taskId));

    // Mark completed
    await runInDurableObject(stub, async (instance) => {
      const state = await instance.ctx.storage.get<TaskRunnerState>('state');
      if (state) {
        state.completed = true;
        await instance.ctx.storage.put('state', state);
      }
    });

    // Alarm should be a no-op — no state changes
    await runInDurableObject(stub, async (instance) => {
      await instance.alarm();
    });

    const status = await stub.getStatus();
    expect(status!.completed).toBe(true);
    // D1 task should still be delegated (failTask was never called)
    const dbTask = await getTaskFromD1(taskId);
    expect(dbTask!.status).toBe('delegated');
  });

  it('alarm with no state is a no-op', async () => {
    const stub = getStub('tr-test-alarm-nostate-001');

    // Should not throw
    await runInDurableObject(stub, async (instance) => {
      await instance.alarm();
    });
  });
});

describe('stable TaskRunner reactivation', () => {
  async function stableWake(taskId: string) {
    await seedTestData();
    const input = await seedRecoveryAuthorization({
      sourceTaskId: `${taskId}-legacy-source`,
      recoveryTaskId: taskId,
      workspaceId: `${taskId}-workspace`,
      chatSessionId: `${taskId}-chat`,
    });
    await env.DATABASE.prepare(
      `UPDATE tasks SET recovery_source_task_id = NULL, triggered_by = 'mcp' WHERE id = ?`
    )
      .bind(taskId)
      .run();
    await env.DATABASE.prepare(
      `UPDATE session_snapshots SET recovery_attempt_id = 'wake-1' WHERE recovery_task_id = ?`
    )
      .bind(taskId)
      .run();
    input.config.recoverySourceTaskId = taskId;
    input.config.recoveryAttemptId = 'wake-1';
    return input;
  }

  it('requires the current wake acknowledgement and does not reset progressed state on retry', async () => {
    const input = await stableWake('tr-stable-idempotent');
    const stub = getStub(input.taskId);
    await runInDurableObject(stub, async (instance) => {
      await instance.start(buildStartInput(input.taskId));
      const old = (await instance.ctx.storage.get<TaskRunnerState>('state'))!;
      old.completed = true;
      old.currentStep = 'running';
      old.rejectedAutoProvisionedNodeId = 'old-rejected-node';
      old.workspacePlacementRejections = 3;
      old.startupBacklogConflicts = 3;
      old.machineUpdateWaitStartedAt = 1;
      await instance.ctx.storage.put('state', old);
      await instance.ctx.storage.deleteAlarm();
      expect(await instance.ensureStarted('wake-1')).toBe(false);
      await instance.reactivate(input);
      expect(await instance.ensureStarted('wake-1')).toBe(true);
      const waking = (await instance.ctx.storage.get<TaskRunnerState>('state'))!;
      expect(waking.rejectedAutoProvisionedNodeId).toBeUndefined();
      expect(waking.workspacePlacementRejections).toBe(0);
      expect(waking.machineUpdateWaitStartedAt).toBeUndefined();
      expect(waking.startupBacklogConflicts).toBe(0);
      waking.currentStep = 'workspace_creation';
      waking.stepResults.nodeId = 'already-selected';
      waking.rejectedAutoProvisionedNodeId = 'this-attempt-rejected-node';
      await instance.ctx.storage.put('state', waking);
      await instance.reactivate(input);
      expect(await instance.getStatus()).toMatchObject({
        currentStep: 'workspace_creation',
        rejectedAutoProvisionedNodeId: 'this-attempt-rejected-node',
        stepResults: { nodeId: 'already-selected' },
      });
      await instance.ctx.storage.deleteAlarm();
    });
  });

  it('measures its placement again when a wake reactivates the runner', async () => {
    const input = await stableWake('tr-stable-placement');
    const trace = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('fl=1\ncolo=IAD\n'));
    const stub = getStub(input.taskId);
    await runInDurableObject(stub, async (instance) => {
      await instance.start(buildStartInput(input.taskId));
      const old = (await instance.ctx.storage.get<TaskRunnerState>('state'))!;
      old.completed = true;
      old.currentStep = 'running';
      await instance.ctx.storage.put('state', old);
      await instance.ctx.storage.deleteAlarm();
      await instance.reactivate({
        ...input,
        placement: {
          callerColo: null,
          locationHint: 'enam',
          hintSource: 'd1-primary',
          probeSamples: 2,
          probeTimeoutMs: 100,
        },
      });
      await instance.ctx.storage.deleteAlarm();
    });
    // The start carried no placement (no probe); only the wake writes a row.
    let rows: { phase: string }[] = [];
    for (let i = 0; i < 50 && rows.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      ({ results: rows } = await env.DATABASE.prepare(
        `SELECT phase FROM lifecycle_phase_timings WHERE task_id = ? AND operation = 'runner_placement'`
      )
        .bind(input.taskId)
        .all<{ phase: string }>());
    }
    expect(rows).toEqual([{ phase: 'd1_round_trip' }]);
    trace.mockRestore();
  });

  it('rejects an old wake RPC and alarm after a new claim without failing the stable task', async () => {
    const input = await stableWake('tr-stable-stale');
    const stub = getStub(input.taskId);
    await runInDurableObject(stub, async (instance) => {
      await instance.reactivate(input);
      await instance.ctx.storage.deleteAlarm();
    });
    await env.DATABASE.prepare(
      `UPDATE session_snapshots SET recovery_attempt_id = 'wake-2' WHERE recovery_task_id = ?`
    )
      .bind(input.taskId)
      .run();
    await runInDurableObject(stub, async (instance) => {
      expect(await instance.ensureStarted('wake-1')).toBe(false);
      await expect(instance.reactivate(input)).rejects.toThrow(
        'Session recovery authority was revoked'
      );
      await instance.alarm();
      expect((await getTaskFromD1(input.taskId))?.status).toBe('queued');
      await instance.reactivate({
        ...input,
        config: { ...input.config, recoveryAttemptId: 'wake-2' },
      });
      expect(await instance.ensureStarted('wake-2')).toBe(true);
      await instance.ctx.storage.deleteAlarm();
    });
  });
});

describe('TaskRunner state write fencing', () => {
  it('rejects a late original-run write after the first wake commits', async () => {
    await seedTestData();
    const taskId = 'tr-late-original-write';
    await seedTestTask(taskId);
    const stub = getStub(taskId);
    await runInDurableObject(stub, async (instance) => {
      await instance.start(buildStartInput(taskId));
      const oldState = (await instance.ctx.storage.get<TaskRunnerState>('state'))!;
      const { taskRunnerAttemptContext } =
        await import('../../src/durable-objects/task-runner/attempt-storage');
      const oldContext = taskRunnerAttemptContext(instance.ctx, oldState, env.DATABASE);
      const newState = {
        ...oldState,
        config: { ...oldState.config, recoveryAttemptId: 'wake-new' },
      };
      await instance.ctx.storage.put('state', newState);
      oldState.completed = true;
      await expect(oldContext.storage.put('state', oldState)).rejects.toThrow(
        'Session recovery authority was revoked'
      );
      await expect(oldContext.storage.setAlarm(Date.now())).rejects.toThrow(
        'Session recovery authority was revoked'
      );
      expect(await instance.getStatus()).toMatchObject({
        completed: false,
        config: { recoveryAttemptId: 'wake-new' },
      });
      await instance.ctx.storage.deleteAlarm();
    });
  });
});
