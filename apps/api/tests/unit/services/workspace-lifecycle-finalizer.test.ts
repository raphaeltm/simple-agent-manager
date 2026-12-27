import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { destroyNodeForCleanup } from '../../../src/scheduled/node-cleanup/shared';
import { runTerminalNodeLifecycleRepair } from '../../../src/scheduled/terminal-node-lifecycle-repair';
import {
  closeChatOfDeletedSleepWorkspace,
  REMOVED_MACHINE_NOTICE,
} from '../../../src/services/session-sleep-deleted-workspace';
import { cleanupTerminalTaskResources } from '../../../src/services/task-terminal-cleanup';
import { cleanupWorkspaceForDeletion } from '../../../src/services/workspace-cleanup';
import { finalizeWorkspaceLifecycleClosure } from '../../../src/services/workspace-lifecycle-finalizer';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const mocks = vi.hoisted(() => ({
  cleanupWorkspaceActivity: vi.fn(async () => {}),
  deleteNodeResourcesStrict: vi.fn(async () => ({ providerVm: 'deleted' })),
  deleteWorkspaceOnNode: vi.fn(async () => {}),
  failSession: vi.fn(async () => {}),
  getSession: vi.fn(async () => ({ status: 'active' })),
  persistMessage: vi.fn(async () => 'message'),
  log: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
  markIdle: vi.fn(async () => {}),
  persistError: vi.fn(async () => {}),
  claimWorkspaceDeletionAttempt: vi.fn(async () => 'claimed' as const),
  confirmWorkspaceDeletion: vi.fn(async () => {}),
  scheduleWorkspaceDeletion: vi.fn(async () => {}),
  stopSession: vi.fn(async () => {}),
  stopWorkspaceOnNode: vi.fn(async () => {}),
}));

vi.mock('../../../src/services/project-data', () => ({
  cleanupWorkspaceActivity: (...args: unknown[]) => mocks.cleanupWorkspaceActivity(...args),
  failSession: (...args: unknown[]) => mocks.failSession(...args),
  getSession: (...args: unknown[]) => mocks.getSession(...args),
  persistMessage: (...args: unknown[]) => mocks.persistMessage(...args),
  stopSession: (...args: unknown[]) => mocks.stopSession(...args),
}));

vi.mock('../../../src/services/node-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/node-agent')>()),
  deleteWorkspaceOnNode: (...args: unknown[]) => mocks.deleteWorkspaceOnNode(...args),
  getNodeAgentBackgroundRequestTimeoutMs: vi.fn(() => 5_000),
  stopWorkspaceOnNode: (...args: unknown[]) => mocks.stopWorkspaceOnNode(...args),
}));

vi.mock('../../../src/services/node-lifecycle', () => ({
  markIdle: (...args: unknown[]) => mocks.markIdle(...args),
}));

vi.mock('../../../src/services/nodes', () => ({
  deleteNodeResourcesStrict: (...args: unknown[]) => mocks.deleteNodeResourcesStrict(...args),
  stopNodeResources: vi.fn(async () => {}),
}));

vi.mock('../../../src/services/observability', () => ({
  persistError: (...args: unknown[]) => mocks.persistError(...args),
}));

vi.mock('../../../src/lib/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/logger')>()),
  createModuleLogger: () => mocks.log,
  log: mocks.log,
}));

const NOW = new Date('2026-08-26T21:10:00.000Z');
const NOW_ISO = NOW.toISOString();
const RUNTIME_TERMINATION_CONFIRMED_AT = '2026-09-04T00:00:00.000Z';
const PROJECT_ID = 'project-finalizer';
const USER_ID = 'user-finalizer';
const WORKSPACE_ID = 'workspace-finalizer';
const NODE_ID = 'node-finalizer';
const CHAT_SESSION_ID = 'chat-finalizer';
const AGENT_SESSION_ID = 'agent-finalizer';
const TASK_ID = 'task-finalizer';

let sqlite: Database.Database;
let env: Env;

function iso(offsetMs: number): string {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}

