/**
 * SAM MCP token renewal before the hard lifetime.
 *
 * `POST /api/workspaces/:id/mcp-token/renew` lets the VM agent replace an agent session's
 * MCP token before its 24-hour hard stop. These tests drive the real Hono route with real
 * RS256 JWTs against a real SQLite engine, so the node binding, the stored node runtime and
 * class (Instant and own-machine gates), the actor verdict and the atomic per-workspace
 * limit (shipped migration 0283) are the real SQL predicates. The clock is faked (Date
 * only) and KV honours TTLs and prefix listing, so hard lifetimes and the revocation chain
 * expire the way they do in production without real-time waits.
 */
import { readFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { AppError } from '../../../src/middleware/error';
import { mcpTokenRenewalRoutes } from '../../../src/routes/workspaces/mcp-token-renewal';
import { mcpTokenRotationRoutes } from '../../../src/routes/workspaces/mcp-token-rotation';
import {
  __resetAdminSettingsCacheForTest,
  updateAdminSettings,
} from '../../../src/services/admin-settings';
import { signCallbackToken, signNodeCallbackToken } from '../../../src/services/jwt';
import { type McpTokenData, revokeMcpToken, storeMcpToken } from '../../../src/services/mcp-token';
import { validateActiveWorkspaceMcpToken } from '../../../src/services/mcp-token-lifecycle';
import {
  applySqliteMigration,
  createAllSchemaTables,
  createSqliteD1,
} from '../../helpers/sqlite-d1';

const USER_ID = 'user-renew';
const PROJECT_ID = 'project-renew';
const NODE_ID = 'node-renew';
const OTHER_NODE_ID = 'node-other';
const INSTANT_NODE_ID = 'node-instant';
const OWN_NODE_ID = 'node-own-machine';
const WORKSPACE_ID = 'workspace-renew';
const OTHER_WORKSPACE_ID = 'workspace-other';
const INSTANT_WORKSPACE_ID = 'workspace-instant';
const OWN_WORKSPACE_ID = 'workspace-own-machine';
const GENERATION = 'generation-current';
const MCP_TOKEN = 'mcp-token-of-the-session';
const HOUR_MS = 3600_000;
const LIFETIME_MS = 24 * HOUR_MS;

let keys: { privateKey: string; publicKey: string };

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  keys = {
    privateKey: await exportPKCS8(pair.privateKey),
    publicKey: await exportSPKI(pair.publicKey),
  };
});

/** In-memory KV that honours expirationTtl against the (faked) clock and lists by prefix. */
function testKv() {
  const store = new Map<string, { value: string; expiresAtMs: number | null }>();
  const putGates: Array<{ matches: (key: string) => boolean; gate: () => Promise<void> }> = [];

  function live(key: string): string | null {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs !== null && entry.expiresAtMs <= Date.now()) {
      store.delete(key);
      return null;
    }
    return entry.value;
  }

  const kv = {
    get: async (key: string, options?: { type?: string } | string) => {
      const raw = live(key);
      if (raw === null) return null;
      const type = typeof options === 'string' ? options : options?.type;
      return type === 'json' ? JSON.parse(raw) : raw;
    },
    put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
      const held = putGates.findIndex((g) => g.matches(key));
      if (held >= 0) {
        const [{ gate }] = putGates.splice(held, 1);
        await gate();
      }
      store.set(key, {
        value,
        expiresAtMs: options?.expirationTtl ? Date.now() + options.expirationTtl * 1000 : null,
      });
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...store.keys()]
        .filter((key) => key.startsWith(prefix) && live(key) !== null)
        .map((name) => ({ name })),
      list_complete: true,
    }),
  } as unknown as KVNamespace;
  return {
    kv,
    record(token: string): McpTokenData | null {
      const raw = live(`mcp:${token}`);
      return raw === null ? null : (JSON.parse(raw) as McpTokenData);
    },
    raw(key: string): string | null {
      return live(key);
    },
    tokenCount(): number {
      return [...store.keys()].filter((key) => key.startsWith('mcp:') && live(key) !== null).length;
    },
    /** Hold the next write whose key matches until released. */
    holdNextPut(matches: (key: string) => boolean): {
      reached: Promise<void>;
      release: () => void;
    } {
      let reached!: () => void;
      let release!: () => void;
      const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
      const releasePromise = new Promise<void>((resolve) => (release = resolve));
      putGates.push({
        matches,
        gate: async () => {
          reached();
          await releasePromise;
        },
      });
      return { reached: reachedPromise, release };
    },
  };
}

