import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  completeSessionSnapshotRecovery,
  recordSessionSnapshotRecoveryWorkspace,
} from '../../../src/services/session-snapshot-wake-outcome';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import * as schema from '../../../src/db/schema';
import { persistWarmNodeClaim } from '../../../src/durable-objects/node-lifecycle-warm-claims';
import { findRecoveryAuthorityFailure } from '../../../src/durable-objects/task-runner/recovery-authority';
import type { StartTaskInput } from '../../../src/durable-objects/task-runner/types';
import { VmAgentContainer } from '../../../src/durable-objects/vm-agent-container';
import type { Env } from '../../../src/env';
import {
  findSessionRecoverySourceTaskGuardFailureForEnv,
  findSessionRecoveryTaskAndEventAuthorityFailure,
  isSessionRecoverySourceTaskGuardValid,
  isSessionRecoveryTaskAuthorized,
  type SessionRecoverySourceTaskGuard,
} from '../../../src/services/session-recovery-authority';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const databases: Database.Database[] = [];
// Start-time inputs carry no runner state, so the guard never reads DO storage.
const startTimeCtx = {} as DurableObjectState;
afterEach(() => {
  vi.restoreAllMocks();
  for (const sqlite of databases.splice(0)) sqlite.close();
});

const guard: SessionRecoverySourceTaskGuard = {
  taskId: 'root',
  projectId: 'project',
  chatSessionId: 'chat',
  projectEventWake: { batchId: 'batch', subscriptionId: 'subscription' },
};

function authorityRevocations(warn: ReturnType<typeof vi.spyOn>): Record<string, unknown>[] {
  return warn.mock.calls
    .map(([line]: unknown[]) => {
      try {
        return JSON.parse(String(line)) as Record<string, unknown>;
      } catch {
        return {};
      }
    })
    .filter(
      (entry: Record<string, unknown>) => entry.event === 'session_recovery.authority_revoked'
    );
}
const recoveryInput = {
  recoveryTaskId: 'T2',
  sourceTaskId: 'root',
  projectId: 'project',
  chatSessionId: 'chat',
  projectEventWake: guard.projectEventWake,
};

function fixture() {
  const sqlite = new Database(':memory:');
  databases.push(sqlite);
  createSchemaTables(sqlite, [
    schema.nodes,
    schema.tasks,
    schema.sessionSnapshots,
    schema.users,
    schema.projectMembers,
  ]);
  sqlite.exec(`
    INSERT INTO nodes (id, status) VALUES ('warm-node', 'running');
    INSERT INTO users (id, status) VALUES ('user', 'active');
    INSERT INTO project_members (project_id, user_id, role, status)
      VALUES ('project', 'user', 'maintainer', 'active');
    INSERT INTO tasks (id, project_id, user_id, status, superseded_by_task_id)
      VALUES ('root', 'project', 'user', 'cancelled', 'T2');
    INSERT INTO tasks (id, project_id, user_id, status, recovery_source_task_id,
                       triggered_by, superseded_by_task_id)
      VALUES ('T1', 'project', 'user', 'cancelled', 'root', 'session-recovery', 'T2');
    INSERT INTO tasks (id, project_id, user_id, status, recovery_source_task_id,
                       triggered_by, chat_session_id)
      VALUES ('T2', 'project', 'user', 'queued', 'root', 'session-recovery', 'chat');
    INSERT INTO session_snapshots (id, project_id, user_id, chat_session_id, recovery_task_id, recovery_status)
      VALUES ('snapshot', 'project', 'user', 'chat', 'T2', 'waking');
  `);
  const database = createSqliteD1(sqlite);
  const validateEvent = vi.fn(async (_input: unknown) => true);
  const projectStub = {
    ensureProjectId: vi.fn(async () => undefined),
    validateProjectEventWakeRecoveryAuthority: validateEvent,
  };
  const env = {
    DATABASE: database,
    PROJECT_DATA: { idFromName: (id: string) => id, get: () => projectStub },
  } as unknown as Env;
  return { sqlite, database, validateEvent, env };
}

