/** Real callers and provisionNode on SQLite; provider/JWT/cloud-init boundaries use the shared fixture. */
import './node-tunnel-fixture';

import { ProviderError } from '@simple-agent-manager/providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DIRECT_PROVISIONING_KEY,
  type DirectProvisioningIntent,
  NodeLifecycleProvisioning,
} from '../../../src/durable-objects/node-lifecycle-provisioning';
import {
  type StartTaskInput,
  TaskRunner,
  type TaskRunnerState,
} from '../../../src/durable-objects/task-runner';
import type { DirectWorkspaceCreationInput } from '../../../src/services/direct-workspace-creation';
import { runNodeTunnelCleanupSweep } from '../../../src/services/node-tunnel-cleanup';
import { cf, env, freshNode, journal, mocks, readNode, sqlite, USER } from './node-tunnel-fixture';

// Storage/transport substitute only: both production alarm handlers and their SQL run unchanged.
function context() {
  const values = new Map<string, unknown>();
  const pending: Promise<unknown>[] = [];
  let alarm: number | null = null;
  const storage = {
    get: async <T>(key: string) => structuredClone(values.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => {
      values.set(key, structuredClone(value));
    },
    delete: async (key: string) => values.delete(key),
    getAlarm: async () => alarm,
    setAlarm: async (time: number) => {
      alarm = time;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(storage),
  };
  return {
    ctx: {
      storage,
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    } as unknown as DurableObjectState,
    storage,
    alarm: () => alarm,
    async drain() {
      while (pending.length) await Promise.all(pending.splice(0));
    },
  };
}

const PROJECT = 'tunnel-retry-project';
const TASK = 'tunnel-retry-task';
let now: number;
beforeEach(() => {
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  sqlite.prepare('INSERT INTO users (id,status) VALUES (?,?)').run(USER, 'active');
  sqlite.prepare('INSERT INTO projects (id,user_id) VALUES (?,?)').run(PROJECT, USER);
  sqlite
    .prepare("INSERT INTO tasks (id,project_id,user_id,status) VALUES (?,?,?,'queued')")
    .run(TASK, PROJECT, USER);
  Object.assign(env, {
    COMPUTE_QUOTA_ENFORCEMENT_ENABLED: 'false',
    VM_ADMISSION_CONTROL_MODE: 'enforce',
    TASK_RUNNER_STEP_MAX_RETRIES: '3',
    NODE_PROVISIONING_MAX_ATTEMPTS: '3',
    NODE_PROVISIONING_RETRY_INTERVAL_MS: '30000',
    NODE_LIFECYCLE: { idFromName: (id: string) => id, get: () => ({ markIdle: async () => {} }) },
  });
});

function startInput(): StartTaskInput {
  return {
    taskId: TASK,
    projectId: PROJECT,
    userId: USER,
    config: {
      vmSize: 'medium',
      vmLocation: 'nbg1',
      branch: 'main',
      defaultBranch: 'main',
      preferredNodeId: null,
      userName: 'Test',
      userEmail: 'test@example.test',
      githubId: null,
      taskTitle: 'Tunnel retry',
      taskDescription: 'Test',
      repository: 'test/repo',
      installationId: null,
      outputBranch: null,
      projectDefaultVmSize: null,
      chatSessionId: null,
      agentType: 'claude-code',
      workspaceProfile: null,
      devcontainerConfigName: null,
      cloudProvider: 'hetzner',
      providerInstanceType: 'cx33',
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

async function runner() {
  const f = context();
  const instance = new TaskRunner(f.ctx, env);
  await instance.start(startInput());
  const state = (await f.storage.get<TaskRunnerState>('state'))!;
  state.currentStep = 'node_provisioning';
  await f.storage.put('state', state);
  await f.storage.deleteAlarm();
  return { ...f, instance, state: () => f.storage.get<TaskRunnerState>('state') };
}

async function direct(withWorkspace = false) {
  const node = await freshNode();
  const f = context();
  let instance = new NodeLifecycleProvisioning(f.ctx, env);
  if (withWorkspace) {
    sqlite
      .prepare(
        "INSERT INTO workspaces (id,node_id,user_id,project_id,status,created_at) VALUES ('direct-workspace',NULL,?,?,'creating',?)"
      )
      .run(USER, PROJECT, new Date(now).toISOString());
    sqlite
      .prepare(
        "UPDATE tasks SET workspace_id='direct-workspace',status='in_progress',task_mode='conversation',triggered_by='user',execution_step='workspace_creation' WHERE id=?"
      )
      .run(TASK);
    sqlite
      .prepare(
        "INSERT INTO compute_usage (id,workspace_id,user_id,started_at) VALUES ('usage','direct-workspace',?,?)"
      )
      .run(USER, new Date(now).toISOString());
  }
  // Only failure-before-allocation is reached by this workspace fixture. Placement/dispatch
  // fields are irrelevant until allocation succeeds, which this test forbids at the boundary.
  const workspace = withWorkspace
    ? ({
        placement: {
          id: 'direct-workspace',
          nodeId: node.id,
          userId: USER,
          projectId: PROJECT,
          createdAt: new Date(now).toISOString(),
        },
        linkedProject: { id: PROJECT },
        taskId: TASK,
        chatSessionId: null,
        mustProvisionNode: true,
        gitUserName: null,
        gitUserEmail: null,
      } as DirectWorkspaceCreationInput)
    : undefined;
  await instance.start({ nodeId: node.id, userId: USER, workspace });
  const intent = () => f.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
  const tick = async () => {
    now = f.alarm() ?? now;
    await instance.alarm();
    await f.drain();
  };
  return {
    ...f,
    node,
    instance,
    intent,
    tick,
    restart() {
      instance = new NodeLifecycleProvisioning(f.ctx, env);
    },
  };
}

describe('TaskRunner tunnel setup retry', () => {
  it.each([429, 503, undefined])(
    'releases its node and lease on %s and succeeds on the next alarm',
    async (status) => {
      let heldLease = false;
      cf.inject('tunnel.token', {
        kind: 'hook',
        run() {
          const leases = sqlite
            .prepare('SELECT owner_task_id,inflight_node_id FROM vm_provisioning_leases')
            .all() as Array<{ owner_task_id: string; inflight_node_id: string }>;
          expect(leases).toHaveLength(1);
          expect(leases[0]).toMatchObject({
            owner_task_id: TASK,
            inflight_node_id: expect.any(String),
          });
          heldLease = true;
          throw new TypeError('fetch failed');
        },
      });
      cf.inject('tunnel.token', status ? { kind: 'status', status } : { kind: 'network' }, 2);
      const f = await runner();
      await f.instance.alarm();
      await f.drain();
      expect(heldLease).toBe(true);
      expect(await f.state()).toMatchObject({
        completed: false,
        retryCount: 1,
        stepResults: { nodeId: null, autoProvisioned: false },
        admissionScopeKey: null,
        admissionLeaseToken: null,
      });
      expect(sqlite.prepare('SELECT id FROM nodes').all()).toEqual([]);
      expect(
        sqlite.prepare('SELECT auto_provisioned_node_id FROM tasks WHERE id=?').get(TASK)
      ).toEqual({ auto_provisioned_node_id: null });
      expect(sqlite.prepare('SELECT owner_task_id FROM vm_provisioning_leases').all()).toEqual([]);
      expect(mocks.createVM).not.toHaveBeenCalled();
      expect(f.alarm()! - Date.now()).toBe(10000);
      await runNodeTunnelCleanupSweep(env);
      expect(cf.liveTunnels()).toEqual([]);
      expect(cf.records()).toEqual([]);
      now = f.alarm()!;
      await f.instance.alarm();
      await f.drain();
      expect(await f.state()).toMatchObject({ currentStep: 'node_agent_ready', retryCount: 0 });
      expect(mocks.createVM).toHaveBeenCalledTimes(1);
    }
  );

  it('exhausts four attempts, keeps the cause, and leaves no node or lease', async () => {
    cf.inject('tunnel.token', { kind: 'status', status: 503 }, 12);
    const f = await runner();
    const waits: number[] = [];
    for (let n = 0; n < 4; n++) {
      await f.instance.alarm();
      await f.drain();
      if (n < 3) {
        waits.push(f.alarm()! - now);
        now = f.alarm()!;
      }
    }
    expect(waits).toEqual([10000, 20000, 40000]);
    expect(await f.state()).toMatchObject({ completed: true, retryCount: 3 });
    expect(
      sqlite.prepare('SELECT status,error_message FROM tasks WHERE id=?').get(TASK)
    ).toMatchObject({
      status: 'failed',
      error_message: expect.stringContaining('Cloudflare tunnel.token failed: HTTP 503'),
    });
    expect(sqlite.prepare('SELECT id FROM nodes').all()).toEqual([]);
    expect(sqlite.prepare('SELECT owner_task_id FROM vm_provisioning_leases').all()).toEqual([]);
    await runNodeTunnelCleanupSweep(env);
    expect(cf.liveTunnels()).toEqual([]);
    expect(cf.records()).toEqual([]);
    expect(mocks.createVM).not.toHaveBeenCalled();
  });

  it.each([401, 403, 400])('fails fast on permanent tunnel HTTP %s', async (status) => {
    cf.inject('tunnel.token', { kind: 'status', status });
    const f = await runner();
    await f.instance.alarm();
    await f.drain();
    expect(await f.state()).toMatchObject({ completed: true, retryCount: 0 });
    expect(sqlite.prepare('SELECT error_message FROM tasks WHERE id=?').get(TASK)).toMatchObject({
      error_message: expect.stringContaining(`HTTP ${status}`),
    });
    expect(mocks.createVM).not.toHaveBeenCalled();
  });

  it('still fails fast on provider rate limiting', async () => {
    mocks.createVM.mockRejectedValue(
      new ProviderError('hetzner', 429, 'Provider rate limited', { category: 'rate_limited' })
    );
    const f = await runner();
    await f.instance.alarm();
    await f.drain();
    expect(await f.state()).toMatchObject({ completed: true, retryCount: 0 });
    expect(mocks.createVM).toHaveBeenCalledTimes(1);
  });

  it('retries the default transport permission probe before a tunnel or VM exists', async () => {
    delete env.VM_AGENT_TRANSPORT;
    cf.inject('tunnel.permission_probe', { kind: 'status', status: 503 }, 3);
    const f = await runner();
    await f.instance.alarm();
    await f.drain();
    expect(await f.state()).toMatchObject({
      completed: false,
      retryCount: 1,
      stepResults: { nodeId: null },
    });
    expect(cf.callCount('tunnel.create')).toBe(0);
    now = f.alarm()!;
    await f.instance.alarm();
    await f.drain();
    expect(await f.state()).toMatchObject({ currentStep: 'node_agent_ready', retryCount: 0 });
    expect(mocks.createVM).toHaveBeenCalledTimes(1);
  });

  it('uses the typed no-response recovery action even when remote detail says invalid', async () => {
    cf.inject(
      'tunnel.token',
      {
        kind: 'hook',
        run() {
          throw new Error('invalid upstream response');
        },
      },
      3
    );
    const f = await runner();
    await f.instance.alarm();
    await f.drain();
    expect(await f.state()).toMatchObject({
      completed: false,
      retryCount: 1,
      stepResults: { nodeId: null },
    });
    expect(mocks.createVM).not.toHaveBeenCalled();
  });

  it('retries after actual request timeouts exhaust the in-request attempts', async () => {
    env.CF_API_TIMEOUT_MS = '5';
    let timeouts = 0;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/token')) {
        timeouts++;
        return new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {
            once: true,
          });
        });
      }
      return cf.fetch(input, init);
    });
    const f = await runner();
    await f.instance.alarm();
    await f.drain();
    expect(timeouts).toBe(3);
    expect(await f.state()).toMatchObject({
      completed: false,
      retryCount: 1,
      stepResults: { nodeId: null },
    });
    expect(sqlite.prepare('SELECT owner_task_id FROM vm_provisioning_leases').all()).toEqual([]);
    expect(mocks.createVM).not.toHaveBeenCalled();
  });
});