function seedNode(
  id = NODE_ID,
  overrides: { status?: string; createdAt?: string; updatedAt?: string } = {}
): void {
  sqlite
    .prepare(
      `INSERT INTO nodes
        (id, user_id, name, status, health_status, vm_size, vm_location, cloud_provider,
         runtime, node_role, node_class, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'healthy', 'medium', 'nbg1', 'hetzner', 'vm', 'workspace',
               'managed', ?, ?)`
    )
    .run(
      id,
      USER_ID,
      `node-${id}`,
      overrides.status ?? 'running',
      overrides.createdAt ?? iso(-5 * 60 * 60 * 1000),
      overrides.updatedAt ?? iso(-5 * 60 * 1000)
    );
  sqlite.prepare("UPDATE nodes SET runtime_incarnation_id = 'incarnation-1' WHERE id = ?").run(id);
}

function seedWorkspace(
  overrides: {
    id?: string;
    nodeId?: string | null;
    status?: string;
    chatSessionId?: string | null;
    projectId?: string | null;
    updatedAt?: string;
  } = {}
): void {
  sqlite
    .prepare(
      `INSERT INTO workspaces
        (id, node_id, user_id, project_id, name, repository, branch, status, vm_size,
         vm_location, chat_session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'org/repo', 'main', ?, 'medium', 'nbg1', ?, ?, ?)`
    )
    .run(
      overrides.id ?? WORKSPACE_ID,
      overrides.nodeId === undefined ? NODE_ID : overrides.nodeId,
      USER_ID,
      overrides.projectId === undefined ? PROJECT_ID : overrides.projectId,
      `ws-${overrides.id ?? WORKSPACE_ID}`,
      overrides.status ?? 'sleeping',
      overrides.chatSessionId === undefined ? CHAT_SESSION_ID : overrides.chatSessionId,
      iso(-60 * 60 * 1000),
      overrides.updatedAt ?? iso(-5 * 60 * 1000)
    );
  sqlite
    .prepare("UPDATE workspaces SET eviction_generation = 'generation-1' WHERE id = ?")
    .run(overrides.id ?? WORKSPACE_ID);
}

function seedAgentSession(
  overrides: { id?: string; workspaceId?: string; status?: string } = {}
): void {
  sqlite
    .prepare(
      `INSERT INTO agent_sessions
        (id, workspace_id, user_id, status, agent_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'codex', ?, ?)`
    )
    .run(
      overrides.id ?? AGENT_SESSION_ID,
      overrides.workspaceId ?? WORKSPACE_ID,
      USER_ID,
      overrides.status ?? 'running',
      iso(-60 * 60 * 1000),
      iso(-5 * 60 * 1000)
    );
}

function seedTask(
  overrides: {
    status?: string;
    workspaceId?: string | null;
    autoProvisionedNodeId?: string | null;
  } = {}
): void {
  sqlite
    .prepare(
      `INSERT INTO tasks
        (id, project_id, user_id, workspace_id, title, status, priority, task_mode,
         created_by, auto_provisioned_node_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'task', ?, 0, 'conversation', ?, ?, ?, ?)`
    )
    .run(
      TASK_ID,
      PROJECT_ID,
      USER_ID,
      overrides.workspaceId === undefined ? WORKSPACE_ID : overrides.workspaceId,
      overrides.status ?? 'completed',
      USER_ID,
      overrides.autoProvisionedNodeId ?? null,
      iso(-60 * 60 * 1000),
      iso(-5 * 60 * 1000)
    );
}