describe('recovery event authority at final asynchronous boundaries', () => {
  it('authorizes the exact queued T2 snapshot claim after T0 and T1 were superseded', async () => {
    const f = fixture();
    await expect(isSessionRecoveryTaskAuthorized(f.database, recoveryInput)).resolves.toBe(true);
    await expect(
      findSessionRecoveryTaskAndEventAuthorityFailure(f.database, recoveryInput, f.validateEvent)
    ).resolves.toBeNull();
    await expect(findSessionRecoverySourceTaskGuardFailureForEnv(f.env, guard)).resolves.toBeNull();
  });

  it.each([
    ['cancelled replacement', "UPDATE tasks SET status = 'cancelled' WHERE id = 'T2'"],
    ['reassigned snapshot', "UPDATE session_snapshots SET recovery_task_id = 'other'"],
    ['revoked root marker', "UPDATE tasks SET superseded_by_task_id = NULL WHERE id = 'root'"],
  ])('rejects %s committed while the event RPC awaited', async (_label, mutation) => {
    const f = fixture();
    const validate = vi.fn(async () => {
      f.sqlite.exec(mutation);
      return true;
    });
    await expect(
      findSessionRecoveryTaskAndEventAuthorityFailure(f.database, recoveryInput, validate)
    ).resolves.toBe('recovery_task_authority');
    expect(validate).toHaveBeenCalledOnce();
  });

  it.each([
    ['viewer', "UPDATE project_members SET role = 'viewer'"],
    ['revoked membership', "UPDATE project_members SET status = 'suspended'"],
    ['disabled user', "UPDATE users SET status = 'suspended'"],
  ])('stops scheduled VM recovery when its creator becomes %s', async (_label, mutation) => {
    const f = fixture();
    f.sqlite
      .exec(`INSERT INTO users (id, email, status) VALUES ('creator', 'creator@example.test', 'active');
      INSERT INTO project_members (project_id, user_id, role, status)
      VALUES ('project', 'creator', 'maintainer', 'active');`);
    const input = {
      taskId: 'T2',
      projectId: 'project',
      userId: 'user',
      config: {
        recoverySourceTaskId: 'root',
        resumeSnapshotChatSessionId: 'chat',
        recoveryRequiredProjectMemberId: 'creator',
      },
    } as StartTaskInput;
    await expect(findRecoveryAuthorityFailure(f.env, startTimeCtx, input)).resolves.toBeNull();
    f.sqlite.exec(mutation);
    await expect(findRecoveryAuthorityFailure(f.env, startTimeCtx, input)).resolves.toBe(
      'recovery_task_authority'
    );
    // A human recovery has no scheduled-creator authority requirement.
    input.config.recoveryRequiredProjectMemberId = null;
    await expect(findRecoveryAuthorityFailure(f.env, startTimeCtx, input)).resolves.toBeNull();
  });

  it.each([
    ['removed member', "UPDATE project_members SET status = 'removed' WHERE user_id = 'user'"],
    ['viewer', "UPDATE project_members SET role = 'viewer' WHERE user_id = 'user'"],
    ['disabled user', "UPDATE users SET status = 'suspended' WHERE id = 'user'"],
  ])(
    'rejects event source authority for %s before batching and after admission',
    async (_label, mutation) => {
      const f = fixture();
      const preBatch = {
        taskId: 'root',
        projectId: 'project',
        chatSessionId: 'chat',
        requireSourceProjectMember: true,
      };
      await expect(isSessionRecoverySourceTaskGuardValid(f.database, preBatch)).resolves.toBe(true);
      f.sqlite.exec(mutation);
      await expect(isSessionRecoverySourceTaskGuardValid(f.database, preBatch)).resolves.toBe(
        false
      );
      await expect(findSessionRecoverySourceTaskGuardFailureForEnv(f.env, guard)).resolves.toBe(
        'source_task_guard'
      );
      await expect(
        findSessionRecoveryTaskAndEventAuthorityFailure(f.database, recoveryInput, f.validateEvent)
      ).resolves.toBe('recovery_task_authority');
      expect(f.validateEvent).not.toHaveBeenCalled();
      // Human follow-ups retain their existing task authority semantics.
      await expect(
        isSessionRecoverySourceTaskGuardValid(f.database, {
          ...preBatch,
          requireSourceProjectMember: false,
        })
      ).resolves.toBe(true);
      await expect(
        isSessionRecoveryTaskAuthorized(f.database, { ...recoveryInput, projectEventWake: null })
      ).resolves.toBe(true);
    }
  );

  it('rechecks source membership after the event RPC for both persisted runner and container guards', async () => {
    for (const kind of ['runner', 'container']) {
      const f = fixture();
      f.validateEvent.mockImplementation(async () => {
        f.sqlite.exec("DELETE FROM project_members WHERE user_id = 'user'");
        return true;
      });
      const result =
        kind === 'runner'
          ? findSessionRecoveryTaskAndEventAuthorityFailure(
              f.database,
              recoveryInput,
              f.validateEvent
            )
          : findSessionRecoverySourceTaskGuardFailureForEnv(f.env, guard);
      await expect(result).resolves.toBe(
        kind === 'runner' ? 'recovery_task_authority' : 'source_task_guard'
      );
      expect(f.validateEvent).toHaveBeenCalledOnce();
    }
  });

  it('keeps the Instant container guard strict about a consumed batch (rule 61 control)', async () => {
    const f = fixture();
    await expect(findSessionRecoverySourceTaskGuardFailureForEnv(f.env, guard)).resolves.toBeNull();
    // Exact arguments: unlike the TaskRunner's re-check, the container guard must not pass
    // acceptConsumedByTarget (its delivery row is `delivering`, so no pull can consume first).
    expect(f.validateEvent).toHaveBeenCalledWith({
      projectId: 'project',
      sourceTaskId: 'root',
      chatSessionId: 'chat',
      batchId: 'batch',
      subscriptionId: 'subscription',
    });
  });

  it('requires an event validator and rejects its negative result', async () => {
    const f = fixture();
    await expect(
      findSessionRecoveryTaskAndEventAuthorityFailure(f.database, recoveryInput)
    ).resolves.toBe('project_event_wake_authority');
    await expect(
      findSessionRecoveryTaskAndEventAuthorityFailure(f.database, recoveryInput, async () => false)
    ).resolves.toBe('project_event_wake_authority');
  });

  it('runs the production TaskRunner guard against cancellation during its final event RPC', async () => {
    const f = fixture();
    f.validateEvent.mockImplementation(async () => {
      f.sqlite.exec("UPDATE tasks SET status = 'cancelled' WHERE id = 'T2'");
      return true;
    });
    await expect(
      findRecoveryAuthorityFailure(f.env, startTimeCtx, {
        taskId: 'T2',
        projectId: 'project',
        userId: 'user',
        config: {
          recoverySourceTaskId: 'root',
          resumeSnapshotChatSessionId: 'chat',
          projectEventWakeGuard: guard.projectEventWake,
        },
      } as StartTaskInput)
    ).resolves.toBe('recovery_task_authority');
    expect(f.validateEvent).toHaveBeenCalledWith({
      projectId: 'project',
      sourceTaskId: 'root',
      chatSessionId: 'chat',
      batchId: 'batch',
      subscriptionId: 'subscription',
      // A live VM wake treats its own chat consuming the batch as success.
      acceptConsumedByTarget: true,
    });
  });

  it.each(['event cancellation', 'D1 cancellation'] as const)(
    'withholds actual container transport after final %s',
    async (revocation) => {
      const f = fixture();
      let reachedRuntimeState = false;
      f.validateEvent.mockImplementation(async () => {
        if (!reachedRuntimeState) return true;
        if (revocation === 'event cancellation') return false;
        f.sqlite.exec("UPDATE tasks SET status = 'cancelled' WHERE id = 'T2'");
        return true;
      });
      const values = new Map<string, unknown>([['lifecycleStatus', 'running']]);
      const containerFetch = vi.fn(() => new Response('delivered'));
      const container = Object.assign(Object.create(VmAgentContainer.prototype), {
        env: f.env,
        defaultPort: 8080,
        lifecycleChain: Promise.resolve(),
        ctx: {
          storage: {
            get: async (key: string) => values.get(key),
            put: async (key: string, value: unknown) => {
              values.set(key, value);
            },
            delete: async (key: string) => values.delete(key),
          },
        },
        getState: async () => {
          reachedRuntimeState = true;
          return { status: 'running' };
        },
        containerFetch,
      }) as VmAgentContainer;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const response = await container.proxyHttpGuarded(
        new Request('http://container/prompt', { method: 'POST' }),
        undefined,
        guard
      );
      expect(response.status).toBe(409);
      expect(f.validateEvent).toHaveBeenCalledTimes(2);
      expect(containerFetch).not.toHaveBeenCalled();
      // The entry check passed, so the refusal is the final check before transport.
      expect(authorityRevocations(warn)).toEqual([
        expect.objectContaining({
          check:
            revocation === 'event cancellation'
              ? 'project_event_wake_authority'
              : 'source_task_guard',
          site: 'vm_agent_container.source_task_guard',
          taskId: 'root',
          chatSessionId: 'chat',
        }),
      ]);
    }
  );

  it('rejects an already-cancelled event before reading container preparation state', async () => {
    const f = fixture();
    f.validateEvent.mockResolvedValue(false);
    const get = vi.fn(async (_key: string) => undefined);
    const container = Object.assign(Object.create(VmAgentContainer.prototype), {
      env: f.env,
      lifecycleChain: Promise.resolve(),
      ctx: { storage: { get } },
    }) as VmAgentContainer;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const response = await container.proxyHttpGuarded(
      new Request('http://container/prompt', { method: 'POST' }),
      undefined,
      guard
    );
    // The entry check names its refusal like every other authority check.
    expect(authorityRevocations(warn)).toEqual([
      expect.objectContaining({
        check: 'project_event_wake_authority',
        site: 'vm_agent_container.proxy_http_guarded',
        taskId: 'root',
        projectEventBatchId: 'batch',
        projectEventSubscriptionId: 'subscription',
      }),
    ]);
    expect(response.status).toBe(409);
    expect(get).not.toHaveBeenCalledWith('lifecycleStatus');
  });

  it('keeps a newer event wake owner when a stale event guard is revoked', async () => {
    const f = fixture();
    f.validateEvent.mockResolvedValue(false);
    const newer = {
      ...guard,
      projectEventWake: { batchId: 'newer', subscriptionId: 'subscription' },
    };
    const values = new Map<string, unknown>([['sourceTaskWakeGuard', newer]]);
    const stop = vi.fn();
    const container = Object.assign(Object.create(VmAgentContainer.prototype), {
      env: f.env,
      lifecycleChain: Promise.resolve(),
      stop,
      ctx: { storage: { get: async (key: string) => values.get(key) } },
    }) as VmAgentContainer;
    await container.proxyHttpGuarded(
      new Request('http://container/prompt', { method: 'POST' }),
      undefined,
      guard
    );
    expect(stop).not.toHaveBeenCalled();
    expect(values.get('sourceTaskWakeGuard')).toEqual(newer);
  });
});