describe('NodeLifecycle durable tunnel setup retry', () => {
  it.each(['recovery', 'exhaustion', 'permanent'])(
    'handles the default permission probe before claiming an incarnation: %s',
    async (outcome) => {
      delete env.VM_AGENT_TRANSPORT;
      cf.inject(
        'tunnel.permission_probe',
        { kind: 'status', status: outcome === 'permanent' ? 400 : 503 },
        outcome === 'exhaustion' ? 9 : outcome === 'recovery' ? 3 : 1
      );
      const f = await direct();
      const initial = readNode(f.node.id)!.incarnation;
      expect(initial).toBe((await f.intent())!.initialIncarnationId);
      expect(initial).not.toBe((await f.intent())!.incarnationId);
      await f.tick();
      expect(readNode(f.node.id)).toMatchObject({
        incarnation: initial,
        status: outcome === 'permanent' ? 'error' : 'creating',
        providerInstanceId: null,
      });
      expect(cf.callCount('tunnel.create')).toBe(0);
      expect(mocks.createVM).not.toHaveBeenCalled();
      expect(await f.intent()).toMatchObject({
        attempts: 1,
        status: outcome === 'permanent' ? 'failed' : 'pending',
        lastError: expect.stringContaining(outcome === 'permanent' ? 'HTTP 400' : 'HTTP 503'),
      });
      if (outcome === 'permanent') {
        expect(f.alarm()).toBeNull();
      } else if (outcome === 'recovery') {
        f.restart();
        await f.tick();
        expect(await f.intent()).toMatchObject({ status: 'complete', attempts: 2 });
        expect(mocks.createVM).toHaveBeenCalledTimes(1);
      } else {
        for (let n = 0; n < 3; n++) await f.tick();
        expect(await f.intent()).toMatchObject({
          status: 'unresolved',
          nextAttemptAt: null,
          lastError: expect.stringContaining('HTTP 503'),
        });
        expect(readNode(f.node.id)).toBeUndefined();
        expect(mocks.createVM).not.toHaveBeenCalled();
      }
    }
  );

  it('keeps creating and resumes one incarnation after a transient tunnel error', async () => {
    cf.inject('tunnel.token', { kind: 'status', status: 503 }, 3);
    const f = await direct();
    await f.tick();
    expect(await f.intent()).toMatchObject({
      status: 'pending',
      attempts: 1,
      providerCreateRequested: false,
      lastError: expect.stringContaining('HTTP 503'),
    });
    expect(readNode(f.node.id)).toMatchObject({ status: 'creating', providerInstanceId: null });
    expect(journal(f.node.id)).toMatchObject([{ status: 'active' }]);
    expect(mocks.createVM).not.toHaveBeenCalled();
    expect(f.alarm()! - now).toBe(30000);
    f.restart();
    await f.tick();
    expect(await f.intent()).toMatchObject({ status: 'complete', attempts: 2 });
    expect(mocks.createVM).toHaveBeenCalledTimes(1);
    expect(cf.callCount('tunnel.create')).toBe(1);
  });

  it.each([401, 403, 400])('fails fast preserving permanent HTTP %s', async (status) => {
    cf.inject('tunnel.token', { kind: 'status', status });
    const f = await direct();
    await f.tick();
    expect(await f.intent()).toMatchObject({
      status: 'failed',
      attempts: 1,
      nextAttemptAt: null,
      lastError: expect.stringContaining(`HTTP ${status}`),
    });
    await runNodeTunnelCleanupSweep(env);
    expect(cf.liveTunnels()).toEqual([]);
    expect(cf.records()).toEqual([]);
  });

  it('bounds persistent failures and cleans the unallocated node and tunnel', async () => {
    cf.inject('tunnel.token', { kind: 'status', status: 503 }, 9);
    const f = await direct();
    for (let n = 0; n < 4; n++) await f.tick();
    expect(await f.intent()).toMatchObject({
      nextAttemptAt: null,
      lastError: expect.stringContaining('HTTP 503'),
    });
    expect(readNode(f.node.id)).toBeUndefined();
    await runNodeTunnelCleanupSweep(env);
    expect(cf.liveTunnels()).toEqual([]);
    expect(cf.records()).toEqual([]);
    expect(mocks.createVM).not.toHaveBeenCalled();
    const attempts = (await f.intent())!.attempts;
    await f.tick();
    expect((await f.intent())!.attempts).toBe(attempts);
    expect(f.alarm()).toBeNull();
  });

  it('reaches the default 30-attempt/15-minute bound without blindly retrying create POSTs', async () => {
    env.NODE_PROVISIONING_MAX_ATTEMPTS = '30';
    cf.inject('tunnel.create', { kind: 'status', status: 503 }, 30);
    const f = await direct();
    const started = now;
    for (let n = 0; n < 31; n++) await f.tick();
    expect(await f.intent()).toMatchObject({
      status: 'unresolved',
      attempts: 30,
      nextAttemptAt: null,
      lastError: expect.stringContaining('HTTP 503'),
    });
    expect(now - started).toBe(900000);
    // Each attempt looks up the exact name before POST, then reconciles the rejected POST.
    expect(cf.callCount('tunnel.create')).toBe(30);
    expect(cf.callCount('tunnel.list')).toBeGreaterThanOrEqual(60);
    expect(mocks.createVM).not.toHaveBeenCalled();
    expect(readNode(f.node.id)).toBeUndefined();
  });

  it('fails the direct workspace task with the tunnel cause, ends metering, and removes its unallocated node', async () => {
    cf.inject('tunnel.token', { kind: 'status', status: 503 }, 9);
    const f = await direct(true);
    for (let n = 0; n < 4; n++) await f.tick();
    expect(
      sqlite.prepare('SELECT status,error_message FROM tasks WHERE id=?').get(TASK)
    ).toMatchObject({
      status: 'failed',
      error_message: expect.stringContaining('Cloudflare tunnel.token failed: HTTP 503'),
    });
    expect(
      sqlite.prepare("SELECT status,node_id FROM workspaces WHERE id='direct-workspace'").get()
    ).toEqual({ status: 'error', node_id: null });
    expect(
      sqlite.prepare("SELECT ended_at FROM compute_usage WHERE id='usage'").get()
    ).toMatchObject({ ended_at: expect.any(String) });
    expect(readNode(f.node.id)).toBeUndefined();
    await runNodeTunnelCleanupSweep(env);
    expect(cf.liveTunnels()).toEqual([]);
    expect(cf.records()).toEqual([]);
    expect(mocks.createVM).not.toHaveBeenCalled();
    expect(
      sqlite
        .prepare(
          "SELECT runtime_deletion_confirmed_at, runtime_deletion_proof FROM workspaces WHERE id='direct-workspace'"
        )
        .get()
    ).toEqual({
      runtime_deletion_confirmed_at: expect.any(String),
      runtime_deletion_proof: 'workspace_never_started',
    });
  });

  it.each([
    'stopping',
    'replacement-node',
    'created-at',
    'generation',
    'owner',
    'project',
    'chat-session',
    'assigned-node',
    'dispatched',
    'active-workspace',
  ])(
    'fences the workspace absence receipt when %s arrives before the cleanup batch',
    async (change) => {
      cf.inject('tunnel.token', { kind: 'status', status: 503 }, 9);
      const f = await direct(true);
      for (let n = 0; n < 3; n++) await f.tick();
      const batch = env.DATABASE.batch.bind(env.DATABASE);
      vi.spyOn(env.DATABASE, 'batch').mockImplementation(async (statements) => {
        if (change === 'stopping')
          sqlite
            .prepare(
              "UPDATE workspaces SET status='stopping',error_message='Deletion requested' WHERE id='direct-workspace'"
            )
            .run();
        if (change === 'replacement-node')
          sqlite
            .prepare(
              "UPDATE nodes SET runtime_incarnation_id='replacement',provider_instance_id='paid-vm',status='running' WHERE id=?"
            )
            .run(f.node.id);
        const workspaceChanges: Record<string, string> = {
          'created-at': "created_at='different-creation'",
          generation: "eviction_generation='new-generation'",
          owner: "user_id='other-owner'",
          project: "project_id='other-project'",
          'chat-session': "chat_session_id='other-chat'",
          'assigned-node': "node_id='other-node'",
          dispatched: "dispatched_at='2026-01-01T00:00:00Z'",
          'active-workspace': "status='running'",
        };
        if (workspaceChanges[change])
          sqlite
            .prepare(
              `UPDATE workspaces SET ${workspaceChanges[change]} WHERE id='direct-workspace'`
            )
            .run();
        return batch(statements);
      });
      await f.tick();
      const proof = sqlite
        .prepare(
          "SELECT runtime_deletion_confirmed_at, runtime_deletion_proof FROM workspaces WHERE id='direct-workspace'"
        )
        .get();
      expect(proof).toEqual(
        change === 'stopping'
          ? {
              runtime_deletion_confirmed_at: expect.any(String),
              runtime_deletion_proof: 'workspace_never_started',
            }
          : { runtime_deletion_confirmed_at: null, runtime_deletion_proof: null }
      );
      if (change === 'replacement-node')
        expect(readNode(f.node.id)).toMatchObject({
          providerInstanceId: 'paid-vm',
          incarnation: 'replacement',
          status: 'running',
        });
      expect(mocks.createVM).not.toHaveBeenCalled();
      expect(mocks.deleteVM).not.toHaveBeenCalled();
    }
  );

  it('rolls back the workspace absence receipt when placeholder deletion fails, then replays', async () => {
    cf.inject('tunnel.token', { kind: 'status', status: 503 }, 9);
    const f = await direct(true);
    for (let n = 0; n < 3; n++) await f.tick();
    sqlite.exec(
      "CREATE TRIGGER reject_cleanup BEFORE DELETE ON nodes BEGIN SELECT RAISE(ABORT,'test deletion failure'); END"
    );
    await f.tick();
    expect((await f.intent())!.status).toBe('reporting');
    expect(readNode(f.node.id)).toBeDefined();
    expect(
      sqlite
        .prepare("SELECT runtime_deletion_confirmed_at FROM workspaces WHERE id='direct-workspace'")
        .get()
    ).toEqual({ runtime_deletion_confirmed_at: null });
    sqlite.exec('DROP TRIGGER reject_cleanup');
    await f.tick();
    expect(readNode(f.node.id)).toBeUndefined();
    expect(
      sqlite
        .prepare("SELECT runtime_deletion_proof FROM workspaces WHERE id='direct-workspace'")
        .get()
    ).toEqual({ runtime_deletion_proof: 'workspace_never_started' });
  });

  it.each([
    'earlier-create',
    'unknown-create',
    'provider-vm',
    'replacement',
    'active-workspace',
    'placement-claim',
    'other-user',
    'own-machine',
    'deployment-role',
    'deployment-reference',
    'other-runtime',
    'stopped',
    'missing-tunnel-proof',
    'stopping-workspace',
  ])('exhaustion never discards a node with %s', async (refusal) => {
    cf.inject('tunnel.token', { kind: 'status', status: 503 }, 9);
    const f = await direct();
    for (let n = 0; n < 3; n++) await f.tick();
    const intent = (await f.intent())!;
    if (refusal === 'missing-tunnel-proof')
      await f.storage.put(DIRECT_PROVISIONING_KEY, { ...intent, tunnelFailureBeforeVm: undefined });
    if (refusal === 'earlier-create' || refusal === 'unknown-create') {
      await f.storage.put(DIRECT_PROVISIONING_KEY, {
        ...intent,
        providerCreateRequested: refusal === 'earlier-create' ? true : undefined,
      });
    }
    if (refusal === 'provider-vm')
      sqlite.prepare("UPDATE nodes SET provider_instance_id='paid-vm' WHERE id=?").run(f.node.id);
    if (refusal === 'replacement')
      sqlite
        .prepare("UPDATE nodes SET runtime_incarnation_id='replacement' WHERE id=?")
        .run(f.node.id);
    if (refusal === 'active-workspace')
      sqlite
        .prepare(
          "INSERT INTO workspaces (id,node_id,user_id,status) VALUES ('sibling',?,?,'creating')"
        )
        .run(f.node.id, USER);
    if (refusal === 'placement-claim')
      sqlite
        .prepare(
          "UPDATE tasks SET claimed_warm_node_id=?,claimed_warm_node_at=?,status='queued' WHERE id=?"
        )
        .run(f.node.id, new Date(now).toISOString(), TASK);
    if (refusal === 'other-user')
      sqlite.prepare("UPDATE nodes SET user_id='other-user' WHERE id=?").run(f.node.id);
    if (refusal === 'own-machine')
      sqlite.prepare("UPDATE nodes SET node_class='user-owned' WHERE id=?").run(f.node.id);
    if (refusal === 'deployment-role')
      sqlite.prepare("UPDATE nodes SET node_role='deployment' WHERE id=?").run(f.node.id);
    if (refusal === 'deployment-reference')
      sqlite
        .prepare(
          "INSERT INTO deployment_environments (id,node_id,project_id) VALUES ('linked-env',?,?)"
        )
        .run(f.node.id, PROJECT);
    if (refusal === 'other-runtime')
      sqlite.prepare("UPDATE nodes SET runtime='cf-container' WHERE id=?").run(f.node.id);
    if (refusal === 'stopped')
      sqlite.prepare("UPDATE nodes SET status='stopped' WHERE id=?").run(f.node.id);
    if (refusal === 'stopping-workspace')
      sqlite
        .prepare(
          "INSERT INTO workspaces (id,node_id,user_id,status) VALUES ('stopping-sibling',?,?,'stopping')"
        )
        .run(f.node.id, USER);
    const before = sqlite.prepare('SELECT * FROM nodes WHERE id=?').get(f.node.id);
    await f.tick();
    expect(readNode(f.node.id)).toBeDefined();
    const after = sqlite.prepare('SELECT * FROM nodes WHERE id=?').get(f.node.id) as Record<
      string,
      unknown
    >;
    expect(after.runtime_incarnation_id).toBe(
      (before as Record<string, unknown>).runtime_incarnation_id
    );
    expect(after.provider_instance_id).toBe(
      (before as Record<string, unknown>).provider_instance_id
    );
    expect(after.status).toBe((before as Record<string, unknown>).status);
    expect(mocks.deleteVM).not.toHaveBeenCalled();
  });

  it('exhaustion deletes only its own placeholder and preserves another node', async () => {
    cf.inject('tunnel.token', { kind: 'status', status: 503 }, 9);
    const f = await direct();
    for (let n = 0; n < 3; n++) await f.tick();
    const intent = (await f.intent())!;
    const other = await freshNode();
    // Every other delete predicate matches: the node id alone isolates this row.
    sqlite
      .prepare('UPDATE nodes SET runtime_incarnation_id=? WHERE id=?')
      .run(intent.incarnationId, other.id);
    await f.tick();
    expect(readNode(other.id)).toBeDefined();
    expect(readNode(f.node.id)).toBeUndefined();
    expect(mocks.deleteVM).not.toHaveBeenCalled();
  });

  it('refuses a replacement that lands while exhaustion is suspended before its final SQL delete', async () => {
    cf.inject('tunnel.token', { kind: 'status', status: 503 }, 9);
    const f = await direct();
    for (let n = 0; n < 3; n++) await f.tick();
    let entered!: () => void;
    let release!: () => void;
    const atDelete = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prepare = env.DATABASE.prepare.bind(env.DATABASE);
    vi.spyOn(env.DATABASE, 'prepare').mockImplementation((query) => {
      const statement = prepare(query);
      if (query.startsWith('DELETE FROM nodes')) {
        const bind = statement.bind.bind(statement);
        statement.bind = (...values: unknown[]) => {
          const bound = bind(...values);
          const run = bound.run.bind(bound);
          bound.run = async () => {
            entered();
            await barrier;
            return run();
          };
          return bound;
        };
      }
      return statement;
    });
    const reporting = f.tick();
    await atDelete;
    sqlite
      .prepare(
        "UPDATE nodes SET runtime_incarnation_id='replacement',provider_instance_id='replacement-vm',status='running' WHERE id=?"
      )
      .run(f.node.id);
    release();
    await reporting;
    expect(readNode(f.node.id)).toMatchObject({
      status: 'running',
      providerInstanceId: 'replacement-vm',
      incarnation: 'replacement',
    });
    expect(mocks.deleteVM).not.toHaveBeenCalled();
  });

  it('adopts a tunnel whose create committed but whose response was lost, without a second POST', async () => {
    cf.inject('tunnel.list', { kind: 'pass' });
    cf.inject('tunnel.list', { kind: 'status', status: 503 }, 3);
    cf.inject('tunnel.create', { kind: 'lost-after-commit' });
    const f = await direct();
    await f.tick();
    expect(await f.intent()).toMatchObject({ status: 'pending', attempts: 1 });
    // Both the create response and its immediate recovery lookup failed. The next durable
    // attempt must find the committed tunnel by exact name before considering another POST.
    f.restart();
    await f.tick();
    expect(await f.intent()).toMatchObject({ status: 'complete' });
    expect(cf.callCount('tunnel.create')).toBe(1);
    expect(cf.liveTunnels()).toHaveLength(1);
    expect(mocks.createVM).toHaveBeenCalledTimes(1);
  });
});