function seedRestorableSnapshot(
  overrides: {
    id?: string;
    chatSessionId?: string;
    projectId?: string;
    workspaceId?: string;
    expiresAt?: string;
    status?: string;
    degradation?: string;
    sleepStatus?: string | null;
    sleepingAt?: string | null;
    recoveryAttempts?: number;
    recoveryFailedAt?: string | null;
    sleepClaimedAt?: string | null;
    sleepStoppingSince?: string | null;
    updatedAt?: string;
  } = {}
): void {
  const chatSessionId = overrides.chatSessionId ?? CHAT_SESSION_ID;
  sqlite
    .prepare(
      `INSERT INTO session_snapshots
        (id, project_id, workspace_id, node_id, user_id, chat_session_id, runtime, status,
         degradation, manifest_r2_key, home_r2_key, expires_at, sleeping_at, sleep_status,
         sleep_claimed_at, sleep_stopping_since, recovery_attempts, recovery_failed_at,
         sleep_attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'vm', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
    .run(
      overrides.id ?? `snapshot-${chatSessionId}`,
      overrides.projectId ?? PROJECT_ID,
      overrides.workspaceId ?? WORKSPACE_ID,
      NODE_ID,
      USER_ID,
      chatSessionId,
      overrides.status ?? 'available',
      overrides.degradation ?? 'none',
      `snapshots/${chatSessionId}/manifest.json`,
      `snapshots/${chatSessionId}/home.tar.zst`,
      overrides.expiresAt ?? iso(7 * 24 * 60 * 60 * 1000),
      overrides.sleepingAt === undefined ? iso(-5 * 60 * 1000) : overrides.sleepingAt,
      overrides.sleepStatus === undefined ? 'sleeping' : overrides.sleepStatus,
      overrides.sleepClaimedAt ?? null,
      overrides.sleepStoppingSince ?? null,
      overrides.recoveryAttempts ?? 0,
      overrides.recoveryFailedAt ?? null,
      iso(-60 * 60 * 1000),
      overrides.updatedAt ?? iso(-5 * 60 * 1000)
    );
}

async function loadWorkspace(id = WORKSPACE_ID): Promise<schema.Workspace> {
  const db = drizzle(env.DATABASE, { schema });
  const row = await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id)).get();
  if (!row) throw new Error(`workspace ${id} not found`);
  return row;
}

async function finalizeWorkspace(machineRemoved?: boolean): Promise<void> {
  await finalizeWorkspaceLifecycleClosure(env, {
    workspaceIds: [WORKSPACE_ID],
    userId: USER_ID,
    agentSessionStatus: 'completed',
    nowIso: NOW_ISO,
    reason: 'test_finalizer',
    machineRemoved,
  });
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  createSchemaTables(sqlite, [
    schema.workspaces,
    schema.nodes,
    schema.capacityPools,
    schema.capacityPoolCandidates,
    schema.tasks,
    schema.agentSessions,
    schema.computeUsage,
    schema.sessionSnapshots,
    schema.sessionSnapshotKeptSaves,
  ]);
  env = {
    DATABASE: createSqliteD1(sqlite),
    OBSERVABILITY_DATABASE: createSqliteD1(new Database(':memory:')),
    NODE_LIFECYCLE: {
      idFromName: vi.fn(() => 'node-lifecycle-id'),
      get: vi.fn(() => ({
        claimWorkspaceDeletionAttempt: mocks.claimWorkspaceDeletionAttempt,
        confirmWorkspaceDeletion: mocks.confirmWorkspaceDeletion,
        scheduleWorkspaceDeletion: mocks.scheduleWorkspaceDeletion,
      })),
    },
    R2: { delete: vi.fn(async () => {}) },
    SESSION_SNAPSHOT_RECOVERY_MAX_ATTEMPTS: '3',
    TASK_RUN_CLEANUP_DELAY_MS: '0',
  } as unknown as Env;
  vi.clearAllMocks();
  mocks.deleteNodeResourcesStrict.mockImplementation(async (nodeId: string) => {
    sqlite
      .prepare('UPDATE nodes SET runtime_termination_confirmed_at = ? WHERE id = ?')
      .run(RUNTIME_TERMINATION_CONFIRMED_AT, nodeId);
    sqlite
      .prepare(
        `UPDATE workspaces
            SET status = 'deleted', runtime_deletion_confirmed_at = ?,
                runtime_deletion_proof = 'node_runtime_terminated'
          WHERE node_id = ?`
      )
      .run(RUNTIME_TERMINATION_CONFIRMED_AT, nodeId);
    return {
      providerVm: 'deleted',
      runtimeTerminationConfirmedAt: RUNTIME_TERMINATION_CONFIRMED_AT,
      runtimeIncarnationId: 'incarnation-1',
      providerInstanceId: null,
    };
  });
});

describe('finalizeWorkspaceLifecycleClosure ProjectData session finalization', () => {
  it('preserves a slept ProjectData session when its snapshot is restorable', async () => {
    seedNode();
    seedWorkspace({ status: 'deleted' });
    seedAgentSession();
    seedRestorableSnapshot();

    await finalizeWorkspace();

    expect(mocks.stopSession).not.toHaveBeenCalled();
    expect(mocks.failSession).not.toHaveBeenCalled();
    expect(mocks.cleanupWorkspaceActivity).toHaveBeenCalledWith(env, PROJECT_ID, WORKSPACE_ID);
  });

  it('preserves a degraded slept ProjectData session when the snapshot is still restorable', async () => {
    seedNode();
    seedWorkspace({ status: 'deleted' });
    seedAgentSession();
    seedRestorableSnapshot({ status: 'degraded', degradation: 'entries-skipped' });

    await finalizeWorkspace();

    expect(mocks.stopSession).not.toHaveBeenCalled();
    expect(mocks.failSession).not.toHaveBeenCalled();
    expect(mocks.cleanupWorkspaceActivity).toHaveBeenCalledWith(env, PROJECT_ID, WORKSPACE_ID);
  });

  // The finalizer is a destroyer that mirrors the resumer through
  // `restorableOrInFlightSleepSnapshotPredicateSql` — a THIRD copy of the budget
  // rule, and the only one whose bind order changed from 5 to 6 placeholders.
  // Nothing else forces SQLite to evaluate the decay half of that OR in this
  // file's binding order (`.claude/rules/58`, `/61`).
  it.each([
    ['decayed', -60 * 60 * 1000, false],
    ['undecayed', -60 * 1000, true],
  ])('%s spent wake budget stops the session: %s', async (_label, offsetMs, stops) => {
    seedNode();
    seedWorkspace({ status: 'deleted' });
    seedAgentSession();
    seedRestorableSnapshot({ recoveryAttempts: 3, recoveryFailedAt: iso(offsetMs) });

    await finalizeWorkspace();

    if (stops) {
      expect(mocks.stopSession).toHaveBeenCalledWith(env, PROJECT_ID, CHAT_SESSION_ID);
    } else {
      expect(mocks.stopSession).not.toHaveBeenCalled();
    }
    expect(mocks.failSession).not.toHaveBeenCalled();
  });

  it('still stops a session with no snapshot row', async () => {
    seedNode();
    seedWorkspace({ status: 'deleted' });

    await finalizeWorkspace();

    expect(mocks.stopSession).toHaveBeenCalledWith(env, PROJECT_ID, CHAT_SESSION_ID);
    expect(mocks.failSession).not.toHaveBeenCalled();
  });

  it('still stops a session with an expired snapshot row', async () => {
    seedNode();
    seedWorkspace({ status: 'deleted' });
    seedRestorableSnapshot({ expiresAt: iso(-1_000) });

    await finalizeWorkspace();

    expect(mocks.stopSession).toHaveBeenCalledWith(env, PROJECT_ID, CHAT_SESSION_ID);
    expect(mocks.failSession).not.toHaveBeenCalled();
  });

  it.each([
    ['snapshot is not marked sleeping', { sleepStatus: 'awake' }],
    ['snapshot has no sleeping timestamp', { sleepingAt: null }],
    ['snapshot exhausted recovery attempts', { recoveryAttempts: 3 }],
    ['snapshot status is not restorable', { status: 'failed', degradation: 'none' }],
    [
      'available snapshot has non-none degradation',
      { status: 'available', degradation: 'partial' },
    ],
    ['snapshot belongs to a different project', { projectId: 'project-other' }],
    ['snapshot belongs to a different workspace', { workspaceId: 'workspace-other' }],
  ])('still stops when the %s', async (_name, snapshotOverrides) => {
    seedNode();
    seedWorkspace({ status: 'deleted' });
    seedRestorableSnapshot(snapshotOverrides);

    await finalizeWorkspace();

    expect(mocks.stopSession).toHaveBeenCalledWith(env, PROJECT_ID, CHAT_SESSION_ID);
    expect(mocks.failSession).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'failed closure preserves only a restorable session (snapshot=%s)',
    async (restorable) => {
      seedNode();
      seedWorkspace({ status: 'deleted' });
      if (restorable) seedRestorableSnapshot();

      await finalizeWorkspaceLifecycleClosure(env, {
        workspaceIds: [WORKSPACE_ID],
        userId: USER_ID,
        agentSessionStatus: 'failed',
        errorMessage: 'workspace failed',
        nowIso: NOW_ISO,
        reason: 'test_failed_finalizer',
      });

      if (restorable) expect(mocks.failSession).not.toHaveBeenCalled();
      else
        expect(mocks.failSession).toHaveBeenCalledWith(
          env,
          PROJECT_ID,
          CHAT_SESSION_ID,
          'workspace failed'
        );
      expect(mocks.stopSession).not.toHaveBeenCalled();
    }
  );

  describe('a chat with a sleep that has not happened yet', () => {
    beforeEach(() => {
      seedNode();
      seedWorkspace({ status: 'deleted' });
      seedAgentSession();
      seedRestorableSnapshot({ sleepStatus: 'scheduled', sleepingAt: null, updatedAt: NOW_ISO });
      sqlite.prepare('UPDATE session_snapshots SET sleep_after = ?').run(NOW_ISO);
    });

    it('stays open for the sweep when only the workspace went', async () => {
      await finalizeWorkspace();

      expect(mocks.stopSession).not.toHaveBeenCalled();
      expect(mocks.persistMessage).not.toHaveBeenCalled();
    });

    it('ends at once, and says why first, when the machine was removed', async () => {
      await finalizeWorkspace(true);

      expect(mocks.stopSession).toHaveBeenCalledWith(env, PROJECT_ID, CHAT_SESSION_ID);
      expect(mocks.persistMessage).toHaveBeenCalledOnce();
      expect(mocks.persistMessage.mock.calls[0]).toContain(REMOVED_MACHINE_NOTICE);
      expect(mocks.persistMessage.mock.invocationCallOrder[0]!).toBeLessThan(
        mocks.stopSession.mock.invocationCallOrder[0]!
      );
    });

    it('is not closed on behalf of another project', async () => {
      sqlite.exec("UPDATE session_snapshots SET project_id = 'another-project'");
      const closed = await closeChatOfDeletedSleepWorkspace(
        env,
        drizzle(env.DATABASE, { schema }),
        {
          projectId: PROJECT_ID,
          chatSessionId: CHAT_SESSION_ID,
          workspaceId: WORKSPACE_ID,
        }
      );

      expect(closed).toBe(false);
      expect(mocks.stopSession).not.toHaveBeenCalled();
    });

    it('ends also when the explanation cannot be written', async () => {
      mocks.persistMessage.mockRejectedValueOnce(new Error('storage full'));

      await finalizeWorkspace(true);

      expect(mocks.stopSession).toHaveBeenCalledOnce();
    });

    it('is left to the owner of a failed start that still saves its work', async () => {
      seedTask({ status: 'failed' });
      sqlite.exec(`UPDATE nodes SET runtime = 'cf-container';
        UPDATE agent_sessions SET status = 'error';
        UPDATE tasks SET chat_session_id = '${CHAT_SESSION_ID}'`);
      const hold = sqlite.prepare(`UPDATE session_snapshots
        SET runtime = 'cf-container', sleep_status = 'stopping', sleep_after = NULL,
            agent_session_id = ?, sleep_claim_id = 'claim-1', snapshot_generation = 'snapshot-1',
            startup_failure_intent_json = ?`);
      const intent = (sleepClaimId: string) =>
        JSON.stringify({
          version: 1,
          taskId: TASK_ID,
          workspaceId: WORKSPACE_ID,
          nodeId: NODE_ID,
          userId: USER_ID,
          projectId: PROJECT_ID,
          chatSessionId: CHAT_SESSION_ID,
          agentSessionId: AGENT_SESSION_ID,
          nodeRuntimeIncarnationId: 'incarnation-1',
          workspaceGeneration: 'generation-1',
          sleepRetry: { owner: 'node_lifecycle', sleepClaimId, snapshotGeneration: 'snapshot-1' },
        });

      hold.run(AGENT_SESSION_ID, intent('claim-1'));
      sqlite.exec("UPDATE agent_sessions SET status = 'error'");
      await finalizeWorkspace(true);
      expect(mocks.stopSession).not.toHaveBeenCalled();
      expect(mocks.persistMessage).not.toHaveBeenCalled();

      // Control: a claim that nobody holds any more does not keep the chat open.
      hold.run(AGENT_SESSION_ID, intent('an-older-claim'));
      await finalizeWorkspace(true);
      expect(mocks.stopSession).toHaveBeenCalledOnce();
    });
  });

  it('withholds ProjectData stop when the snapshot lookup fails', async () => {
    seedNode();
    seedWorkspace({ status: 'deleted' });
    const workingDatabase = env.DATABASE;
    env = {
      ...env,
      DATABASE: {
        ...workingDatabase,
        prepare: (query: string) => {
          if (query.includes('session_snapshots')) {
            throw new Error('snapshot database unavailable');
          }
          return workingDatabase.prepare(query);
        },
      },
    } as Env;

    const result = await finalizeWorkspaceLifecycleClosure(env, {
      workspaceIds: [WORKSPACE_ID],
      userId: USER_ID,
      agentSessionStatus: 'completed',
      nowIso: NOW_ISO,
      reason: 'test_lookup_failure',
    });

    expect(result.projectSessionErrors).toBe(1);
    expect(mocks.stopSession).not.toHaveBeenCalled();
    expect(mocks.failSession).not.toHaveBeenCalled();
  });

  it('can repair active-looking rows on a terminal node without touching sleeping workspaces', async () => {
    seedNode(NODE_ID, { status: 'deleted' });
    seedWorkspace({ status: 'running' });
    seedAgentSession({ status: 'running' });
    sqlite
      .prepare(
        `INSERT INTO compute_usage
          (id, user_id, workspace_id, node_id, server_type, vcpu_count, credential_source,
           started_at, created_at)
         VALUES ('usage-finalizer', ?, ?, ?, 'medium', 4, 'platform', ?, ?)`
      )
      .run(USER_ID, WORKSPACE_ID, NODE_ID, iso(-60 * 60 * 1000), iso(-60 * 60 * 1000));

    const result = await finalizeWorkspaceLifecycleClosure(env, {
      workspaceIds: [WORKSPACE_ID],
      agentSessionStatus: 'stopped',
      workspaceStatus: 'stopped',
      nowIso: NOW_ISO,
      reason: 'test_terminal_node_repair',
    });

    expect(result.workspacesTerminalized).toBe(1);
    expect(result.agentSessionsClosed).toBe(1);
    expect(result.computeUsageClosed).toBe(1);
    expect(
      sqlite.prepare(`SELECT status FROM workspaces WHERE id = ?`).pluck().get(WORKSPACE_ID)
    ).toBe('stopped');
    expect(
      sqlite.prepare(`SELECT status FROM agent_sessions WHERE id = ?`).pluck().get(AGENT_SESSION_ID)
    ).toBe('stopped');
    expect(
      sqlite
        .prepare(`SELECT ended_at FROM compute_usage WHERE id = 'usage-finalizer'`)
        .pluck()
        .get()
    ).toBe(NOW_ISO);

    const sleepingWorkspaceId = 'workspace-sleeping-terminal-node';
    seedWorkspace({ id: sleepingWorkspaceId, status: 'sleeping', chatSessionId: 'chat-sleeping' });
    await finalizeWorkspaceLifecycleClosure(env, {
      workspaceIds: [sleepingWorkspaceId],
      workspaceStatus: 'stopped',
      nowIso: NOW_ISO,
      reason: 'test_terminal_node_repair',
    });
    expect(
      sqlite.prepare(`SELECT status FROM workspaces WHERE id = ?`).pluck().get(sleepingWorkspaceId)
    ).toBe('sleeping');
  });

  it('skips terminal-node repair when a recent in-flight sleep row protects the workspace', async () => {
    seedNode(undefined, { status: 'stopped' });
    seedWorkspace({ status: 'running' });
    seedAgentSession({ status: 'running' });
    seedRestorableSnapshot({
      sleepStatus: 'stopping',
      sleepingAt: null,
      updatedAt: new Date().toISOString(),
    });

    sqlite
      .prepare('UPDATE nodes SET runtime_termination_confirmed_at = ? WHERE id = ?')
      .run(NOW_ISO, NODE_ID);
    const result = await runTerminalNodeLifecycleRepair(env);

    expect(result).toMatchObject({
      selected: 1,
      skippedProtectedSleep: 1,
      workspacesTerminalized: 0,
      agentSessionsClosed: 0,
    });
    expect(await loadWorkspace()).toMatchObject({ status: 'running' });
    expect(mocks.stopSession).not.toHaveBeenCalled();
  });

  it('terminal-node repair does not treat an old stopping row as protected because the claim was refreshed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    seedNode(undefined, { status: 'deleted', updatedAt: iso(-60 * 60 * 1000) });
    seedWorkspace({ status: 'running', updatedAt: iso(-45 * 60 * 1000) });
    seedAgentSession({ status: 'running' });
    seedRestorableSnapshot({
      sleepStatus: 'stopping',
      sleepingAt: null,
      sleepClaimedAt: iso(-5 * 60 * 1000),
      sleepStoppingSince: iso(-60 * 60 * 1000),
      updatedAt: iso(-5 * 60 * 1000),
    });

    sqlite
      .prepare('UPDATE nodes SET runtime_termination_confirmed_at = ? WHERE id = ?')
      .run(NOW_ISO, NODE_ID);
    const result = await runTerminalNodeLifecycleRepair(env);
    expect(mocks.deleteWorkspaceOnNode).not.toHaveBeenCalled();

    expect(result).toMatchObject({
      selected: 1,
      skippedProtectedSleep: 0,
      workspacesTerminalized: 1,
      agentSessionsClosed: 1,
    });
    expect(await loadWorkspace()).toMatchObject({
      status: 'deleted',
      runtimeDeletionProof: 'node_runtime_terminated',
    });
    expect(mocks.stopSession).toHaveBeenCalledWith(env, PROJECT_ID, CHAT_SESSION_ID);
    vi.useRealTimers();
  });

  it('repairs an unprotected active workspace on a terminal node through the scheduled repair', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    seedNode(undefined, { status: 'deleted', updatedAt: iso(-60 * 60 * 1000) });
    seedWorkspace({ status: 'running', updatedAt: iso(-45 * 60 * 1000) });
    seedAgentSession({ status: 'running' });
    sqlite
      .prepare(
        `INSERT INTO compute_usage
          (id, user_id, workspace_id, node_id, server_type, vcpu_count, credential_source,
           started_at, created_at)
         VALUES ('usage-terminal-repair', ?, ?, ?, 'medium', 4, 'platform', ?, ?)`
      )
      .run(USER_ID, WORKSPACE_ID, NODE_ID, iso(-60 * 60 * 1000), iso(-60 * 60 * 1000));

    sqlite
      .prepare('UPDATE nodes SET runtime_termination_confirmed_at = ? WHERE id = ?')
      .run(NOW_ISO, NODE_ID);
    const result = await runTerminalNodeLifecycleRepair(env);
    expect(mocks.deleteWorkspaceOnNode).not.toHaveBeenCalled();

    expect(result).toMatchObject({
      selected: 1,
      skippedProtectedSleep: 0,
      workspacesTerminalized: 1,
      agentSessionsClosed: 1,
      computeUsageClosed: 1,
      projectSessionsClosed: 1,
      errors: 0,
    });
    expect(await loadWorkspace()).toMatchObject({
      status: 'deleted',
      runtimeDeletionProof: 'node_runtime_terminated',
    });
    expect(
      sqlite.prepare(`SELECT status FROM agent_sessions WHERE id = ?`).pluck().get(AGENT_SESSION_ID)
    ).toBe('completed');
    expect(
      sqlite
        .prepare(`SELECT ended_at FROM compute_usage WHERE id = 'usage-terminal-repair'`)
        .pluck()
        .get()
    ).toBe(NOW_ISO);
    expect(mocks.stopSession).toHaveBeenCalledWith(env, PROJECT_ID, CHAT_SESSION_ID);
    vi.useRealTimers();
  });

  it('preserves a terminal-label workspace with no preservation or runtime termination proof', async () => {
    seedNode(undefined, { status: 'deleted', updatedAt: iso(-60 * 60 * 1000) });
    seedWorkspace({ status: 'running', updatedAt: iso(-45 * 60 * 1000) });
    seedAgentSession({ status: 'running' });

    const result = await runTerminalNodeLifecycleRepair(env);

    expect(result).toMatchObject({
      selected: 0,
      workspacesTerminalized: 0,
      agentSessionsClosed: 0,
      errors: 0,
    });
    expect(await loadWorkspace()).toMatchObject({
      status: 'running',
      runtimeDeletionConfirmedAt: null,
      runtimeDeletionProof: null,
    });
    expect(
      sqlite.prepare(`SELECT status FROM agent_sessions WHERE id = ?`).pluck().get(AGENT_SESSION_ID)
    ).toBe('running');
    expect(mocks.stopSession).not.toHaveBeenCalled();
    expect(mocks.confirmWorkspaceDeletion).not.toHaveBeenCalled();
    expect(mocks.scheduleWorkspaceDeletion).not.toHaveBeenCalled();
    expect(mocks.deleteWorkspaceOnNode).not.toHaveBeenCalled();
  });
});

describe('real teardown writers preserve sleeping sessions through the finalizer', () => {
  it('preserves a slept ProjectData session when destroyNodeForCleanup destroys its node', async () => {
    seedNode(NODE_ID, { status: 'running' });
    seedWorkspace({ status: 'sleeping', updatedAt: iso(-31 * 60 * 1000) });
    seedAgentSession();
    seedTask({ status: 'in_progress', autoProvisionedNodeId: NODE_ID });
    seedRestorableSnapshot({ sleepingAt: iso(-31 * 60 * 1000) });
    sqlite
      .prepare(
        `UPDATE workspaces SET status='deleted',
      runtime_deletion_confirmed_at=?, runtime_deletion_proof='vm_agent_confirmed'`
      )
      .run(NOW_ISO);
    const db = drizzle(env.DATABASE, { schema });

    const result = await destroyNodeForCleanup(
      db,
      env,
      NOW_ISO,
      { id: NODE_ID, user_id: USER_ID, status: 'running' },
      {
        logEvent: 'node_cleanup.destroying_max_lifetime',
        failureLogEvent: 'node_cleanup.destroy_failed',
        successMessage: 'Destroyed max-lifetime node',
        failureMessagePrefix: 'Failed to destroy max-lifetime node',
        recoveryType: 'max_lifetime',
        failureRecoveryType: 'max_lifetime_failure',
        failureBackoffMs: 60_000,
        context: { phase: 'test' },
      }
    );

    expect(result).toBe('destroyed');
    expect(mocks.deleteNodeResourcesStrict).toHaveBeenCalledWith(NODE_ID, USER_ID, env);
    expect(mocks.stopSession).not.toHaveBeenCalled();
    expect(mocks.cleanupWorkspaceActivity).toHaveBeenCalledWith(env, PROJECT_ID, WORKSPACE_ID);
  });

  it('ends a chat with a pending sleep, and says why, when a requested deletion is confirmed', async () => {
    seedNode(NODE_ID, { status: 'destroying' });
    sqlite.prepare('UPDATE nodes SET provider_deletion_requested_at = ?').run(iso(-60_000));
    seedWorkspace({ status: 'sleeping', updatedAt: iso(-31 * 60 * 1000) });
    seedAgentSession();
    seedRestorableSnapshot({ sleepStatus: 'scheduled', sleepingAt: null, updatedAt: NOW_ISO });
    sqlite.prepare('UPDATE session_snapshots SET sleep_after = ?').run(NOW_ISO);
    sqlite
      .prepare(
        `UPDATE workspaces SET status='deleted',
      runtime_deletion_confirmed_at=?, runtime_deletion_proof='vm_agent_confirmed'`
      )
      .run(NOW_ISO);

    const result = await destroyNodeForCleanup(
      drizzle(env.DATABASE, { schema }),
      env,
      NOW_ISO,
      { id: NODE_ID, user_id: USER_ID, status: 'destroying' },
      {
        logEvent: 'node_cleanup.destroying_max_lifetime',
        failureLogEvent: 'node_cleanup.destroy_failed',
        successMessage: 'Destroyed node',
        failureMessagePrefix: 'Failed to destroy max-lifetime node',
        recoveryType: 'max_lifetime',
        failureRecoveryType: 'max_lifetime_failure',
        failureBackoffMs: 60_000,
        context: { phase: 'test' },
        confirmPendingDeletion: true,
      }
    );

    expect(result).toBe('destroyed');
    expect(mocks.persistMessage.mock.calls[0]).toContain(REMOVED_MACHINE_NOTICE);
    expect(mocks.stopSession).toHaveBeenCalledWith(env, PROJECT_ID, CHAT_SESSION_ID);
  });
});

describe('destructive archive/delete paths still stop sessions', () => {
  it('user workspace deletion removes snapshot state before finalization, so the session still stops', async () => {
    seedNode();
    seedWorkspace({ status: 'sleeping' });
    seedRestorableSnapshot();
    const db = drizzle(env.DATABASE, { schema });

    await cleanupWorkspaceForDeletion({
      db,
      env,
      workspace: await loadWorkspace(),
      userId: USER_ID,
      logContext: { closePath: 'user_archive' },
    });

    expect(sqlite.prepare('SELECT COUNT(*) FROM session_snapshots').pluck().get()).toBe(0);
    expect(mocks.stopSession).toHaveBeenCalledWith(env, PROJECT_ID, CHAT_SESSION_ID);
  });

  it('task-terminal archive retains backups while local runtime absence remains unconfirmed', async () => {
    seedWorkspace({ nodeId: null, status: 'sleeping' });
    seedTask({ status: 'completed' });
    seedRestorableSnapshot();

    await expect(
      cleanupTerminalTaskResources(env, TASK_ID, {
        status: 'completed',
        destructiveSessionEnd: true,
      })
    ).rejects.toThrow('Session archive cleanup is pending');

    expect(sqlite.prepare('SELECT COUNT(*) FROM session_snapshots').pluck().get()).toBe(1);
    expect(mocks.stopSession).not.toHaveBeenCalled();
  });
});
