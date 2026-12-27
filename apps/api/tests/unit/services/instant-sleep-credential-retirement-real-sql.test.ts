/**
 * A committed sleep retires an Instant runtime's callback credentials, on a real SQLite
 * engine with really signed RS256 tokens verified by the production verifier.
 *
 * Every snapshot sleep writer commits through `markSessionSnapshotSleepingWithConfig`
 * (the container's own idle sleep, the scheduled and fallback sleeps, startup sleep through
 * `completeSleepTeardown`, and lifecycle repair), so the cases drive its two public entry
 * points: `finalizeSessionSnapshotSleeping` with and without a verified generation (the
 * receipt and plain batch paths) and `markSessionSnapshotSleeping` (repair). The one writer
 * that is not a snapshot grant, a wake that lost its authority, is driven through
 * `persistRuntimeSleepingAfterRevokedWake`. Wake goes through the real `persistRuntimeRecovering`.
 *
 * The vertical slice through the container DO and the sleep sweep is
 * `tests/integration/instant-idle-sleep-wake.test.ts`.
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import {
  loadRuntimeRecoveryContext,
  persistRuntimeRecovering,
} from '../../../src/durable-objects/vm-agent-container-recovery';
import { persistRuntimeSleepingAfterRevokedWake } from '../../../src/durable-objects/vm-agent-container-runtime';
import type { Env } from '../../../src/env';
import { AppError } from '../../../src/middleware/error';
import {
  signCallbackToken,
  signNodeCallbackToken,
  verifyCallbackToken,
} from '../../../src/services/jwt';
import { verifyNodeCallbackAuth } from '../../../src/services/node-callback-auth';
import {
  finalizeSessionSnapshotSleeping,
  markSessionSnapshotSleeping,
} from '../../../src/services/session-snapshot-sleep-lifecycle';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const BASE_DOMAIN = 'example.test';
const USER = 'user-1';
const NODE = 'node-1';
const WS = 'ws-1';
const CHAT = 'chat-1';
const CLAIM = 'claim-1';
const GENERATION = 'snapshot-generation-1';

let keys: { privateKey: string; publicKey: string };
let sqlite: Database.Database;
let env: Env;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  keys = {
    privateKey: await exportPKCS8(pair.privateKey),
    publicKey: await exportSPKI(pair.publicKey),
  };
});

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema as unknown as Record<string, unknown>);
  env = {
    DATABASE: createSqliteD1(sqlite),
    BASE_DOMAIN,
    JWT_PRIVATE_KEY: keys.privateKey,
    JWT_PUBLIC_KEY: keys.publicKey,
  } as unknown as Env;
});

afterEach(() => sqlite.close());

function seed(options: {
  runtime: string;
  nodeClass?: string;
  workspaceGeneration?: string | null;
  nodeGeneration?: string | null;
}): void {
  sqlite
    .prepare(
      `INSERT INTO nodes (id, user_id, name, status, runtime, node_class, runtime_incarnation_id, callback_generation)
       VALUES (?, ?, 'node', 'running', ?, ?, 'incarnation-1', ?)`
    )
    .run(
      NODE,
      USER,
      options.runtime,
      options.nodeClass ?? 'managed',
      options.nodeGeneration ?? null
    );
  sqlite
    .prepare(
      `INSERT INTO workspaces (id, user_id, node_id, project_id, chat_session_id, name, status, callback_generation)
       VALUES (?, ?, ?, 'project-1', ?, 'ws', 'running', ?)`
    )
    .run(WS, USER, NODE, CHAT, options.workspaceGeneration ?? null);
  sqlite
    .prepare(
      `INSERT INTO agent_sessions (id, workspace_id, user_id, status, agent_type)
       VALUES ('agent-1', ?, ?, 'running', 'claude-code')`
    )
    .run(WS, USER);
  sqlite
    .prepare(
      `INSERT INTO session_snapshots
         (id, project_id, workspace_id, node_id, user_id, chat_session_id, runtime, status,
          degradation, manifest_r2_key, expires_at, snapshot_generation, sleep_status,
          sleep_claim_id, sleep_claimed_at, created_at, updated_at)
       VALUES ('snapshot-1', 'project-1', ?, ?, ?, ?, ?, 'available', 'none', 'manifest.json',
               '2099-01-01T00:00:00.000Z', ?, 'stopping', ?, '2026-12-27T00:00:00.000Z',
               '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z')`
    )
    .run(WS, NODE, USER, CHAT, options.runtime, GENERATION, CLAIM);
}

/** The next sleep attempt claims the snapshot again (what `claimSessionSnapshotSleep` leaves). */
function claimNextSleep(claim: string): void {
  sqlite
    .prepare(
      `UPDATE session_snapshots
          SET sleep_status = 'stopping', sleep_claim_id = ?, sleeping_at = NULL
        WHERE chat_session_id = ?`
    )
    .run(claim, CHAT);
}