describe('atomic warm-node claim for the current recovery generation', () => {
  it('fences the distinct scheduled creator atomically without adding a source-owner rule to human recovery', async () => {
    const f = fixture();
    f.sqlite.exec(`INSERT INTO users (id, status) VALUES ('creator', 'active');
      INSERT INTO project_members (project_id, user_id, role, status)
      VALUES ('project', 'creator', 'maintainer', 'active');`);
    const lifecycle = {
      persistWarmClaim: (nodeId: string, taskId: string, source: SessionRecoverySourceTaskGuard) =>
        persistWarmNodeClaim(f.env, nodeId, taskId, source),
    };
    const scheduledGuard = { ...guard, projectEventWake: null, requiredProjectMemberId: 'creator' };
    f.sqlite.exec("UPDATE project_members SET status = 'removed' WHERE user_id = 'creator'");
    await expect(lifecycle.persistWarmClaim('warm-node', 'T2', scheduledGuard)).resolves.toBe(
      'source_task_revoked'
    );
    expect(
      f.sqlite.prepare("SELECT claimed_warm_node_id FROM tasks WHERE id = 'T2'").get()
    ).toEqual({ claimed_warm_node_id: null });
    await expect(
      lifecycle.persistWarmClaim('warm-node', 'T2', {
        ...scheduledGuard,
        requiredProjectMemberId: null,
      })
    ).resolves.toBe('claimed');
  });

  it.each([
    ['exact queued successor', undefined, 'claimed'],
    [
      'removed event owner',
      "DELETE FROM project_members WHERE user_id = 'user'",
      'source_task_revoked',
    ],
    [
      'viewer event owner',
      "UPDATE project_members SET role = 'viewer' WHERE user_id = 'user'",
      'source_task_revoked',
    ],
    [
      'disabled event owner',
      "UPDATE users SET status = 'suspended' WHERE id = 'user'",
      'source_task_revoked',
    ],
    [
      'cancelled without supersession',
      "UPDATE tasks SET superseded_by_task_id = NULL WHERE id = 'root'",
      'source_task_revoked',
    ],
    [
      'different successor',
      "UPDATE tasks SET superseded_by_task_id = 'T1' WHERE id = 'root'",
      'source_task_revoked',
    ],
    [
      'stale snapshot claim',
      "UPDATE session_snapshots SET recovery_task_id = 'T1'",
      'source_task_revoked',
    ],
    [
      'cancelled replacement',
      "UPDATE tasks SET status = 'cancelled' WHERE id = 'T2'",
      'source_task_revoked',
    ],
  ])('%s', async (_label, mutation, expected) => {
    const f = fixture();
    if (mutation) f.sqlite.exec(mutation);
    const lifecycle = {
      persistWarmClaim: (nodeId: string, taskId: string, source: SessionRecoverySourceTaskGuard) =>
        persistWarmNodeClaim(f.env, nodeId, taskId, source),
    };
    await expect(lifecycle.persistWarmClaim('warm-node', 'T2', guard)).resolves.toBe(expected);
    expect(
      f.sqlite.prepare("SELECT claimed_warm_node_id FROM tasks WHERE id = 'T2'").get()
    ).toEqual({ claimed_warm_node_id: expected === 'claimed' ? 'warm-node' : null });
  });
});

