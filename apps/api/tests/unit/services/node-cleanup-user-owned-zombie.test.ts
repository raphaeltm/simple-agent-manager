/**
 * Zombie-sweep regression for user-owned (BYO) nodes (rule 47, architecture-critique #2/#10).
 *
 * The node-cleanup cron is the real teardown backstop. Every destroy/flag candidate query must
 * exclude node_class='user-owned', or an enrolled machine SAM does not own could be swept. This
 * test runs the sweep against a FAITHFUL in-memory DB (so the WHERE-clause guard actually filters)
 * TWICE, and asserts BYO nodes are never selected for destruction/flagging while equivalent managed
 * nodes ARE — proving the guard is discriminating and the candidate leaves no zombie behind.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { runNodeCleanupSweep } from '../../../src/scheduled/node-cleanup';
import { stopWorkspaceOnNode } from '../../../src/services/node-agent';
import { deleteNodeResourcesStrict } from '../../../src/services/nodes';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const deleteCalls: string[] = [];
const stopCalls: string[] = [];
const RUNTIME_TERMINATION_CONFIRMED_AT = '2026-09-04T00:00:00.000Z';

vi.mock('../../../src/services/nodes', () => ({
  deleteNodeResourcesStrict: vi.fn(async (nodeId: string) => {
    deleteCalls.push(nodeId);
    return {
      providerVm: 'deleted' as const,
      runtimeTerminationConfirmedAt: RUNTIME_TERMINATION_CONFIRMED_AT,
      runtimeIncarnationId: null,
      providerInstanceId: null,
    };
  }),
  stopNodeResources: vi.fn(async (nodeId: string) => {
    stopCalls.push(nodeId);
  }),
}));
vi.mock('../../../src/services/node-agent', () => ({
  deleteWorkspaceOnNode: vi.fn().mockResolvedValue(undefined),
  stopWorkspaceOnNode: vi.fn().mockResolvedValue(undefined),
  // Background sweeps must not inherit the interactive VM-agent timeout (rule 47).
  getNodeAgentBackgroundRequestTimeoutMs: vi.fn().mockReturnValue(5_000),
}));
vi.mock('../../../src/services/project-data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/project-data')>()),
  stopSession: vi.fn().mockResolvedValue(undefined),
  cleanupWorkspaceActivity: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../src/services/vm-agent-container', () => ({
  destroyVmAgentContainer: vi.fn().mockResolvedValue(undefined),
}));
const persistErrorCalls: Array<Record<string, unknown>> = [];
vi.mock('../../../src/services/observability', () => ({
  persistError: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
    persistErrorCalls.push(input);
  }),
}));
vi.mock('../../../src/services/workspace-lifecycle-finalizer', () => ({
  finalizeWorkspaceLifecycleClosure: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../src/lib/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/logger')>()),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let sqlite: Database.Database | null = null;
const OLD = '2020-01-01T00:00:00.000Z';

function seedNode(row: {
  id: string;
  nodeClass: 'managed' | 'user-owned';
  status: string;
  warmSince: string | null;
  runtime?: string;
  createdAt?: string;
}): void {
  sqlite
    ?.prepare(
      `
      INSERT INTO nodes (id, user_id, name, status, warm_since, node_role, node_class, runtime, health_status, created_at, updated_at)
      VALUES (?, 'user-1', ?, ?, ?, 'workspace', ?, ?, 'unhealthy', ?, ?)
    `
    )
    .run(
      row.id,
      `node-${row.id}`,
      row.status,
      row.warmSince,
      row.nodeClass,
      row.runtime ?? 'vm',
      row.createdAt ?? OLD,
      row.createdAt ?? OLD
    );
}

// A task whose auto_provisioned_node_id points at a node makes the max-lifetime and stopped-handoff
// queries' INNER JOIN admit that node as a candidate (so the node_class guard is what filters it).
function seedAutoProvisionedTask(taskId: string, nodeId: string): void {
  sqlite
    ?.prepare(
      `INSERT INTO tasks (id, workspace_id, status, auto_provisioned_node_id, updated_at) VALUES (?, NULL, 'completed', ?, ?)`
    )
    .run(taskId, nodeId, OLD);
}

// A workspace + terminal task on it makes the cf-container terminal-task query admit the node.
function seedWorkspaceWithTerminalTask(wsId: string, nodeId: string, taskId: string): void {
  sqlite
    ?.prepare(
      `INSERT INTO workspaces (id, node_id, user_id, status, created_at, updated_at) VALUES (?, ?, 'user-1', 'running', ?, ?)`
    )
    .run(wsId, nodeId, OLD, OLD);
  sqlite
    ?.prepare(
      `INSERT INTO tasks (id, workspace_id, status, auto_provisioned_node_id, updated_at) VALUES (?, ?, 'completed', NULL, ?)`
    )
    .run(taskId, wsId, OLD);
}

function makeEnv(): Env {
  const d1 = createSqliteD1(sqlite as Database.Database);
  return { DATABASE: d1, OBSERVABILITY_DATABASE: d1 } as unknown as Env;
}

beforeEach(() => {
  deleteCalls.length = 0;
  stopCalls.length = 0;
  persistErrorCalls.length = 0;
  sqlite = new Database(':memory:');
  // Keep this real-SQL guard fixture aligned with the full retirement/repair schema.
  createAllSchemaTables(sqlite, schema);
  vi.mocked(deleteNodeResourcesStrict).mockImplementation(async (nodeId: string) => {
    deleteCalls.push(nodeId);
    sqlite
      ?.prepare('UPDATE nodes SET runtime_termination_confirmed_at = ? WHERE id = ?')
      .run(RUNTIME_TERMINATION_CONFIRMED_AT, nodeId);
    sqlite
      ?.prepare(
        `UPDATE workspaces
            SET status = 'deleted', runtime_deletion_confirmed_at = ?,
                runtime_deletion_proof = 'node_runtime_terminated'
          WHERE node_id = ?`
      )
      .run(RUNTIME_TERMINATION_CONFIRMED_AT, nodeId);
    return {
      providerVm: 'deleted',
      runtimeTerminationConfirmedAt: RUNTIME_TERMINATION_CONFIRMED_AT,
      runtimeIncarnationId: null,
      providerInstanceId: null,
    };
  });
});

afterEach(() => {
  sqlite?.close();
  sqlite = null;
  vi.clearAllMocks();
});

describe('node-cleanup sweep excludes user-owned nodes', () => {
  it('stale-warm: destroys a managed warm node but never a user-owned warm node (2 sweeps)', async () => {
    seedNode({ id: 'managed-warm', nodeClass: 'managed', status: 'running', warmSince: OLD });
    seedNode({ id: 'byo-warm', nodeClass: 'user-owned', status: 'running', warmSince: OLD });
    seedAutoProvisionedTask('task-mw', 'managed-warm');
    seedAutoProvisionedTask('task-bw', 'byo-warm');
    const env = makeEnv();

    await runNodeCleanupSweep(env);
    await runNodeCleanupSweep(env); // rule 47: the BYO node must not reappear as a candidate

    expect(deleteCalls).toContain('managed-warm');
    expect(deleteCalls).not.toContain('byo-warm');
    expect(stopCalls).not.toContain('byo-warm');
  });

  it('idle orphan: DESTROYS a managed orphan but never a user-owned node', async () => {
    // Orphaned = running, no warm_since, idle past the threshold, no active workspaces.
    // This phase used to only write an observability row, so an orphan lived forever;
    // it now destroys, and `deleteCalls` is the assertion that proves it.
    const idleButBelowMaxLifetime = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    seedNode({
      id: 'managed-orphan',
      nodeClass: 'managed',
      status: 'running',
      warmSince: null,
      createdAt: idleButBelowMaxLifetime,
    });
    seedNode({
      id: 'byo-orphan',
      nodeClass: 'user-owned',
      status: 'running',
      warmSince: null,
      createdAt: idleButBelowMaxLifetime,
    });
    seedAutoProvisionedTask('task-mo', 'managed-orphan');
    seedAutoProvisionedTask('task-bo', 'byo-orphan');
    // A live idle node reaches the orphan phase; missing heartbeats belong to
    // the earlier unhealthy-node release phase, now exercised by the full schema.
    sqlite
      ?.prepare(
        "UPDATE nodes SET health_status='healthy',last_heartbeat_at=? WHERE id IN ('managed-orphan','byo-orphan')"
      )
      .run(new Date().toISOString());
    const env = makeEnv();

    const result = await runNodeCleanupSweep(env);
    await runNodeCleanupSweep(env);

    // Control: proves the candidate query IS reached, so the BYO assertion below is
    // discriminating rather than passing because nothing matched at all.
    expect(deleteCalls).toContain('managed-orphan');
    expect(result.orphanedNodesDestroyed).toBe(1);

    // Rule 51: a machine SAM does not own must never be destroyed, flagged, or
    // mutated — across repeated sweeps.
    expect(deleteCalls).not.toContain('byo-orphan');
    expect(stopCalls).not.toContain('byo-orphan');
    expect(persistErrorCalls.map((e) => e.nodeId)).not.toContain('byo-orphan');
  });

  it('stopped-handoff: destroys a managed stopped auto-provisioned node but never a user-owned one', async () => {
    // stopNodeResources marks a BYO node 'stopped'; the stopped-handoff sweep (INNER JOIN tasks on
    // auto_provisioned_node_id) must destroy the managed one and skip the BYO one. Seeding the task
    // rows is essential — without them the INNER JOIN admits nobody and the guard is never exercised.
    seedNode({ id: 'managed-stopped', nodeClass: 'managed', status: 'stopped', warmSince: null });
    seedNode({ id: 'byo-stopped', nodeClass: 'user-owned', status: 'stopped', warmSince: null });
    seedAutoProvisionedTask('task-ms', 'managed-stopped');
    seedAutoProvisionedTask('task-bs', 'byo-stopped');
    const env = makeEnv();

    await runNodeCleanupSweep(env);
    await runNodeCleanupSweep(env);

    expect(deleteCalls).toContain('managed-stopped'); // control proves the query IS reached
    expect(deleteCalls).not.toContain('byo-stopped');
    expect(stopCalls).not.toContain('byo-stopped');
  });

  it('max-lifetime: destroys a managed auto-provisioned node past lifetime but never a user-owned one', async () => {
    // max-lifetime query: INNER JOIN tasks on auto_provisioned_node_id, running node, old created_at.
    seedNode({ id: 'managed-old', nodeClass: 'managed', status: 'running', warmSince: null });
    seedNode({ id: 'byo-old', nodeClass: 'user-owned', status: 'running', warmSince: null });
    seedAutoProvisionedTask('task-mold', 'managed-old');
    seedAutoProvisionedTask('task-bold', 'byo-old');
    const env = makeEnv();

    await runNodeCleanupSweep(env);
    await runNodeCleanupSweep(env);

    expect(deleteCalls).toContain('managed-old'); // control
    expect(deleteCalls).not.toContain('byo-old');
  });

  it('cf-container terminal-task: stops a managed container node but never a user-owned one', async () => {
    // cf-container query: INNER JOIN workspaces + tasks (terminal task on the workspace), runtime cf-container.
    seedNode({
      id: 'managed-cf',
      nodeClass: 'managed',
      status: 'running',
      warmSince: null,
      runtime: 'cf-container',
    });
    seedNode({
      id: 'byo-cf',
      nodeClass: 'user-owned',
      status: 'running',
      warmSince: null,
      runtime: 'cf-container',
    });
    seedWorkspaceWithTerminalTask('ws-mcf', 'managed-cf', 'task-mcf');
    seedWorkspaceWithTerminalTask('ws-bcf', 'byo-cf', 'task-bcf');
    const env = makeEnv();

    await runNodeCleanupSweep(env);
    await runNodeCleanupSweep(env);

    expect(stopCalls).toContain('managed-cf'); // control proves the cf-container query IS reached
    expect(stopCalls).not.toContain('byo-cf');
  });

  it('ends a forgotten workspace on an own machine, and leaves the machine alone', async () => {
    seedNode({ id: 'byo-busy', nodeClass: 'user-owned', status: 'running', warmSince: null });
    seedWorkspaceWithTerminalTask('ws-forgotten', 'byo-busy', 'task-over');
    await runNodeCleanupSweep(makeEnv());
    expect(stopWorkspaceOnNode).toHaveBeenCalledWith(
      'byo-busy',
      'ws-forgotten',
      expect.anything(),
      'user-1',
      expect.anything()
    );
    expect(sqlite?.prepare('SELECT status FROM workspaces').get()).toEqual({ status: 'stopped' });
    expect(sqlite?.prepare('SELECT status FROM nodes').get()).toEqual({ status: 'running' });
    expect([...deleteCalls, ...stopCalls]).toEqual([]);
  });

  it('asks an own machine again to delete a workspace that is saved', async () => {
    seedNode({ id: 'byo-busy', nodeClass: 'user-owned', status: 'running', warmSince: null });
    sqlite?.exec(`
      INSERT INTO workspaces (id, node_id, user_id, status, created_at, updated_at)
        VALUES ('ws-saved', 'byo-busy', 'user-1', 'sleeping', '${OLD}', '${OLD}'),
               ('ws-unsaved', 'byo-busy', 'user-1', 'sleeping', '${OLD}', '${OLD}');
      INSERT INTO session_snapshots (id, project_id, workspace_id, node_id, user_id, chat_session_id,
          runtime, manifest_r2_key, expires_at, created_at, updated_at, cleanup_identity_json)
        VALUES ('s', 'p', 'ws-saved', 'byo-busy', 'user-1', 'chat', 'vm', 'm', '2999', '', '', '{"preserved":1}')`);
    const scheduleWorkspaceDeletion = vi.fn(async (_node: string, _workspace: string) => true);
    const NODE_LIFECYCLE = {
      idFromName: (id: string) => id,
      get: () => ({ scheduleWorkspaceDeletion }),
    };
    await runNodeCleanupSweep({ ...makeEnv(), NODE_LIFECYCLE } as unknown as Env);
    const asked = scheduleWorkspaceDeletion.mock.calls.map(([node, workspace]) => [
      node,
      workspace,
    ]);
    expect(asked).toEqual([['byo-busy', 'ws-saved']]);
  });
});