describe('MCP token renewal — real route, real SQL, real JWTs', () => {
  let sqlite: Database.Database;
  let env: Env;
  let kv: ReturnType<typeof testKv>;
  let app: Hono<{ Bindings: Env }>;

  function insertNode(id: string, runtime: string, nodeClass = 'managed'): void {
    sqlite
      .prepare(
        `INSERT INTO nodes
           (id, user_id, name, status, health_status, node_role, node_class, runtime,
            provider_instance_id, credential_source, last_heartbeat_at)
         VALUES (?, ?, ?, 'running', 'healthy', 'workspace', ?, ?, ?, 'user', ?)`
      )
      .run(id, USER_ID, `Node ${id}`, nodeClass, runtime, `vm-${id}`, new Date().toISOString());
  }

  function advance(ms: number): void {
    vi.setSystemTime(Date.now() + ms);
  }

  /** Let time pass while the agent keeps calling tools with `token` (which slides its idle TTL). */
  async function keepUsing(token: string, ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= HOUR_MS) {
      advance(Math.min(HOUR_MS, left));
      await validateActiveWorkspaceMcpToken(env, token);
    }
  }

  function insertWorkspace(id: string, nodeId: string): void {
    sqlite
      .prepare(
        `INSERT INTO workspaces
           (id, node_id, user_id, project_id, name, repository, branch, status, vm_size,
            vm_location, callback_generation)
         VALUES (?, ?, ?, ?, ?, 'example/repository', 'main', 'running', 'small', 'nbg1', ?)`
      )
      .run(id, nodeId, USER_ID, PROJECT_ID, `Workspace ${id}`, GENERATION);
  }

  async function storeSessionToken(
    token: string,
    ageMs: number,
    overrides: Partial<McpTokenData> = {}
  ): Promise<void> {
    await storeMcpToken(kv.kv, token, {
      taskId: '',
      contextType: 'conversation',
      taskMode: 'conversation',
      projectId: PROJECT_ID,
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      chatSessionId: 'chat-renew',
      agentSessionId: 'agent-session-renew',
      callbackGeneration: GENERATION,
      createdAt: new Date(Date.now() - ageMs).toISOString(),
      ...overrides,
    });
  }

  async function renew(
    body: Record<string, unknown>,
    options: { workspaceId?: string; jwt?: string } = {}
  ): Promise<{ status: number; json: Record<string, unknown>; retryAfter: string | null }> {
    const workspaceId = options.workspaceId ?? WORKSPACE_ID;
    const jwt =
      options.jwt ??
      (await signCallbackToken(workspaceId, env, { callbackGeneration: GENERATION }));
    const response = await app.fetch(
      new Request(`https://api.test/api/workspaces/${workspaceId}/mcp-token/renew`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );
    return {
      status: response.status,
      json: (await response.json()) as Record<string, unknown>,
      retryAfter: response.headers.get('Retry-After'),
    };
  }

  async function nodeBody(
    mcpToken: string,
    nodeId = NODE_ID
  ): Promise<{ mcpToken: string; nodeId: string; nodeToken: string }> {
    return {
      mcpToken,
      nodeId,
      nodeToken: await signNodeCallbackToken(nodeId, env, { callbackGeneration: null }),
    };
  }

  function quotaCount(workspaceId = WORKSPACE_ID): number {
    const row = sqlite
      .prepare('SELECT count FROM workspace_mcp_token_renewal_rate_limits WHERE workspace_id = ?')
      .get(workspaceId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  async function setSetting(name: string, value: number): Promise<void> {
    await updateAdminSettings(env, {
      changes: [{ name: name as never, value }],
      actorUserId: USER_ID,
    });
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-27T00:00:00.000Z') });
    __resetAdminSettingsCacheForTest();
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema as unknown as Record<string, unknown>);
    // The limit table as the shipped migration creates it (constraints and cascade included).
    sqlite.exec('DROP TABLE workspace_mcp_token_renewal_rate_limits');
    applySqliteMigration(
      sqlite,
      new URL(
        '../../../src/db/migrations/0283_workspace_mcp_token_renewal_rate_limits.sql',
        import.meta.url
      )
    );
    sqlite.exec(
      // The admin settings revision/audit tables come from a migration, not the schema.
      `CREATE TABLE admin_settings_revision (singleton INTEGER PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, mutation_id TEXT NOT NULL DEFAULT '');
       INSERT INTO admin_settings_revision(singleton) VALUES (1);
       CREATE TABLE admin_settings_audit (id TEXT PRIMARY KEY, name TEXT NOT NULL, action TEXT NOT NULL, actor_user_id TEXT NOT NULL, created_at TEXT NOT NULL, revision INTEGER NOT NULL);`
    );
    kv = testKv();
    sqlite
      .prepare("INSERT INTO users (id, email, role, status) VALUES (?, ?, 'user', 'active')")
      .run(USER_ID, 'renew@example.test');
    sqlite
      .prepare("INSERT INTO projects (id, user_id, name, repo_provider) VALUES (?, ?, ?, 'github')")
      .run(PROJECT_ID, USER_ID, 'Renew project');
    sqlite
      .prepare(
        `INSERT INTO project_members (project_id, user_id, role, status) VALUES (?, ?, 'owner', 'active')`
      )
      .run(PROJECT_ID, USER_ID);
    insertNode(NODE_ID, 'vm');
    insertNode(OTHER_NODE_ID, 'vm');
    insertNode(INSTANT_NODE_ID, 'cf-container');
    insertNode(OWN_NODE_ID, 'vm', 'user-owned');
    insertWorkspace(WORKSPACE_ID, NODE_ID);
    insertWorkspace(OTHER_WORKSPACE_ID, OTHER_NODE_ID);
    insertWorkspace(INSTANT_WORKSPACE_ID, INSTANT_NODE_ID);
    insertWorkspace(OWN_WORKSPACE_ID, OWN_NODE_ID);
    env = {
      DATABASE: createSqliteD1(sqlite),
      BASE_DOMAIN: 'example.test',
      JWT_PRIVATE_KEY: keys.privateKey,
      JWT_PUBLIC_KEY: keys.publicKey,
      KV: kv.kv,
    } as unknown as Env;
    app = new Hono<{ Bindings: Env }>();
    app.onError((err, c) =>
      err instanceof AppError
        ? c.json(err.toJSON(), err.statusCode as never)
        : c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500)
    );
    app.route('/api/workspaces', mcpTokenRenewalRoutes);
    app.route('/api/workspaces', mcpTokenRotationRoutes);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    sqlite.close();
  });

  it('a token far from its hard lifetime is not renewed, and the answer says when to ask again', async () => {
    await storeSessionToken(MCP_TOKEN, HOUR_MS);
    const result = await renew(await nodeBody(MCP_TOKEN));
    expect(result.status).toBe(200);
    expect(result.json.renewed).toBe(false);
    expect(result.json.nextCheckSeconds).toBe(3600);
    expect(kv.tokenCount()).toBe(1);
    expect(kv.raw(`mcp-renewed:${MCP_TOKEN}`)).toBeNull();
  });

  it('a token inside the lead gets a successor with a fresh lifetime and the verified generation; the old token keeps working', async () => {
    await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
    const before = kv.raw(`mcp:${MCP_TOKEN}`);
    const result = await renew(await nodeBody(MCP_TOKEN));
    expect(result.status).toBe(200);
    expect(result.json.renewed).toBe(true);
    const successor = result.json.token as string;
    // The renewed token's record is never rewritten.
    expect(kv.raw(`mcp:${MCP_TOKEN}`)).toBe(before);
    expect(successor).not.toBe(MCP_TOKEN);

    const successorData = await validateActiveWorkspaceMcpToken(env, successor);
    expect(successorData?.callbackGeneration).toBe(GENERATION);
    expect(successorData?.agentSessionId).toBe('agent-session-renew');
    const freshExpiry = Date.parse(result.json.expiresAt as string);
    expect(Math.abs(freshExpiry - (Date.now() + LIFETIME_MS))).toBeLessThan(60_000);
    expect(Date.parse(result.json.previousExpiresAt as string)).toBeLessThan(freshExpiry);

    // Until the agent installs the successor, the session keeps using the old token.
    expect(await validateActiveWorkspaceMcpToken(env, MCP_TOKEN)).not.toBeNull();
    expect(kv.raw(`mcp-renewed:${MCP_TOKEN}`)).toBe(successor);
  });

  it('a renewal repeated after a lost answer returns the same successor', async () => {
    await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
    const first = await renew(await nodeBody(MCP_TOKEN));
    const repeat = await renew(await nodeBody(MCP_TOKEN));
    expect(repeat.status).toBe(200);
    expect(repeat.json.token).toBe(first.json.token);
    expect(kv.tokenCount()).toBe(2);
  });

  it('the lead is the admin setting: shortening it by configuration makes a young token due', async () => {
    await storeSessionToken(MCP_TOKEN, 10 * 60_000);
    expect((await renew(await nodeBody(MCP_TOKEN))).json.renewed).toBe(false);
    await setSetting('operations.mcpTokenRenewalLeadSeconds', 86_000);
    const result = await renew(await nodeBody(MCP_TOKEN));
    expect(result.json.renewed).toBe(true);
  });

  it('revoking the original token also revokes its renewed successor', async () => {
    await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
    const successor = (await renew(await nodeBody(MCP_TOKEN))).json.token as string;
    await revokeMcpToken(kv.kv, MCP_TOKEN);
    expect(kv.record(MCP_TOKEN)).toBeNull();
    expect(kv.record(successor)).toBeNull();
    expect(await validateActiveWorkspaceMcpToken(env, successor)).toBeNull();
  });

  it('revoking the original reaches the successor even after the original record expired', async () => {
    await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
    const successor = (await renew(await nodeBody(MCP_TOKEN))).json.token as string;
    // The agent moved to the successor; the original's record idles out.
    await keepUsing(successor, 9 * HOUR_MS);
    expect(kv.record(MCP_TOKEN)).toBeNull();
    // Control: the successor works until revoked.
    expect(await validateActiveWorkspaceMcpToken(env, successor)).not.toBeNull();
    await revokeMcpToken(kv.kv, MCP_TOKEN);
    expect(kv.record(successor)).toBeNull();
    expect(await validateActiveWorkspaceMcpToken(env, successor)).toBeNull();
  });

  it('a token past its hard lifetime is never renewed', async () => {
    await storeSessionToken(MCP_TOKEN, LIFETIME_MS + 60_000);
    const result = await renew(await nodeBody(MCP_TOKEN));
    expect(result.status).toBe(404);
    expect(kv.tokenCount()).toBe(0);
    expect(quotaCount()).toBe(0);
  });

  it('the MCP token alone cannot renew: the node credential is required', async () => {
    await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
    const missing = await renew({ mcpToken: MCP_TOKEN, nodeId: NODE_ID, nodeToken: '' });
    expect(missing.status).toBe(400);
    const wrongNode = await renew({
      mcpToken: MCP_TOKEN,
      nodeId: NODE_ID,
      nodeToken: await signNodeCallbackToken(OTHER_NODE_ID, env, { callbackGeneration: null }),
    });
    expect(wrongNode.status).toBe(403);
    expect(wrongNode.json.error).toBe('NODE_CALLBACK_FORBIDDEN');
    // A real node token for a node that does not host the workspace.
    const foreignHost = await renew(await nodeBody(MCP_TOKEN, OTHER_NODE_ID));
    expect(foreignHost.status).toBe(403);
    expect(kv.tokenCount()).toBe(1);
    expect(quotaCount()).toBe(0);
  });

  it("refuses another workspace's token and a token of a retired generation", async () => {
    await storeSessionToken('foreign-token', 20 * HOUR_MS, { workspaceId: OTHER_WORKSPACE_ID });
    const foreign = await renew(await nodeBody('foreign-token'));
    expect(foreign.status).toBe(403);

    await storeSessionToken('retired-token', 20 * HOUR_MS, {
      callbackGeneration: 'generation-old',
    });
    const retired = await renew(await nodeBody('retired-token'));
    expect(retired.status).toBe(404);
    expect(kv.tokenCount()).toBe(2);
  });

  describe('Instant gate, from the stored node runtime', () => {
    it('refuses an Instant workspace with the designed status and the hard expiry', async () => {
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS, { workspaceId: INSTANT_WORKSPACE_ID });
      const result = await renew(
        // The caller cannot argue its way past the gate: extra fields are ignored.
        { ...(await nodeBody(MCP_TOKEN, INSTANT_NODE_ID)), runtime: 'vm' },
        { workspaceId: INSTANT_WORKSPACE_ID }
      );
      expect(result.status).toBe(403);
      expect(result.json.error).toBe('MCP_TOKEN_RENEWAL_UNAVAILABLE');
      expect((result.json.details as { expiresAt: string }).expiresAt).toBe(
        new Date(Date.parse(kv.record(MCP_TOKEN)!.createdAt) + LIFETIME_MS).toISOString()
      );
      expect(kv.raw(`mcp-renewed:${MCP_TOKEN}`)).toBeNull();
      expect(kv.tokenCount()).toBe(1);
      expect(quotaCount(INSTANT_WORKSPACE_ID)).toBe(0);
      // Asking again gets the same designed answer: nothing to retry toward.
      const again = await renew(await nodeBody(MCP_TOKEN, INSTANT_NODE_ID), {
        workspaceId: INSTANT_WORKSPACE_ID,
      });
      expect(again.json.error).toBe('MCP_TOKEN_RENEWAL_UNAVAILABLE');
    });

    it('the same workspace on a rented VM is renewed (control)', async () => {
      sqlite.prepare("UPDATE nodes SET runtime = 'vm' WHERE id = ?").run(INSTANT_NODE_ID);
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS, { workspaceId: INSTANT_WORKSPACE_ID });
      const result = await renew(await nodeBody(MCP_TOKEN, INSTANT_NODE_ID), {
        workspaceId: INSTANT_WORKSPACE_ID,
      });
      expect(result.status).toBe(200);
      expect(result.json.renewed).toBe(true);
    });
  });

  describe('own-machine gate, from the stored node class and enrollment facts', () => {
    function enroll(factsJson: string | null): void {
      sqlite
        .prepare(
          `INSERT INTO machine_enrollments (id, user_id, name, pool_scope, code_hash, expires_at,
             install_id, node_id, facts_json, created_at, updated_at)
           VALUES ('enrollment-own', ?, 'My machine', 'user', 'code-hash-own', '2026-12-26T00:00:00.000Z',
             'install-own', ?, ?, '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z')`
        )
        .run(USER_ID, OWN_NODE_ID, factsJson);
    }

    /** As the machine's broker sends it: with its shielded marker unless `extra` says otherwise. */
    async function renewOwn(
      extra: Record<string, unknown> = { slotSecretShielded: true }
    ): Promise<{ status: number; json: Record<string, unknown> }> {
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS, { workspaceId: OWN_WORKSPACE_ID });
      return renew(
        { ...(await nodeBody(MCP_TOKEN, OWN_NODE_ID)), ...extra },
        { workspaceId: OWN_WORKSPACE_ID }
      );
    }

    function expectRefusedUntouched(result: { status: number; json: Record<string, unknown> }) {
      expect(result.status).toBe(403);
      expect(result.json.error).toBe('MCP_TOKEN_RENEWAL_UNAVAILABLE');
      expect((result.json.details as { expiresAt: string }).expiresAt).toBe(
        new Date(Date.parse(kv.record(MCP_TOKEN)!.createdAt) + LIFETIME_MS).toISOString()
      );
      expect(kv.tokenCount()).toBe(1);
      expect(kv.raw(`mcp-renewed:${MCP_TOKEN}`)).toBeNull();
      expect(quotaCount(OWN_WORKSPACE_ID)).toBe(0);
    }

    it('an own Linux machine renews through the same route', async () => {
      enroll(JSON.stringify({ hostname: 'box', os: 'linux', arch: 'amd64', vcpu: 4 }));
      const result = await renewOwn();
      expect(result.status).toBe(200);
      expect(result.json.renewed).toBe(true);
      expect(quotaCount(OWN_WORKSPACE_ID)).toBe(1);
    });

    it("accepts the body an own machine's broker forwards, field for field", async () => {
      // The same file the broker's Go test checks its forwarded fields against.
      const forwarded = JSON.parse(
        readFileSync(
          new URL(
            '../../../../../packages/vm-agent/internal/machine/testdata/mcp-token-renewal-forwarded.json',
            import.meta.url
          ),
          'utf8'
        )
      ) as Record<string, unknown>;
      enroll(JSON.stringify({ hostname: 'box', os: 'linux', arch: 'amd64', vcpu: 4 }));
      const real = await nodeBody(MCP_TOKEN, OWN_NODE_ID);
      const body = Object.fromEntries(
        Object.entries(forwarded).map(([key, value]) => [
          key,
          key in real ? real[key as keyof typeof real] : value,
        ])
      );
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS, { workspaceId: OWN_WORKSPACE_ID });
      const result = await renew(body, { workspaceId: OWN_WORKSPACE_ID });
      expect(result.status).toBe(200);
      expect(result.json.renewed).toBe(true);
    });

    it("an own Linux machine is refused without its broker's shielded marker", async () => {
      enroll(JSON.stringify({ hostname: 'box', os: 'linux', arch: 'amd64', vcpu: 4 }));
      // A broker from before the check sends no marker; a false one is the same.
      expectRefusedUntouched(await renewOwn({}));
      expectRefusedUntouched(await renewOwn({ slotSecretShielded: false }));
      expect(await validateActiveWorkspaceMcpToken(env, MCP_TOKEN)).not.toBeNull();
    });

    it('reads the enrollment of the hosting machine, not of another one', async () => {
      // Another machine of the same user is Linux; this one reports an OS no launcher shields.
      insertNode('node-own-linux', 'vm', 'user-owned');
      sqlite
        .prepare(
          `INSERT INTO machine_enrollments (id, user_id, name, pool_scope, code_hash, expires_at,
             install_id, node_id, facts_json, created_at, updated_at)
           VALUES ('enrollment-linux', ?, 'Other', 'user', 'code-hash-linux', '2026-12-26T00:00:00.000Z',
             'install-linux', 'node-own-linux', ?, '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z')`
        )
        .run(USER_ID, JSON.stringify({ os: 'linux', arch: 'amd64' }));
      enroll(JSON.stringify({ hostname: 'pc', os: 'windows', arch: 'amd64', vcpu: 8 }));
      expectRefusedUntouched(await renewOwn());
    });

    it("an own Mac renews through the same route with its broker's shielded marker", async () => {
      enroll(JSON.stringify({ hostname: 'mac', os: 'darwin', arch: 'arm64', vcpu: 8 }));
      const result = await renewOwn();
      expect(result.status).toBe(200);
      expect(result.json.renewed).toBe(true);
      expect(quotaCount(OWN_WORKSPACE_ID)).toBe(1);
    });

    it("an own Mac is refused without its broker's shielded marker, minting and counting nothing", async () => {
      enroll(JSON.stringify({ hostname: 'mac', os: 'darwin', arch: 'arm64', vcpu: 8 }));
      // A Mac agent from before the pipe hand-over, or a slot it started, sends no marker.
      expectRefusedUntouched(await renewOwn({}));
      expectRefusedUntouched(await renewOwn({ slotSecretShielded: false }));
      // The session keeps its token until the hard lifetime, as before renewal existed.
      expect(await validateActiveWorkspaceMcpToken(env, MCP_TOKEN)).not.toBeNull();
    });

    it('an own machine with no enrollment record is refused (fails closed)', async () => {
      expectRefusedUntouched(await renewOwn());
    });

    it('an own machine whose facts are unreadable or name another OS is refused (fails closed)', async () => {
      enroll('{not json');
      expectRefusedUntouched(await renewOwn());
      sqlite
        .prepare('UPDATE machine_enrollments SET facts_json = ? WHERE node_id = ?')
        .run(JSON.stringify({ os: 'windows', arch: 'amd64' }), OWN_NODE_ID);
      expectRefusedUntouched(await renewOwn());
    });

    it('the same workspace on a managed VM is renewed without enrollment facts (control)', async () => {
      sqlite.prepare("UPDATE nodes SET node_class = 'managed' WHERE id = ?").run(OWN_NODE_ID);
      const result = await renewOwn();
      expect(result.status).toBe(200);
      expect(result.json.renewed).toBe(true);
    });
  });

  describe('minimum age', () => {
    it('a lead at the full lifetime does not renew a young token, and answers when it will be due', async () => {
      await setSetting('operations.mcpTokenRenewalLeadSeconds', 86_340);
      await storeSessionToken(MCP_TOKEN, 60_000);
      const young = await renew(await nodeBody(MCP_TOKEN));
      expect(young.json.renewed).toBe(false);
      expect(young.json.nextCheckSeconds).toBe(240);
      expect(kv.tokenCount()).toBe(1);

      advance(240_000);
      const due = await renew(await nodeBody(MCP_TOKEN));
      expect(due.json.renewed).toBe(true);
      // The successor is not due again for the minimum age, not within the minute.
      expect(due.json.nextCheckSeconds).toBe(300);
      const successor = due.json.token as string;
      const tooSoon = await renew(await nodeBody(successor));
      expect(tooSoon.json.renewed).toBe(false);
      expect(kv.tokenCount()).toBe(2);
    });

    it('the minimum age is the admin setting', async () => {
      await setSetting('operations.mcpTokenRenewalLeadSeconds', 86_340);
      await setSetting('operations.mcpTokenRenewalMinAgeSeconds', 600);
      await storeSessionToken(MCP_TOKEN, 400_000);
      const result = await renew(await nodeBody(MCP_TOKEN));
      expect(result.json.renewed).toBe(false);
      expect(result.json.nextCheckSeconds).toBe(200);
    });
  });

  describe('revocation reaches the whole chain', () => {
    it('after two renewals, revoking the first token reaches the newest after the middle one expired', async () => {
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
      const middle = (await renew(await nodeBody(MCP_TOKEN))).json.token as string;
      await keepUsing(middle, 20 * HOUR_MS);
      const newest = (await renew(await nodeBody(middle))).json.token as string;
      expect(newest).toBeTruthy();
      await keepUsing(newest, 9 * HOUR_MS);
      expect(kv.record(MCP_TOKEN)).toBeNull();
      expect(kv.record(middle)).toBeNull();
      // Control: the newest works until revoked.
      expect(await validateActiveWorkspaceMcpToken(env, newest)).not.toBeNull();
      await revokeMcpToken(kv.kv, MCP_TOKEN);
      expect(kv.record(newest)).toBeNull();
      expect(await validateActiveWorkspaceMcpToken(env, newest)).toBeNull();
    });

    it('an exchanged token that is later renewed is reached from the original', async () => {
      sqlite
        .prepare("UPDATE workspaces SET callback_generation = 'generation-next' WHERE id = ?")
        .run(WORKSPACE_ID);
      await storeSessionToken(MCP_TOKEN, 2 * HOUR_MS);
      const jwt = await signCallbackToken(WORKSPACE_ID, env, {
        callbackGeneration: 'generation-next',
      });
      const exchanged = await app.fetch(
        new Request(`https://api.test/api/workspaces/${WORKSPACE_ID}/mcp-token/rotate`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mcpToken: MCP_TOKEN }),
        }),
        env,
        { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
      );
      expect(exchanged.status).toBe(200);
      const replacement = ((await exchanged.json()) as { token: string }).token;
      await keepUsing(replacement, 20 * HOUR_MS);
      const renewed = await renew(await nodeBody(replacement), {
        jwt: await signCallbackToken(WORKSPACE_ID, env, { callbackGeneration: 'generation-next' }),
      });
      expect(renewed.json.renewed).toBe(true);
      const successor = renewed.json.token as string;
      await keepUsing(successor, 9 * HOUR_MS);
      expect(kv.record(MCP_TOKEN)).toBeNull();
      expect(kv.record(replacement)).toBeNull();
      expect(await validateActiveWorkspaceMcpToken(env, successor)).not.toBeNull();
      await revokeMcpToken(kv.kv, MCP_TOKEN);
      expect(await validateActiveWorkspaceMcpToken(env, successor)).toBeNull();
    });

    it('a revocation that lands while a renewal is linking its successor leaves no live successor', async () => {
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
      // Hold the renewal just before the chain index names the successor.
      const gate = kv.holdNextPut((key) => key.startsWith(`mcp-chain:${MCP_TOKEN}:`));
      const inFlight = renew(await nodeBody(MCP_TOKEN));
      await gate.reached;
      await revokeMcpToken(kv.kv, MCP_TOKEN);
      gate.release();
      const result = await inFlight;
      expect(result.status).toBe(404);
      expect(kv.tokenCount()).toBe(0);
    });
  });

  it('a successor the session has not started using yet outlives the idle TTL', async () => {
    await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
    const successor = (await renew(await nodeBody(MCP_TOKEN))).json.token as string;
    // The session stays busy on the old token, then goes idle: 10 h without using the
    // successor, more than the 8-hour idle TTL.
    advance(10 * HOUR_MS);
    expect(await validateActiveWorkspaceMcpToken(env, successor)).not.toBeNull();
  });

  it('an exchange that links its replacement while the chain is revoked leaves no live replacement', async () => {
    sqlite
      .prepare("UPDATE workspaces SET callback_generation = 'generation-next' WHERE id = ?")
      .run(WORKSPACE_ID);
    await storeSessionToken(MCP_TOKEN, 2 * HOUR_MS);
    const jwt = await signCallbackToken(WORKSPACE_ID, env, {
      callbackGeneration: 'generation-next',
    });
    // Hold the exchange just before the chain index names the replacement.
    const gate = kv.holdNextPut((key) => key.startsWith(`mcp-chain:${MCP_TOKEN}:`));
    const inFlight = app.fetch(
      new Request(`https://api.test/api/workspaces/${WORKSPACE_ID}/mcp-token/rotate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcpToken: MCP_TOKEN }),
      }),
      env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );
    await gate.reached;
    await revokeMcpToken(kv.kv, MCP_TOKEN);
    gate.release();
    const response = await inFlight;
    expect(response.status).toBe(404);
    expect(kv.tokenCount()).toBe(0);
  });

  describe('every proof and the actor are checked', () => {
    // A suspension can be lifted: the agent must keep asking, or restoring access would not
    // restore renewal and the session would still lose its tools at the hard lifetime.
    it('a suspended user is held without a new token; the same token renews once the user is active', async () => {
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
      sqlite.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(USER_ID);
      const suspended = await renew(await nodeBody(MCP_TOKEN));
      expect(suspended.status).toBe(200);
      expect(suspended.json.renewed).toBe(false);
      expect(suspended.json.nextCheckSeconds).toBeGreaterThan(0);
      expect(suspended.json.token).toBeUndefined();
      expect(kv.tokenCount()).toBe(1);
      expect(kv.raw(`mcp-renewed:${MCP_TOKEN}`)).toBeNull();
      expect(quotaCount()).toBe(0);
      sqlite.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(USER_ID);
      const active = await renew(await nodeBody(MCP_TOKEN));
      expect(active.json.renewed).toBe(true);
    });

    it('a suspended project membership is held without a new token, then renews once restored', async () => {
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
      sqlite
        .prepare("UPDATE project_members SET status = 'suspended' WHERE user_id = ?")
        .run(USER_ID);
      const held = await renew(await nodeBody(MCP_TOKEN));
      expect(held.status).toBe(200);
      expect(held.json.renewed).toBe(false);
      expect(kv.tokenCount()).toBe(1);
      expect(quotaCount()).toBe(0);
      sqlite.prepare("UPDATE project_members SET status = 'active' WHERE user_id = ?").run(USER_ID);
      const restored = await renew(await nodeBody(MCP_TOKEN));
      expect(restored.json.renewed).toBe(true);
    });

    it('a membership that no longer exists is refused', async () => {
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
      sqlite.prepare('DELETE FROM project_members WHERE user_id = ?').run(USER_ID);
      const result = await renew(await nodeBody(MCP_TOKEN));
      expect(result.status).toBe(404);
      expect(kv.tokenCount()).toBe(1);
    });

    it('a stopped workspace is refused before anything is minted or counted', async () => {
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
      sqlite.prepare("UPDATE workspaces SET status = 'stopped' WHERE id = ?").run(WORKSPACE_ID);
      const result = await renew(await nodeBody(MCP_TOKEN));
      expect(result.status).toBeGreaterThanOrEqual(400);
      expect(kv.tokenCount()).toBe(1);
      expect(quotaCount()).toBe(0);
    });

    it('a workspace token of a replaced runtime is refused', async () => {
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
      const stale = await signCallbackToken(WORKSPACE_ID, env, {
        callbackGeneration: 'generation-old',
      });
      const result = await renew(await nodeBody(MCP_TOKEN), { jwt: stale });
      expect(result.status).toBeGreaterThanOrEqual(400);
      expect(kv.tokenCount()).toBe(1);
      expect(quotaCount()).toBe(0);
    });

    it('a node now owned by another user does not host the workspace', async () => {
      await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
      sqlite.prepare("UPDATE nodes SET user_id = 'someone-else' WHERE id = ?").run(NODE_ID);
      const result = await renew(await nodeBody(MCP_TOKEN));
      expect(result.status).toBe(403);
      expect(kv.tokenCount()).toBe(1);
    });
  });

  describe('per-workspace limit (atomic D1 upsert)', () => {
    it('refuses past the configured limit with Retry-After, and counts per workspace', async () => {
      await setSetting('operations.mcpTokenRenewalLimitPerHour', 2);
      await storeSessionToken(MCP_TOKEN, HOUR_MS);
      expect((await renew(await nodeBody(MCP_TOKEN))).status).toBe(200);
      expect((await renew(await nodeBody(MCP_TOKEN))).status).toBe(200);
      const limited = await renew(await nodeBody(MCP_TOKEN));
      expect(limited.status).toBe(429);
      expect(Number(limited.retryAfter)).toBeGreaterThan(0);
      expect(quotaCount()).toBe(3);
      expect(quotaCount(OTHER_WORKSPACE_ID)).toBe(0);
    });

    it('a new window starts a new count', async () => {
      await setSetting('operations.mcpTokenRenewalLimitPerHour', 1);
      await storeSessionToken(MCP_TOKEN, HOUR_MS);
      expect((await renew(await nodeBody(MCP_TOKEN))).status).toBe(200);
      expect((await renew(await nodeBody(MCP_TOKEN))).status).toBe(429);
      advance(HOUR_MS + 1000);
      expect((await renew(await nodeBody(MCP_TOKEN))).status).toBe(200);
      expect(quotaCount()).toBe(1);
    });

    it("deleting the workspace deletes its counter (the migration's cascade)", async () => {
      await storeSessionToken(MCP_TOKEN, HOUR_MS);
      expect((await renew(await nodeBody(MCP_TOKEN))).status).toBe(200);
      expect(quotaCount()).toBe(1);
      sqlite.prepare('DELETE FROM workspaces WHERE id = ?').run(WORKSPACE_ID);
      expect(quotaCount()).toBe(0);
    });

    it('concurrent attempts cannot both read the same count', async () => {
      await setSetting('operations.mcpTokenRenewalLimitPerHour', 3);
      await storeSessionToken(MCP_TOKEN, HOUR_MS);
      const bodies = await Promise.all(Array.from({ length: 6 }, () => nodeBody(MCP_TOKEN)));
      const results = await Promise.all(bodies.map((body) => renew(body)));
      expect(results.filter((r) => r.status === 200)).toHaveLength(3);
      expect(results.filter((r) => r.status === 429)).toHaveLength(3);
      expect(quotaCount()).toBe(6);
    });
  });
});
