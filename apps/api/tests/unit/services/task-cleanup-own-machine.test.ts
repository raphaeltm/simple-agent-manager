/**
 * `cleanupTaskRun` on a person's own machine ends a running workspace by sleeping it, because a
 * node stop there leaves the chat's processes and slot behind (`services/own-machine-workspace-stop.ts`).
 *
 * Real SQLite and the real sleep queue (`queueWorkspaceSessionSleep`); only the node agent, the
 * deletion queue and the explicit sleep RPC are faked. The node class comes from the node row.
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const mocks = vi.hoisted(() => ({
  stopWorkspaceOnNode: vi.fn(),
  stopNodeResources: vi.fn(),
  scheduleWorkspaceDeletion: vi.fn(),
  sleepWorkspaceSessionForRequest: vi.fn(),
}));

vi.mock('../../../src/services/node-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/node-agent')>()),
  stopWorkspaceOnNode: (...args: unknown[]) => mocks.stopWorkspaceOnNode(...args),
}));
vi.mock('../../../src/services/nodes', () => ({
  stopNodeResources: (...args: unknown[]) => mocks.stopNodeResources(...args),
}));
vi.mock('../../../src/services/session-sleep-request', () => ({
  sleepWorkspaceSessionForRequest: (...args: unknown[]) =>
    mocks.sleepWorkspaceSessionForRequest(...args),
}));

import { cleanupTaskRun } from '../../../src/services/task-runner';

let sqlite: Database.Database;
let env: Env;

async function seed(nodeClass: 'user-owned' | 'managed', agentSessionStatus = 'running') {
  const db = drizzle(env.DATABASE, { schema });
  await db
    .insert(schema.projects)
    .values({ id: 'project-1' } as typeof schema.projects.$inferInsert);
  await db.insert(schema.nodes).values({
    id: 'node-1',
    userId: 'user-1',
    name: 'node',
    status: 'running',
    runtime: 'vm',
    nodeClass,
  } as typeof schema.nodes.$inferInsert);
  await db.insert(schema.workspaces).values({
    id: 'ws-1',
    nodeId: 'node-1',
    projectId: 'project-1',
    userId: 'user-1',
    chatSessionId: 'chat-1',
    name: 'ws',
    repository: 'org/repo',
    vmSize: 'small',
    vmLocation: 'nbg1',
    status: 'running',
  } as typeof schema.workspaces.$inferInsert);
  await db.insert(schema.agentSessions).values({
    id: 'agent-1',
    workspaceId: 'ws-1',
    userId: 'user-1',
    status: agentSessionStatus,
    agentType: 'claude-code',
  } as typeof schema.agentSessions.$inferInsert);
  await db.insert(schema.tasks).values({
    id: 'task-1',
    projectId: 'project-1',
    userId: 'user-1',
    workspaceId: 'ws-1',
    title: 'Task',
    status: 'cancelled',
  } as typeof schema.tasks.$inferInsert);
}

function row(sql: string) {
  return sqlite.prepare(sql).get() as Record<string, unknown> | undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stopWorkspaceOnNode.mockResolvedValue(undefined);
  mocks.scheduleWorkspaceDeletion.mockResolvedValue(undefined);
  mocks.sleepWorkspaceSessionForRequest.mockResolvedValue({
    status: 'sleeping',
    workspaceId: 'ws-1',
    chatSessionId: 'chat-1',
    snapshotExpiresAt: '2099-01-01T00:00:00.000Z',
  });
  sqlite = new Database(':memory:');
  createSchemaTables(sqlite, [
    schema.projects,
    schema.nodes,
    schema.capacityPools,
    schema.capacityPoolCandidates,
    schema.workspaces,
    schema.tasks,
    schema.agentSessions,
    schema.sessionSnapshots,
    schema.computeUsage,
  ]);
  sqlite.exec(
    'CREATE UNIQUE INDEX idx_session_snapshots_chat_session_id ON session_snapshots(chat_session_id)'
  );
  env = {
    DATABASE: createSqliteD1(sqlite),
    TASK_RUN_CLEANUP_DELAY_MS: '0',
    NODE_LIFECYCLE: {
      idFromName: (id: string) => id,
      get: () => ({ scheduleWorkspaceDeletion: mocks.scheduleWorkspaceDeletion }),
    },
  } as unknown as Env;
});

afterEach(() => {
  sqlite.close();
});

describe('cleanupTaskRun on an own machine', () => {
  it('queues a sleep instead of a node stop that would leave the processes running', async () => {
    await seed('user-owned');
    await cleanupTaskRun('task-1', env);

    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.scheduleWorkspaceDeletion).not.toHaveBeenCalled();
    expect(row("SELECT status FROM workspaces WHERE id = 'ws-1'")).toEqual({ status: 'running' });
    expect(
      row(
        "SELECT workspace_id, sleep_status, sleep_after FROM session_snapshots WHERE chat_session_id = 'chat-1'"
      )
    ).toMatchObject({ workspace_id: 'ws-1', sleep_after: expect.any(String) });
  });

  it('sleeps now when the stop must be acknowledged', async () => {
    await seed('user-owned');
    await cleanupTaskRun('task-1', env, undefined, undefined, { requireStopAcknowledgement: true });

    expect(mocks.sleepWorkspaceSessionForRequest).toHaveBeenCalledWith(env, {
      nodeId: 'node-1',
      workspaceId: 'ws-1',
      userId: 'user-1',
      reason: 'Task run cleanup on own machine',
    });
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
  });

  it('keeps the ordinary stop when there is no agent session to save', async () => {
    await seed('user-owned', 'stopped');
    await cleanupTaskRun('task-1', env);

    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledOnce();
    expect(row("SELECT status FROM workspaces WHERE id = 'ws-1'")).toEqual({ status: 'stopped' });
  });

  it('managed VM control: stops on the node and queues no sleep', async () => {
    await seed('managed');
    await cleanupTaskRun('task-1', env);

    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledOnce();
    expect(mocks.sleepWorkspaceSessionForRequest).not.toHaveBeenCalled();
    expect(row("SELECT status FROM workspaces WHERE id = 'ws-1'")).toEqual({ status: 'stopped' });
    expect(row('SELECT COUNT(*) AS n FROM session_snapshots')).toEqual({ n: 0 });
  });
});