describe('stable-task wake authority', () => {
  function stableFixture() {
    const f = fixture();
    f.sqlite.exec(`
      UPDATE tasks SET recovery_source_task_id = NULL, triggered_by = 'mcp' WHERE id = 'T2';
      UPDATE session_snapshots SET recovery_attempt_id = 'wake-1';
    `);
    const input = { ...recoveryInput, sourceTaskId: 'T2', recoveryAttemptId: 'wake-1' };
    return { ...f, input };
  }

  it('allows the stable owner without replacement-task lineage metadata', async () => {
    const f = stableFixture();
    await expect(
      findSessionRecoveryTaskAndEventAuthorityFailure(f.database, f.input, f.validateEvent)
    ).resolves.toBeNull();
  });

  it.each([
    ['task cancellation', "UPDATE tasks SET status = 'cancelled' WHERE id = 'T2'"],
    ['membership revocation', "UPDATE project_members SET status = 'suspended'"],
    ['new wake on the same task', "UPDATE session_snapshots SET recovery_attempt_id = 'wake-2'"],
  ])('rejects %s while the event RPC awaited', async (_label, mutation) => {
    const f = stableFixture();
    await expect(
      findSessionRecoveryTaskAndEventAuthorityFailure(f.database, f.input, async () => {
        f.sqlite.exec(mutation);
        return true;
      })
    ).resolves.toBe('recovery_task_authority');
  });

  it('rejects a revoked event subscription for a stable owner', async () => {
    const f = stableFixture();
    await expect(
      findSessionRecoveryTaskAndEventAuthorityFailure(f.database, f.input, async () => false)
    ).resolves.toBe('project_event_wake_authority');
  });

  it('continues to enforce scheduled-wake membership without an event subscription', async () => {
    const f = stableFixture();
    const input = { ...f.input, projectEventWake: null, requiredProjectMemberId: 'user' };
    await expect(isSessionRecoveryTaskAuthorized(f.database, input)).resolves.toBe(true);
    f.sqlite.exec("UPDATE project_members SET role = 'viewer'");
    await expect(isSessionRecoveryTaskAuthorized(f.database, input)).resolves.toBe(false);
  });

  it('commits the stable guarded wake and fences delayed workspace/restore writes', async () => {
    const f = stableFixture();
    const db = drizzle(f.database, { schema });
    // Session linking writes the task binding before recording the snapshot workspace.
    f.sqlite.exec("UPDATE tasks SET workspace_id = 'workspace-new' WHERE id = 'T2'");
    await expect(
      recordSessionSnapshotRecoveryWorkspace(db, 'chat', 'T2', 'workspace-new', 'wake-1')
    ).resolves.toBe(true);
    f.sqlite.exec("UPDATE session_snapshots SET recovery_attempt_id = 'wake-2'");
    await expect(
      recordSessionSnapshotRecoveryWorkspace(db, 'chat', 'T2', 'workspace-stale', 'wake-1')
    ).resolves.toBe(false);
    await expect(
      completeSessionSnapshotRecovery(db, 'chat', 'T2', 'workspace-stale', 'T2', 'wake-1')
    ).resolves.toBe(false);
    expect(
      f.sqlite.prepare('SELECT recovery_workspace_id, recovery_status FROM session_snapshots').get()
    ).toEqual({ recovery_workspace_id: 'workspace-new', recovery_status: 'waking' });
    await expect(
      completeSessionSnapshotRecovery(db, 'chat', 'T2', 'workspace-current', 'T2', 'wake-2')
    ).resolves.toBe(true);
    expect(
      f.sqlite.prepare('SELECT recovery_workspace_id, recovery_status FROM session_snapshots').get()
    ).toEqual({ recovery_workspace_id: 'workspace-current', recovery_status: 'restored' });
  });
});