function generations(): { node: string | null; workspace: string | null } {
  return sqlite
    .prepare(
      `SELECT n.callback_generation AS node, w.callback_generation AS workspace
         FROM workspaces w JOIN nodes n ON n.id = w.node_id WHERE w.id = ?`
    )
    .get(WS) as { node: string | null; workspace: string | null };
}

function snapshotSleepStatus(): string | null {
  return (
    sqlite
      .prepare('SELECT sleep_status FROM session_snapshots WHERE chat_session_id = ?')
      .get(CHAT) as {
      sleep_status: string | null;
    }
  ).sleep_status;
}

/** Status a node route answers: every node callback route authenticates through this. */
async function nodeRouteStatus(token: string): Promise<number> {
  const app = new Hono<{ Bindings: Env }>();
  app.post('/api/nodes/:id/heartbeat', async (c) => {
    await verifyNodeCallbackAuth(c, c.req.param('id'));
    return c.json({ ok: true });
  });
  app.onError((err, c) =>
    err instanceof AppError ? c.json(err.toJSON(), err.statusCode as 401) : c.text('boom', 500)
  );
  const response = await app.request(
    `/api/nodes/${NODE}/heartbeat`,
    { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
    env
  );
  return response.status;
}

/** The generation check every workspace callback sink inherits from `verifyCallbackToken`. */
async function workspaceVerdict(token: string): Promise<number> {
  try {
    await verifyCallbackToken(token, env, { expectedScope: 'workspace' });
    return 200;
  } catch (err) {
    if (err instanceof AppError) return err.statusCode;
    throw err;
  }
}

async function mintFor(current: { node: string | null; workspace: string | null }) {
  return {
    node: await signNodeCallbackToken(NODE, env, { callbackGeneration: current.node }),
    workspace: await signCallbackToken(WS, env, { callbackGeneration: current.workspace }),
  };
}

async function finalizeVerifiedSleep(claim = CLAIM): Promise<boolean> {
  return finalizeSessionSnapshotSleeping(
    drizzle(env.DATABASE, { schema }),
    env,
    CHAT,
    claim,
    new Date(),
    { expectedGeneration: GENERATION }
  );
}

async function wake(): Promise<{ node: string | null; workspace: string | null }> {
  const context = await loadRuntimeRecoveryContext(env, { workspaceId: WS });
  expect(context).not.toBeNull();
  const persisted = await persistRuntimeRecovering(env, {
    nodeId: NODE,
    workspaceId: WS,
    userId: USER,
    projectId: 'project-1',
    chatSessionId: CHAT,
    agentSessionId: 'agent-1',
    runtimeIncarnationId: context!.runtimeIncarnationId,
  });
  expect(persisted).not.toBeNull();
  return generations();
}

const SLEEP_COMMITS = [
  ['a verified full sleep (receipt batch)', () => finalizeVerifiedSleep()],
  [
    'a sleep without a verified generation (plain batch)',
    () => finalizeSessionSnapshotSleeping(drizzle(env.DATABASE, { schema }), env, CHAT, CLAIM),
  ],
  [
    'lifecycle repair',
    () =>
      markSessionSnapshotSleeping(
        drizzle(env.DATABASE, { schema }),
        env,
        CHAT,
        new Date(),
        GENERATION
      ),
  ],
  [
    'lifecycle repair without env',
    () => markSessionSnapshotSleeping(drizzle(env.DATABASE, { schema }), CHAT, new Date()),
  ],
] as const;

describe('a committed sleep retires an Instant runtime credentials', () => {
  it.each(SLEEP_COMMITS)(
    'refuses first-launch credentials on node and workspace routes after %s',
    async (_name, commit) => {
      seed({ runtime: 'cf-container' });
      const firstLaunch = await mintFor(generations());
      // Liveness: the first-launch (claimless) credentials work while the runtime runs.
      expect(await nodeRouteStatus(firstLaunch.node)).toBe(200);
      expect(await workspaceVerdict(firstLaunch.workspace)).toBe(200);

      expect(await commit()).toBe(true);

      expect(snapshotSleepStatus()).toBe('sleeping');
      const asleep = generations();
      expect(asleep.node).toEqual(expect.any(String));
      expect(asleep.workspace).toBe(asleep.node);
      expect(await nodeRouteStatus(firstLaunch.node)).toBe(401);
      expect(await workspaceVerdict(firstLaunch.workspace)).toBe(401);
    }
  );

  it('refuses a woken runtime credentials after its own sleep, through two sleep/wake cycles', async () => {
    seed({ runtime: 'cf-container' });
    const firstLaunch = await mintFor(generations());
    const seen = new Set<string | null>([null]);

    for (const claim of [CLAIM, 'claim-2']) {
      claimNextSleep(claim);
      const beforeSleep = await mintFor(generations());
      expect(await nodeRouteStatus(beforeSleep.node)).toBe(200);
      expect(await finalizeVerifiedSleep(claim)).toBe(true);
      const asleep = generations();
      expect(seen.has(asleep.node)).toBe(false);
      seen.add(asleep.node);
      expect(await nodeRouteStatus(beforeSleep.node)).toBe(401);

      const woken = await wake();
      expect(seen.has(woken.node)).toBe(false);
      seen.add(woken.node);
      const afterWake = await mintFor(woken);
      // The woken runtime's credentials work; every earlier runtime's stay refused.
      expect(await nodeRouteStatus(afterWake.node)).toBe(200);
      expect(await workspaceVerdict(afterWake.workspace)).toBe(200);
      expect(await nodeRouteStatus(beforeSleep.node)).toBe(401);
      expect(await workspaceVerdict(beforeSleep.workspace)).toBe(401);
      expect(await nodeRouteStatus(firstLaunch.node)).toBe(401);
    }
  });

  it('leaves the running container credentials working when the sleep does not commit', async () => {
    seed({ runtime: 'cf-container', nodeGeneration: 'gen-live', workspaceGeneration: 'gen-live' });
    const live = await mintFor(generations());
    // A stale claim: the grant does not apply, as when the sleep returned retry or aborted
    // and another attempt now owns the snapshot.
    expect(await finalizeVerifiedSleep('claim-of-an-aborted-attempt')).toBe(false);

    expect(snapshotSleepStatus()).toBe('stopping');
    expect(generations()).toEqual({ node: 'gen-live', workspace: 'gen-live' });
    expect(await nodeRouteStatus(live.node)).toBe(200);
    expect(await workspaceVerdict(live.workspace)).toBe(200);
  });

  it('does not rotate when the sleep grant matched an earlier sleep, not this one', async () => {
    seed({ runtime: 'cf-container', nodeGeneration: 'gen-live', workspaceGeneration: 'gen-live' });
    // Already asleep from an earlier commit; a late duplicate grant finds no stopping claim.
    expect(await finalizeVerifiedSleep()).toBe(true);
    const asleep = generations();
    expect(await finalizeVerifiedSleep()).toBe(false);
    expect(generations()).toEqual(asleep);
  });

  it.each([
    ['a rented VM', 'vm', 'managed'],
    ['an own machine', 'vm', 'user-owned'],
    ['an unknown runtime', 'lite', 'managed'],
  ])('leaves %s node and workspace generations untouched', async (_name, runtime, nodeClass) => {
    seed({ runtime, nodeClass, nodeGeneration: 'gen-host', workspaceGeneration: 'gen-ws' });
    const live = await mintFor(generations());

    expect(await finalizeVerifiedSleep()).toBe(true);

    // Liveness: the sleep itself committed.
    expect(snapshotSleepStatus()).toBe('sleeping');
    expect(generations()).toEqual({ node: 'gen-host', workspace: 'gen-ws' });
    expect(await nodeRouteStatus(live.node)).toBe(200);
  });

  it('does not rotate a workspace that moved off the snapshot node', async () => {
    seed({ runtime: 'cf-container', nodeGeneration: 'gen-live', workspaceGeneration: 'gen-ws' });
    sqlite
      .prepare(
        `INSERT INTO nodes (id, user_id, name, status, runtime, callback_generation)
         VALUES ('node-2', ?, 'other', 'running', 'cf-container', 'gen-other')`
      )
      .run(USER);
    sqlite.prepare(`UPDATE workspaces SET node_id = 'node-2' WHERE id = ?`).run(WS);

    expect(await finalizeVerifiedSleep()).toBe(true);

    expect(
      sqlite.prepare('SELECT callback_generation AS g FROM workspaces WHERE id = ?').get(WS)
    ).toEqual({ g: 'gen-ws' });
    expect(
      sqlite.prepare(`SELECT callback_generation AS g FROM nodes WHERE id = 'node-2'`).get()
    ).toEqual({ g: 'gen-other' });
    // The snapshot's own (now empty) container node is still retired.
    expect(
      sqlite.prepare('SELECT callback_generation AS g FROM nodes WHERE id = ?').get(NODE)
    ).not.toEqual({ g: 'gen-live' });
  });
});

describe('a wake that lost its authority retires the credentials it minted', () => {
  it('rotates an Instant runtime and refuses the woken credentials', async () => {
    seed({ runtime: 'cf-container' });
    const woken = await wake();
    const minted = await mintFor(woken);
    expect(await nodeRouteStatus(minted.node)).toBe(200);

    await persistRuntimeSleepingAfterRevokedWake(env, { nodeId: NODE, workspaceId: WS });

    const asleep = generations();
    expect(asleep.node).not.toBe(woken.node);
    expect(asleep.workspace).not.toBe(woken.workspace);
    expect(await nodeRouteStatus(minted.node)).toBe(401);
    expect(await workspaceVerdict(minted.workspace)).toBe(401);
  });

  it('neither revives nor rotates a runtime another owner already stopped', async () => {
    seed({ runtime: 'cf-container', nodeGeneration: 'gen-live', workspaceGeneration: 'gen-live' });
    sqlite.prepare(`UPDATE workspaces SET status = 'stopped' WHERE id = ?`).run(WS);

    await persistRuntimeSleepingAfterRevokedWake(env, { nodeId: NODE, workspaceId: WS });

    expect(generations()).toEqual({ node: 'gen-live', workspace: 'gen-live' });
    expect(sqlite.prepare('SELECT status FROM workspaces WHERE id = ?').get(WS)).toEqual({
      status: 'stopped',
    });
  });

  it('leaves a VM runtime generation untouched', async () => {
    seed({ runtime: 'vm', nodeGeneration: 'gen-host', workspaceGeneration: 'gen-ws' });

    await persistRuntimeSleepingAfterRevokedWake(env, { nodeId: NODE, workspaceId: WS });

    // Liveness: the compensation itself applied.
    expect(sqlite.prepare('SELECT status FROM workspaces WHERE id = ?').get(WS)).toEqual({
      status: 'sleeping',
    });
    expect(generations()).toEqual({ node: 'gen-host', workspace: 'gen-ws' });
  });
});
