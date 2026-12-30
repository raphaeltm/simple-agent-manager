/**
 * Stop on a person's own machine ends the chat by sleeping it.
 *
 * Real combined app, real SQL and the real NodeLifecycle sleep; only the node agent, ProjectData
 * and the deletion queue are faked (`tests/helpers/session-sleep-fixture.ts`). The node class is
 * the row's own `node_class`, never a flag handed to the route.
 */
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { loadRecoveryContext } from '../../src/services/session-recovery-context';
import { SessionSleepError } from '../../src/services/session-sleep-errors';
import { createSchemaTables } from '../helpers/sqlite-d1';

const {
  sleepBoundaryMocks: mocks,
  createSessionSleepFixture,
  SLEEP_START: START,
} = await vi.hoisted(() => import('../helpers/session-sleep-fixture'));

vi.mock('../../src/middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/middleware/auth')>()),
  getUserId: () => 'user-1',
  requireAuth: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requireApproved: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('@cloudflare/sandbox', () => ({ Sandbox: class {} }));
vi.mock('../../src/services/jwt', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/jwt')>()),
  signNodeManagementToken: vi.fn(async () => ({ token: 'fixture-management-token' })),
}));
vi.mock('../../src/services/workspace-callback-token-binding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/workspace-callback-token-binding')>()),
  mintWorkspaceCallbackTokenForNodeDelivery: vi.fn(async () => null),
}));

const { app } = await import('../../src/index');

const DELETE_HINT = 'To end it on your machine without keeping it, delete the chat.';

describe('POST /api/workspaces/:id/stop on an own machine', () => {
  let fixture: ReturnType<typeof createSessionSleepFixture>;
  let sqlite: Database.Database;
  let env: Env;
  let background: Promise<unknown>[];

  beforeEach(() => {
    fixture = createSessionSleepFixture('in_progress', () => ({
      activity: 'idle',
      activityAt: START.getTime() - 60_000,
    }));
    ({ sqlite, env } = fixture);
    Object.assign(env, {
      BASE_DOMAIN: 'example.test',
      NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS: '5000',
    });
    createSchemaTables(sqlite, [schema.users]);
    sqlite
      .prepare(
        "INSERT INTO users (id, email, status) VALUES ('user-1', 'u@example.test', 'active')"
      )
      .run();
    sqlite.prepare("UPDATE projects SET user_id = 'user-1' WHERE id = 'project-1'").run();
    mocks.recordActivityEvent.mockResolvedValue(undefined);
    background = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fixture.dispose();
  });

  function ownMachine() {
    sqlite.prepare("UPDATE nodes SET node_class = 'user-owned' WHERE id = 'node-1'").run();
  }

  function stop() {
    return app.request(
      'https://api.example.test/api/workspaces/workspace-1/stop',
      { method: 'POST' },
      env,
      {
        waitUntil: (promise: Promise<unknown>) => background.push(promise.catch(() => undefined)),
        passThroughOnException: vi.fn(),
        props: {},
      }
    );
  }

  function row(sql: string) {
    return sqlite.prepare(sql).get() as Record<string, unknown> | undefined;
  }

  it('sleeps the chat: save taken, node stop, slot release queued, chat can wake', async () => {
    ownMachine();
    const response = await stop();
    await Promise.all(background);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'sleeping',
      workspaceId: 'workspace-1',
      chatSessionId: 'chat-1',
      snapshotExpiresAt: expect.any(String),
    });
    expect(mocks.hibernateAgentSessionOnNode).toHaveBeenCalledOnce();
    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledOnce();
    expect(row("SELECT status FROM workspaces WHERE id = 'workspace-1'")).toEqual({
      status: 'sleeping',
    });
    expect(row("SELECT status FROM agent_sessions WHERE id = 'agent-1'")).toEqual({
      status: 'sleeping',
    });
    // The automatic (files-kept) deletion that makes the machine end every process of the chat and
    // free its slot is queued now, as for any sleeping chat (`scheduleSleepingWorkspaceDeletion`).
    expect(mocks.scheduleWorkspaceDeletion).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'user-1',
      { retryAfterMs: 0 }
    );
    // No dead end: the resumer's precondition holds, so a later prompt wakes the chat.
    const db = drizzle(env.DATABASE, { schema });
    await expect(loadRecoveryContext(db, 'project-1', 'chat-1')).resolves.toMatchObject({
      workspace: { id: 'workspace-1' },
      snapshot: { chatSessionId: 'chat-1' },
    });
    expect(mocks.recordActivityEvent).toHaveBeenCalledWith(
      env,
      'project-1',
      'workspace.stopped',
      'user',
      'user-1',
      'workspace-1',
      null,
      null,
      null
    );
  });

  it('managed VM control: keeps the plain stop and takes no save', async () => {
    const response = await stop();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'stopping' });
    await Promise.all(background);

    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      env,
      'user-1',
      expect.objectContaining({ expectedEvictionGeneration: expect.any(String) })
    );
    expect(
      row("SELECT sleeping_at FROM session_snapshots WHERE chat_session_id = 'chat-1'")
    ).toEqual({ sleeping_at: null });
  });

  it('refuses a chat with no agent session, says to delete it, and leaves it running', async () => {
    ownMachine();
    sqlite.prepare("UPDATE agent_sessions SET status = 'stopped' WHERE id = 'agent-1'").run();
    const response = await stop();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'CONFLICT',
      message: `This chat has no agent session to save, so it cannot be stopped and kept. ${DELETE_HINT}`,
    });
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(row("SELECT status FROM workspaces WHERE id = 'workspace-1'")).toEqual({
      status: 'running',
    });
  });

  it('refuses a hung save with the retry text and the delete hint, never "stopped"', async () => {
    ownMachine();
    mocks.hibernateAgentSessionOnNode.mockRejectedValue(
      new SessionSleepError('hibernate_timeout', 'Timed out waiting for the agent')
    );
    const response = await stop();

    expect(response.status).toBe(409);
    const body = (await response.json()) as { message: string };
    expect(body.message.endsWith(DELETE_HINT)).toBe(true);
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(row("SELECT status FROM workspaces WHERE id = 'workspace-1'")).not.toEqual({
      status: 'stopped',
    });
  });

  it.each(['creating', 'stopped', 'error'])(
    'refuses a %s chat with the delete hint and no node call',
    async (status) => {
      ownMachine();
      sqlite.prepare('UPDATE workspaces SET status = ? WHERE id = ?').run(status, 'workspace-1');
      const response = await stop();

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: 'CONFLICT',
        message: `This chat is ${status}, so SAM has nothing to keep. ${DELETE_HINT}`,
      });
      expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
      expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    }
  );
});
