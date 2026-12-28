/**
 * The SAM MCP token exchange is safe to repeat.
 *
 * After a VM restart rotates the workspace's credential generation, the VM agent exchanges
 * each agent session's old MCP token at `POST /api/workspaces/:id/mcp-token/rotate`. If the
 * answer is lost, the agent repeats the same request. The repeat must return the same
 * replacement instead of a 404, and nothing else may get easier: the old token stays refused
 * for tool calls, and the repeat needs the token's own workspace and the current generation.
 *
 * Real Hono route, real RS256 JWTs, real SQLite engine. KV is an in-memory store that honours
 * `expirationTtl` against a test clock, can hold a write at a gate (controlled ordering), and
 * can serve one stale read (KV is eventually consistent).
 */
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { log } from '../../../src/lib/logger';
import { AppError } from '../../../src/middleware/error';
import { mcpTokenRotationRoutes } from '../../../src/routes/workspaces/mcp-token-rotation';
import {
  __resetAdminSettingsCacheForTest,
  updateAdminSettings,
} from '../../../src/services/admin-settings';
import { signCallbackToken } from '../../../src/services/jwt';
import { type McpTokenData, revokeMcpToken, storeMcpToken } from '../../../src/services/mcp-token';
import { validateActiveWorkspaceMcpToken } from '../../../src/services/mcp-token-lifecycle';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const USER_ID = 'user-replay';
const PROJECT_ID = 'project-replay';
const NODE_ID = 'node-replay';
const WORKSPACE_ID = 'workspace-replay';
const OTHER_WORKSPACE_ID = 'workspace-other';
const MCP_TOKEN_A = 'mcp-token-issued-to-generation-a';
const CREATED_AT = new Date(Date.now() - 60_000).toISOString();
const DEFAULT_WINDOW_SECONDS = 600;

let keys: { privateKey: string; publicKey: string };

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  keys = {
    privateKey: await exportPKCS8(pair.privateKey),
    publicKey: await exportSPKI(pair.publicKey),
  };
});

interface Gate {
  reached: Promise<void>;
  release: () => void;
}

/** In-memory KV with TTLs on a test clock, one-shot stale reads, and write gates. */
function testKv() {
  let nowSeconds = 0;
  const store = new Map<string, { value: string; expiresAt: number | null }>();
  const puts: Array<{ key: string; ttl: number | undefined }> = [];
  const staleReads = new Map<string, string>();
  const putGates = new Map<string, () => Promise<void>>();

  function live(key: string): string | null {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= nowSeconds) {
      store.delete(key);
      return null;
    }
    return entry.value;
  }

  const kv = {
    get: async (key: string, options?: { type?: string } | string) => {
      const stale = staleReads.get(key);
      if (stale !== undefined) staleReads.delete(key);
      const raw = stale ?? live(key);
      if (raw === null) return null;
      const type = typeof options === 'string' ? options : options?.type;
      return type === 'json' ? JSON.parse(raw) : raw;
    },
    put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
      const gate = putGates.get(key);
      if (gate) {
        putGates.delete(key);
        await gate();
      }
      puts.push({ key, ttl: options?.expirationTtl });
      store.set(key, {
        value,
        expiresAt: options?.expirationTtl ? nowSeconds + options.expirationTtl : null,
      });
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...store.keys()]
        .filter((k) => k.startsWith(prefix) && live(k) !== null)
        .map((name) => ({ name })),
      list_complete: true,
    }),
  } as unknown as KVNamespace;

  return {
    kv,
    puts,
    record(token: string): McpTokenData | null {
      const raw = live(`mcp:${token}`);
      return raw === null ? null : (JSON.parse(raw) as McpTokenData);
    },
    advance(seconds: number) {
      nowSeconds += seconds;
    },
    /** The next read of this key returns the given (older) value, as a lagging location would. */
    serveStaleOnce(key: string, value: string) {
      staleReads.set(key, value);
    },
    snapshot(key: string): string | null {
      return live(key);
    },
    /** Hold the next write to this key until the gate is released. */
    holdNextPut(key: string): Gate {
      let reached!: () => void;
      let release!: () => void;
      const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
      const releasePromise = new Promise<void>((resolve) => (release = resolve));
      putGates.set(key, async () => {
        reached();
        await releasePromise;
      });
      return { reached: reachedPromise, release };
    },
  };
}

