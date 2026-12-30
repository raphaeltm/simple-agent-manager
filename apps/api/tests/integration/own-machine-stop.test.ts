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
import { NodeAgentHttpError } from '../../src/services/node-agent';
import { loadRecoveryContext } from '../../src/services/session-recovery-context';
import { SessionSleepError } from '../../src/services/session-sleep-errors';
import { SessionSleepRuntimeChangedError } from '../../src/services/session-sleep-runtime-identity';
import { claimSessionSnapshotRecovery } from '../../src/services/session-snapshot-recovery-lifecycle';
import { loadWorkspaceDeletionSnapshot } from '../../src/services/workspace-deletion';
import { automaticDeletionPreservationExpiresAt } from '../../src/services/workspace-deletion-preservation';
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

const DELETE_HINT = 'To end it on your machine without keeping it, delete its workspace.';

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
    createSchemaTables(sqlite, [schema.users, schema.projectDataSessionLocations]);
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
    // ...and the gate that authorizes a wake accepts it (rule 58: the claim, not just the context).
    await expect(
      claimSessionSnapshotRecovery(db, env, {
        chatSessionId: 'chat-1',
        userId: 'user-1',
        taskId: 'wake-task-1',
      })
    ).resolves.toMatchObject({ status: 'claimed' });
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

  it('leaves a save the deletion queue accepts, so the machine frees the slot keeping the files', async () => {
    ownMachine();
    sqlite
      .prepare("UPDATE nodes SET runtime_incarnation_id = 'incarnation-1' WHERE id = 'node-1'")
      .run();
    // The fixture fakes the capture; record the cleanup identity the machine's prepare step writes
    // for the exact workspace, node incarnation and generation being saved. `preserved` is left to
    // the control plane's own sleep completion.
    const capture = mocks.hibernateAgentSessionOnNode.getMockImplementation();
    mocks.hibernateAgentSessionOnNode.mockImplementation(async (...args: unknown[]) => {
      const result = await capture?.(...args);
      const workspace = row(
        "SELECT eviction_generation FROM workspaces WHERE id = 'workspace-1'"
      ) as { eviction_generation: string | null };
      sqlite
        .prepare('UPDATE session_snapshots SET cleanup_identity_json = ? WHERE chat_session_id = ?')
        .run(
          JSON.stringify({
            snapshotGeneration: 'generation-final-chat-1',
            workspaceId: 'workspace-1',
            nodeId: 'node-1',
            userId: 'user-1',
            nodeRuntimeIncarnationId: 'incarnation-1',
            workspaceGeneration: workspace.eviction_generation ?? '',
          }),
          'chat-1'
        );
      return result;
    });

    const response = await stop();
    await Promise.all(background);
    expect(response.status).toBe(200);

    const expected = await loadWorkspaceDeletionSnapshot(env.DATABASE, 'workspace-1');
    await expect(automaticDeletionPreservationExpiresAt(env, expected)).resolves.toEqual(
      expect.any(String)
    );
  });

  it('refuses a workspace with no chat through the real ownership check, with a 409', async () => {
    ownMachine();
    // The real `loadSleepWorkspace` throws on a workspace with no chat; nothing here builds the
    // error, so a rewording of that message turns this red instead of becoming a 500.
    sqlite.prepare("UPDATE workspaces SET chat_session_id = NULL WHERE id = 'workspace-1'").run();
    const response = await stop();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'CONFLICT',
      message: `This workspace has no chat to keep. ${DELETE_HINT}`,
    });
    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(row("SELECT status FROM workspaces WHERE id = 'workspace-1'")).toEqual({
      status: 'running',
    });
  });

  it('sleeps a chat in recovery too', async () => {
    ownMachine();
    sqlite.prepare("UPDATE workspaces SET status = 'recovery' WHERE id = 'workspace-1'").run();
    const response = await stop();
    await Promise.all(background);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'sleeping' });
  });

  it('refuses while the machine is not healthy, before any save or stop', async () => {
    ownMachine();
    sqlite.prepare("UPDATE nodes SET health_status = 'unhealthy' WHERE id = 'node-1'").run();
    const response = await stop();
    expect(response.status).toBe(400);
    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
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

  const ALREADY_STOPPED =
    'This chat is already stopped. To end it on your machine, delete its workspace.';
  it.each([
    ['creating', `This chat is still starting, so SAM has nothing to keep yet. ${DELETE_HINT}`],
    ['error', `This chat's workspace failed, so SAM has nothing to keep. ${DELETE_HINT}`],
    ['stopping', ALREADY_STOPPED],
    ['stopped', ALREADY_STOPPED],
  ])('refuses a %s chat with what to do instead and no node call', async (status, message) => {
    ownMachine();
    sqlite.prepare('UPDATE workspaces SET status = ? WHERE id = ?').run(status, 'workspace-1');
    const response = await stop();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'CONFLICT', message });
    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
  });

  // The fixture rethrows the NodeLifecycle RPC rejection the way workerd does
  // (`asWorkersRpcRejection`), so a mapping that relies on an error name that RPC drops fails here.
  it('says so when the agent does not answer the pause, as an offline machine does, with a 503', async () => {
    ownMachine();
    // `cancelAgentSessionOnNode` reports a timeout or network failure as status 500.
    mocks.cancelAgentSession.mockResolvedValue({ success: false, status: 500 });
    const response = await stop();

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: 'SERVICE_UNAVAILABLE',
      message: `The agent on your machine did not answer when SAM asked it to pause, so SAM could not save the chat. Check that the machine is online and try again. ${DELETE_HINT}`,
    });
    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(row("SELECT status FROM workspaces WHERE id = 'workspace-1'")).toEqual({
      status: 'running',
    });
  });

  it('says the agent refused when it answers the pause with a client error, with a 409', async () => {
    ownMachine();
    mocks.cancelAgentSession.mockResolvedValue({ success: false, status: 403 });
    const response = await stop();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'CONFLICT',
      message: `The agent on your machine refused SAM's request to pause it (HTTP 403), so SAM could not save the chat. ${DELETE_HINT}`,
    });
    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
  });

  it('refuses with a 409 when another stop or delete changed the chat during the save', async () => {
    ownMachine();
    mocks.hibernateAgentSessionOnNode.mockRejectedValue(new SessionSleepRuntimeChangedError());
    const response = await stop();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'CONFLICT',
      message: `The chat changed while SAM was saving it. Reload the page to see its state. ${DELETE_HINT}`,
    });
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
  });

  it.each([
    [
      'cannot be reached',
      () => new NodeAgentHttpError(530, 'origin unreachable'),
      503,
      'SERVICE_UNAVAILABLE',
      'SAM could not reach your machine to save the chat. Check that it is online and try again.',
    ],
    [
      'no longer has the workspace',
      () => new NodeAgentHttpError(404, 'workspace not found'),
      409,
      'CONFLICT',
      "Your machine no longer has this chat's workspace, so SAM could not save it.",
    ],
    [
      'is busy with the workspace',
      () => new NodeAgentHttpError(409, 'workspace lifecycle locked'),
      409,
      'CONFLICT',
      'Your machine is busy with this chat right now, so SAM could not save it. Try again shortly.',
    ],
    [
      'refuses the save',
      () => new NodeAgentHttpError(403, 'forbidden'),
      409,
      'CONFLICT',
      'Your machine refused to save the chat (HTTP 403).',
    ],
  ])(
    'says so when the machine %s during the save',
    async (_case, makeError, status, code, text) => {
      ownMachine();
      mocks.hibernateAgentSessionOnNode.mockRejectedValue(makeError());
      const response = await stop();

      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({
        error: code,
        message: `${text} ${DELETE_HINT}`,
      });
      expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    }
  );

  /** The real save request (hibernate) down to its fetch; only the network under it is faked. */
  async function realSaveRequest() {
    const agent = await vi.importActual<typeof import('../../src/services/node-agent')>(
      '../../src/services/node-agent'
    );
    const snapshots = await vi.importActual<
      typeof import('../../src/services/node-agent-session-snapshots')
    >('../../src/services/node-agent-session-snapshots');
    mocks.nodeAgentRequest.mockImplementation(agent.nodeAgentRequest);
    mocks.hibernateAgentSessionOnNode.mockImplementation(snapshots.hibernateAgentSessionOnNode);
  }

  it.each([
    ['a network failure', () => new TypeError('fetch failed')],
    [
      'an aborted request',
      () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }),
    ],
  ])(
    'says it could not reach the machine when the save request after the pause gets %s, with a 503',
    async (_case, makeError) => {
      ownMachine();
      await realSaveRequest();
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(makeError());
      const response = await stop();

      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error: 'SERVICE_UNAVAILABLE',
        message: `SAM could not reach your machine to save the chat. Check that it is online and try again. ${DELETE_HINT}`,
      });
      // The pause was answered; the save request that followed it is what failed.
      expect(mocks.cancelAgentSession).toHaveBeenCalled();
      expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(
        '/workspaces/workspace-1/agent-sessions/'
      );
      expect(String(fetchSpy.mock.calls[0]?.[0])).toMatch(/\/hibernate$/);
      expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['a TypeError', () => new TypeError("Cannot read properties of undefined (reading 'size')")],
    ['an error that mentions "fetch failed"', () => new Error('storage read: fetch failed')],
  ])(
    'a step that is not the machine failing with %s stays a server error',
    async (_case, makeError) => {
      ownMachine();
      // The save itself succeeds; checking the saved files in storage fails.
      mocks.r2Head.mockRejectedValue(makeError());
      const response = await stop();

      expect(mocks.hibernateAgentSessionOnNode).toHaveBeenCalledOnce();
      expect(mocks.r2Head).toHaveBeenCalled();
      expect(response.status).toBe(500);
    }
  );

  it('says the chat is saved when only the machine-side stop failed, and leaves it for the sweep', async () => {
    ownMachine();
    mocks.stopWorkspaceOnNode.mockRejectedValue(new NodeAgentHttpError(502, 'bad gateway'));
    const response = await stop();

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: 'SERVICE_UNAVAILABLE',
      message:
        'SAM saved the chat but could not finish stopping it on your machine. SAM keeps trying; the chat shows as sleeping once it is done.',
    });
    expect(mocks.hibernateAgentSessionOnNode).toHaveBeenCalledTimes(1);
    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledOnce();
    expect(
      row("SELECT sleep_status FROM session_snapshots WHERE workspace_id = 'workspace-1'")
    ).toEqual({ sleep_status: 'stopping' });
  });

  it('unrelated sleep faults stay real server errors', async () => {
    ownMachine();
    mocks.hibernateAgentSessionOnNode.mockRejectedValue(new Error('disk on fire'));
    const response = await stop();
    expect(response.status).toBe(500);
  });
});