describe('MCP token exchange replay — real SQL, real JWTs, controlled ordering', () => {
  let sqlite: Database.Database;
  let env: Env;
  let kv: ReturnType<typeof testKv>;
  let app: Hono<{ Bindings: Env }>;

  async function jwtFor(workspaceId: string, generation: string): Promise<string> {
    return signCallbackToken(workspaceId, env, { callbackGeneration: generation });
  }

  async function exchange(
    jwt: string,
    mcpToken: string,
    workspaceId = WORKSPACE_ID
  ): Promise<{ status: number; text: string; token: string | null }> {
    const response = await app.fetch(
      new Request(`https://api.test/api/workspaces/${workspaceId}/mcp-token/rotate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcpToken }),
      }),
      env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );
    const text = await response.text();
    let token: string | null = null;
    if (response.ok) token = (JSON.parse(text) as { token: string }).token;
    return { status: response.status, text, token };
  }

  function setGeneration(generation: string, workspaceId = WORKSPACE_ID): void {
    sqlite
      .prepare('UPDATE workspaces SET callback_generation = ? WHERE id = ?')
      .run(generation, workspaceId);
  }

  function insertWorkspace(id: string, generation: string): void {
    sqlite
      .prepare(
        `INSERT INTO workspaces
           (id, node_id, user_id, project_id, name, repository, branch, status, vm_size,
            vm_location, callback_generation)
         VALUES (?, ?, ?, ?, ?, 'example/repository', 'main', 'running', 'small', 'nbg1', ?)`
      )
      .run(id, NODE_ID, USER_ID, PROJECT_ID, `Workspace ${id}`, generation);
  }

  beforeEach(async () => {
    __resetAdminSettingsCacheForTest();
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema as unknown as Record<string, unknown>);
    sqlite.exec(
      // The admin settings revision/audit tables come from a migration, not the schema.
      `CREATE TABLE admin_settings_revision (singleton INTEGER PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, mutation_id TEXT NOT NULL DEFAULT '');
       INSERT INTO admin_settings_revision(singleton) VALUES (1);
       CREATE TABLE admin_settings_audit (id TEXT PRIMARY KEY, name TEXT NOT NULL, action TEXT NOT NULL, actor_user_id TEXT NOT NULL, created_at TEXT NOT NULL, revision INTEGER NOT NULL);`
    );
    kv = testKv();
    sqlite
      .prepare("INSERT INTO users (id, email, role, status) VALUES (?, ?, 'user', 'active')")
      .run(USER_ID, 'replay@example.test');
    sqlite
      .prepare("INSERT INTO projects (id, user_id, name, repo_provider) VALUES (?, ?, ?, 'github')")
      .run(PROJECT_ID, USER_ID, 'Replay project');
    sqlite
      .prepare(
        `INSERT INTO project_members (project_id, user_id, role, status) VALUES (?, ?, 'owner', 'active')`
      )
      .run(PROJECT_ID, USER_ID);
    sqlite
      .prepare(
        `INSERT INTO nodes
           (id, user_id, name, status, health_status, node_role, node_class, runtime,
            provider_instance_id, credential_source, last_heartbeat_at)
         VALUES (?, ?, 'Replay node', 'running', 'healthy', 'workspace', 'managed', 'vm',
                 'vm-1', 'user', ?)`
      )
      .run(NODE_ID, USER_ID, new Date().toISOString());
    // The restart already happened: the workspace runs generation B, the agent session still
    // holds the token issued to generation A.
    insertWorkspace(WORKSPACE_ID, 'generation-b');
    insertWorkspace(OTHER_WORKSPACE_ID, 'generation-o');
    env = {
      DATABASE: createSqliteD1(sqlite),
      BASE_DOMAIN: 'example.test',
      JWT_PRIVATE_KEY: keys.privateKey,
      JWT_PUBLIC_KEY: keys.publicKey,
      KV: kv.kv,
    } as unknown as Env;
    await storeMcpToken(kv.kv, MCP_TOKEN_A, {
      taskId: '',
      contextType: 'conversation',
      taskMode: 'conversation',
      projectId: PROJECT_ID,
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      chatSessionId: 'chat-replay',
      agentSessionId: 'agent-session-replay',
      callbackGeneration: 'generation-a',
      createdAt: CREATED_AT,
    });
    app = new Hono<{ Bindings: Env }>();
    app.onError((err, c) =>
      err instanceof AppError
        ? c.json(err.toJSON(), err.statusCode as never)
        : c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500)
    );
    app.route('/api/workspaces', mcpTokenRotationRoutes);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  it('a repeated exchange whose first answer was lost returns the same replacement', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const first = await exchange(jwtB, MCP_TOKEN_A);
    expect(first.status).toBe(200);
    // The first answer is lost; the agent repeats the identical request.
    const repeat = await exchange(jwtB, MCP_TOKEN_A);
    expect(repeat.status).toBe(200);
    expect(repeat.token).toBe(first.token);

    // The replacement works for tools, carries generation B and keeps the original lifetime.
    const replacement = await validateActiveWorkspaceMcpToken(env, first.token!);
    expect(replacement?.callbackGeneration).toBe('generation-b');
    expect(replacement?.createdAt).toBe(CREATED_AT);
    // The old key now holds a marker, kept for the default window.
    expect(kv.record(MCP_TOKEN_A)?.supersededBy?.successorToken).toBe(first.token);
    expect(kv.puts.filter((p) => p.key === `mcp:${MCP_TOKEN_A}`).at(-1)?.ttl).toBe(
      DEFAULT_WINDOW_SECONDS
    );
  });

  it('the replay window is the admin setting', async () => {
    await updateAdminSettings(env, {
      changes: [{ name: 'operations.mcpTokenExchangeReplayWindowSeconds', value: 120 }],
      actorUserId: USER_ID,
    });
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const first = await exchange(jwtB, MCP_TOKEN_A);
    expect(first.status).toBe(200);
    expect(kv.puts.filter((p) => p.key === `mcp:${MCP_TOKEN_A}`).at(-1)?.ttl).toBe(120);

    kv.advance(119);
    expect((await exchange(jwtB, MCP_TOKEN_A)).token).toBe(first.token);
    kv.advance(2);
    const expired = await exchange(jwtB, MCP_TOKEN_A);
    expect(expired.status).toBe(404);
    expect(expired.text).not.toContain(first.token!);
  });

  it('after the window the old token is refused and the refusal never names the replacement', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const first = await exchange(jwtB, MCP_TOKEN_A);
    kv.advance(DEFAULT_WINDOW_SECONDS + 1);
    const late = await exchange(jwtB, MCP_TOKEN_A);
    expect(late.status).toBe(404);
    expect(late.text).not.toContain(first.token!);
    // Control: the replacement itself still works.
    expect(await validateActiveWorkspaceMcpToken(env, first.token!)).not.toBeNull();
  });

  it('revoking the original at task end reaches the replacement after the replay window', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const first = await exchange(jwtB, MCP_TOKEN_A);
    expect(first.status).toBe(200);
    // The chain index outlives the marker: it lasts as long as the replacement can.
    const link = kv.puts.filter((p) => p.key === `mcp-chain:${MCP_TOKEN_A}:${first.token}`).at(-1);
    expect(link?.ttl).toBeGreaterThan(DEFAULT_WINDOW_SECONDS);
    expect(kv.snapshot(`mcp-root:${first.token}`)).toBe(MCP_TOKEN_A);
    kv.advance(DEFAULT_WINDOW_SECONDS + 1);
    expect(kv.record(MCP_TOKEN_A)).toBeNull();
    // Control: before revocation the replacement still works.
    expect(await validateActiveWorkspaceMcpToken(env, first.token!)).not.toBeNull();
    // Task-end cleanup revokes the token it recorded, which is the original.
    await revokeMcpToken(kv.kv, MCP_TOKEN_A);
    expect(kv.record(first.token!)).toBeNull();
    expect(await validateActiveWorkspaceMcpToken(env, first.token!)).toBeNull();
  });

  it('a tool call with the old token during the exchange is refused, and the marker survives it', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    // Hold the exchange at the write that turns the old record into a marker.
    const gate = kv.holdNextPut(`mcp:${MCP_TOKEN_A}`);
    const inFlight = exchange(jwtB, MCP_TOKEN_A);
    await gate.reached;

    // The old agent process calls a tool in the gap: refused, and the record is kept.
    expect(await validateActiveWorkspaceMcpToken(env, MCP_TOKEN_A)).toBeNull();
    expect(kv.record(MCP_TOKEN_A)).not.toBeNull();

    gate.release();
    const first = await inFlight;
    expect(first.status).toBe(200);
    // A later tool call with the old token is still refused (superseded) ...
    expect(await validateActiveWorkspaceMcpToken(env, MCP_TOKEN_A)).toBeNull();
    // ... and the agent's repeat of the exchange still answers with the same replacement.
    expect((await exchange(jwtB, MCP_TOKEN_A)).token).toBe(first.token);
  });

  it('a tool call with the old token between the generation change and the exchange does not strand the session', async () => {
    // Pre-fix, this call deleted the old token, so the exchange that followed answered 404.
    expect(await validateActiveWorkspaceMcpToken(env, MCP_TOKEN_A)).toBeNull();
    const result = await exchange(await jwtFor(WORKSPACE_ID, 'generation-b'), MCP_TOKEN_A);
    expect(result.status).toBe(200);
    expect(await validateActiveWorkspaceMcpToken(env, result.token!)).not.toBeNull();
  });

  it('a repeat served from a stale KV read still returns a working token, never a 404', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const before = kv.snapshot(`mcp:${MCP_TOKEN_A}`)!;
    const first = await exchange(jwtB, MCP_TOKEN_A);
    // The repeat lands on a location that has not seen the marker yet.
    kv.serveStaleOnce(`mcp:${MCP_TOKEN_A}`, before);
    const repeat = await exchange(jwtB, MCP_TOKEN_A);
    expect(repeat.status).toBe(200);
    expect(await validateActiveWorkspaceMcpToken(env, repeat.token!)).not.toBeNull();
    // The second replacement overwrote the marker; further repeats converge on it.
    expect(kv.record(MCP_TOKEN_A)?.supersededBy?.successorToken).toBe(repeat.token);
    expect((await exchange(jwtB, MCP_TOKEN_A)).token).toBe(repeat.token);
    // The first replacement, which the agent never received, is left to idle out.
    expect(first.token).not.toBe(repeat.token);
  });

  it('the old token is refused for tool calls after the exchange, and the refusal is logged', async () => {
    const info = vi.spyOn(log, 'info');
    await exchange(await jwtFor(WORKSPACE_ID, 'generation-b'), MCP_TOKEN_A);
    expect(await validateActiveWorkspaceMcpToken(env, MCP_TOKEN_A)).toBeNull();
    const refusal = info.mock.calls.find(([event]) => event === 'mcp_token.refused');
    expect(refusal?.[1]).toMatchObject({
      reason: 'superseded',
      workspaceId: WORKSPACE_ID,
      action: 'rejected',
    });
    // Only a fingerprint is logged, never the token.
    expect(JSON.stringify(info.mock.calls)).not.toContain(MCP_TOKEN_A);
  });

  it('a repeat with the previous generation workspace token is refused (owner control passes)', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const first = await exchange(jwtB, MCP_TOKEN_A);
    const jwtA = await jwtFor(WORKSPACE_ID, 'generation-a');
    const attack = await exchange(jwtA, MCP_TOKEN_A);
    expect(attack.status).toBe(401);
    expect(attack.text).not.toContain(first.token!);
    expect((await exchange(jwtB, MCP_TOKEN_A)).token).toBe(first.token);
  });

  it("another workspace's token cannot exchange or replay this workspace's MCP token", async () => {
    const jwtOther = await jwtFor(OTHER_WORKSPACE_ID, 'generation-o');
    // Before the exchange: refused, and the old record is untouched.
    const early = await exchange(jwtOther, MCP_TOKEN_A, OTHER_WORKSPACE_ID);
    expect(early.status).toBe(403);
    expect(kv.record(MCP_TOKEN_A)?.supersededBy).toBeUndefined();

    const first = await exchange(await jwtFor(WORKSPACE_ID, 'generation-b'), MCP_TOKEN_A);
    expect(first.status).toBe(200);
    // After the exchange: the marker gives the other workspace nothing.
    const replay = await exchange(jwtOther, MCP_TOKEN_A, OTHER_WORKSPACE_ID);
    expect(replay.status).toBe(403);
    expect(replay.text).not.toContain(first.token!);
    // A token for the right workspace sent to the other workspace's path is refused too.
    const crossed = await exchange(
      await jwtFor(WORKSPACE_ID, 'generation-b'),
      MCP_TOKEN_A,
      OTHER_WORKSPACE_ID
    );
    expect(crossed.status).toBe(403);
    expect(crossed.text).not.toContain(first.token!);
    // Owner control after every attack: the owner's repeat still gets the same replacement.
    const owner = await exchange(await jwtFor(WORKSPACE_ID, 'generation-b'), MCP_TOKEN_A);
    expect(owner).toMatchObject({ status: 200, token: first.token });
  });

  it('a repeat after a second restart exchanges the recorded replacement for the new generation', async () => {
    const first = await exchange(await jwtFor(WORKSPACE_ID, 'generation-b'), MCP_TOKEN_A);
    // The answer was lost, and the workspace restarted again before the agent repeated.
    setGeneration('generation-c');
    const jwtC = await jwtFor(WORKSPACE_ID, 'generation-c');
    const repeat = await exchange(jwtC, MCP_TOKEN_A);
    expect(repeat.status).toBe(200);
    expect(repeat.token).not.toBe(first.token);
    const current = await validateActiveWorkspaceMcpToken(env, repeat.token!);
    expect(current?.callbackGeneration).toBe('generation-c');
    expect(current?.createdAt).toBe(CREATED_AT);
    expect(kv.record(first.token!)?.supersededBy?.successorToken).toBe(repeat.token);
    expect((await exchange(jwtC, MCP_TOKEN_A)).token).toBe(repeat.token);
  });

  it('a replay chain longer than the hop limit is refused, while the newest token still exchanges', async () => {
    // Four generations: each exchange replaced the token the previous exchange returned.
    const x = await exchange(await jwtFor(WORKSPACE_ID, 'generation-b'), MCP_TOKEN_A);
    setGeneration('generation-c');
    const z = await exchange(await jwtFor(WORKSPACE_ID, 'generation-c'), x.token!);
    setGeneration('generation-d');
    const w = await exchange(await jwtFor(WORKSPACE_ID, 'generation-d'), z.token!);
    expect([x.status, z.status, w.status]).toEqual([200, 200, 200]);
    setGeneration('generation-e');
    const jwtE = await jwtFor(WORKSPACE_ID, 'generation-e');

    // A -> X -> Z -> W is three recorded replacements; the limit is two.
    const tooLong = await exchange(jwtE, MCP_TOKEN_A);
    expect(tooLong.status).toBe(404);
    for (const token of [x.token!, z.token!, w.token!]) expect(tooLong.text).not.toContain(token);
    // One hop shorter is followed (control).
    const viaX = await exchange(jwtE, x.token!);
    expect(viaX.status).toBe(200);
    expect((await validateActiveWorkspaceMcpToken(env, viaX.token!))?.callbackGeneration).toBe(
      'generation-e'
    );
  });

  it('a marker whose replacement is not visible is answered as retryable, not re-minted', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const first = await exchange(jwtB, MCP_TOKEN_A);
    await kv.kv.delete(`mcp:${first.token}`);
    const putsBefore = kv.puts.length;
    const repeat = await exchange(jwtB, MCP_TOKEN_A);
    expect(repeat.status).toBe(503);
    expect(repeat.text).not.toContain(first.token!);
    expect(kv.puts).toHaveLength(putsBefore);
    expect(kv.record(MCP_TOKEN_A)?.supersededBy?.successorToken).toBe(first.token);
  });

  it('a followed replacement that is not visible is retryable too, after a second restart', async () => {
    const x = await exchange(await jwtFor(WORKSPACE_ID, 'generation-b'), MCP_TOKEN_A);
    expect(x.status).toBe(200);
    setGeneration('generation-c');
    await kv.kv.delete(`mcp:${x.token}`);
    const repeat = await exchange(await jwtFor(WORKSPACE_ID, 'generation-c'), MCP_TOKEN_A);
    expect(repeat.status).toBe(503);
    expect(repeat.text).not.toContain(x.token!);
    // Control: an unknown token presented directly is still a final 404.
    const unknown = await exchange(await jwtFor(WORKSPACE_ID, 'generation-c'), 'never-issued');
    expect(unknown.status).toBe(404);
  });

  it('a token whose user or project differs from the workspace is refused', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const data = kv.record(MCP_TOKEN_A)!;
    await storeMcpToken(kv.kv, 'token-of-another-user', { ...data, userId: 'someone-else' });
    await storeMcpToken(kv.kv, 'token-of-another-project', { ...data, projectId: 'project-else' });
    expect((await exchange(jwtB, 'token-of-another-user')).status).toBe(403);
    expect((await exchange(jwtB, 'token-of-another-project')).status).toBe(403);
    expect(kv.record('token-of-another-user')?.supersededBy).toBeUndefined();
    // Owner control in the same fixture.
    expect((await exchange(jwtB, MCP_TOKEN_A)).status).toBe(200);
  });

  it("another workspace's repeat is refused even when the replacement is gone", async () => {
    const first = await exchange(await jwtFor(WORKSPACE_ID, 'generation-b'), MCP_TOKEN_A);
    await kv.kv.delete(`mcp:${first.token}`);
    const res = await exchange(
      await jwtFor(OTHER_WORKSPACE_ID, 'generation-o'),
      MCP_TOKEN_A,
      OTHER_WORKSPACE_ID
    );
    expect(res.status).toBe(403);
  });

  it('a replay does not return a replacement owned by someone else', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const first = await exchange(jwtB, MCP_TOKEN_A);
    await storeMcpToken(kv.kv, first.token!, {
      ...kv.record(first.token!)!,
      userId: 'someone-else',
    });
    const res = await exchange(jwtB, MCP_TOKEN_A);
    expect(res.status).toBe(403);
    expect(res.text).not.toContain(first.token!);
  });

  it('a replay does not return a replacement of another generation', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const first = await exchange(jwtB, MCP_TOKEN_A);
    await storeMcpToken(kv.kv, first.token!, {
      ...kv.record(first.token!)!,
      callbackGeneration: 'generation-a',
    });
    const res = await exchange(jwtB, MCP_TOKEN_A);
    expect(res.status).toBe(404);
    expect(res.text).not.toContain(first.token!);
  });

  it('a replay does not return a replacement past its hard lifetime', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const first = await exchange(jwtB, MCP_TOKEN_A);
    (env as unknown as Record<string, string>).MCP_TOKEN_MAX_LIFETIME_SECONDS = '30';
    const res = await exchange(jwtB, MCP_TOKEN_A);
    expect(res.status).toBe(404);
    expect(res.text).not.toContain(first.token!);
  });

  it.each(['deleted', 'rotated'])(
    'a replay is refused when the workspace is %s while the replacement is read',
    async (change) => {
      const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
      const first = await exchange(jwtB, MCP_TOKEN_A);
      const get = kv.kv.get.bind(kv.kv);
      kv.kv.get = (async (key: string, options?: unknown) => {
        const value = await (get as (k: string, o?: unknown) => Promise<unknown>)(key, options);
        if (key === `mcp:${first.token}`) {
          if (change === 'deleted') {
            sqlite
              .prepare("UPDATE workspaces SET status = 'deleted' WHERE id = ?")
              .run(WORKSPACE_ID);
          } else {
            setGeneration('generation-c');
          }
        }
        return value;
      }) as KVNamespace['get'];
      const res = await exchange(jwtB, MCP_TOKEN_A);
      expect(res.status).toBe(410);
      expect(res.text).not.toContain(first.token!);
    }
  );

  it.each(['deleted', 'rotated'])(
    'an exchange is refused and leaves nothing behind when the workspace is %s during the write',
    async (change) => {
      const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
      const put = kv.kv.put.bind(kv.kv);
      let minted = '';
      kv.kv.put = (async (key: string, value: string, options?: unknown) => {
        await (put as (k: string, v: string, o?: unknown) => Promise<void>)(key, value, options);
        if (!minted && key !== `mcp:${MCP_TOKEN_A}`) {
          minted = key;
          if (change === 'deleted') {
            sqlite
              .prepare("UPDATE workspaces SET status = 'deleted' WHERE id = ?")
              .run(WORKSPACE_ID);
          } else {
            setGeneration('generation-c');
          }
        }
      }) as KVNamespace['put'];
      const res = await exchange(jwtB, MCP_TOKEN_A);
      expect(res.status).toBe(410);
      expect(minted).not.toBe('');
      expect(kv.snapshot(minted)).toBeNull();
      expect(kv.record(MCP_TOKEN_A)?.supersededBy).toBeUndefined();
    }
  );

  it('a generation that changes between token verification and the workspace read is refused', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const real = env.DATABASE;
    let rotated = false;
    const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement =>
      new Proxy(statement, {
        get(target, prop) {
          const value = (target as unknown as Record<PropertyKey, unknown>)[prop];
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            const out = (value as (...a: unknown[]) => unknown).apply(target, args);
            if (prop === 'bind') return wrap(out as D1PreparedStatement, sql);
            if (['first', 'all', 'raw'].includes(String(prop))) {
              return Promise.resolve(out).then((result) => {
                if (!rotated && /callback_generation/.test(sql) && /workspaces/.test(sql)) {
                  rotated = true;
                  setGeneration('generation-c');
                }
                return result;
              });
            }
            return out;
          };
        },
      });
    env.DATABASE = {
      prepare: (sql: string) => wrap(real.prepare(sql), sql),
      batch: real.batch.bind(real),
    } as unknown as D1Database;
    const res = await exchange(jwtB, MCP_TOKEN_A);
    expect(rotated).toBe(true);
    expect(res.status).toBe(410);
    expect(kv.puts).toHaveLength(1); // only the fixture's own write
  });

  it('a token already at the current generation is returned and its idle expiry refreshed', async () => {
    const data = kv.record(MCP_TOKEN_A)!;
    await storeMcpToken(kv.kv, 'already-current', { ...data, callbackGeneration: 'generation-b' });
    (env as unknown as Record<string, string>).MCP_TOKEN_TTL_SECONDS = '100';
    const res = await exchange(await jwtFor(WORKSPACE_ID, 'generation-b'), 'already-current');
    expect(res.token).toBe('already-current');
    expect(kv.record('already-current')?.lastRefreshedAt).toBeDefined();
  });

  it('a repeat while the first exchange is still storing the replacement succeeds', async () => {
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const put = kv.kv.put.bind(kv.kv);
    let reached!: () => void;
    let release!: () => void;
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    const open = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    kv.kv.put = (async (key: string, value: string, options?: unknown) => {
      if (!held && key !== `mcp:${MCP_TOKEN_A}`) {
        held = true;
        reached();
        await open;
      }
      await (put as (k: string, v: string, o?: unknown) => Promise<void>)(key, value, options);
    }) as KVNamespace['put'];
    const inFlight = exchange(jwtB, MCP_TOKEN_A);
    await atGate;
    const repeat = await exchange(jwtB, MCP_TOKEN_A);
    release();
    const first = await inFlight;
    expect([first.status, repeat.status]).toEqual([200, 200]);
    for (const token of [first.token!, repeat.token!]) {
      expect((await validateActiveWorkspaceMcpToken(env, token))?.callbackGeneration).toBe(
        'generation-b'
      );
    }
  });

  it('exchange and replay logs never contain a token', async () => {
    const lines: unknown[] = [];
    for (const level of ['info', 'warn', 'error'] as const) {
      vi.spyOn(log, level).mockImplementation((...args: unknown[]) => {
        lines.push(args);
      });
    }
    const jwtB = await jwtFor(WORKSPACE_ID, 'generation-b');
    const first = await exchange(jwtB, MCP_TOKEN_A);
    const repeat = await exchange(jwtB, MCP_TOKEN_A);
    expect(repeat.token).toBe(first.token);
    const text = JSON.stringify(lines);
    expect(text).toContain('mcp_token.rotated');
    expect(text).toContain('mcp_token.rotation_replayed');
    expect(text).not.toContain(MCP_TOKEN_A);
    expect(text).not.toContain(first.token!);
  });
});
