/**
 * SAM MCP token renewal before the hard lifetime.
 *
 * `POST /api/workspaces/:id/mcp-token/renew` lets the VM agent replace an agent session's
 * MCP token before its 24-hour hard stop. These tests drive the real Hono route with real
 * RS256 JWTs against a real SQLite engine, so the node binding, the stored node runtime
 * (Instant gate) and the atomic per-workspace limit are the real SQL predicates.
 */
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { AppError } from '../../../src/middleware/error';
import { mcpTokenRenewalRoutes } from '../../../src/routes/workspaces/mcp-token-renewal';
import {
  __resetAdminSettingsCacheForTest,
  updateAdminSettings,
} from '../../../src/services/admin-settings';
import { signCallbackToken, signNodeCallbackToken } from '../../../src/services/jwt';
import { type McpTokenData, revokeMcpToken, storeMcpToken } from '../../../src/services/mcp-token';
import { validateActiveWorkspaceMcpToken } from '../../../src/services/mcp-token-lifecycle';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const USER_ID = 'user-renew';
const PROJECT_ID = 'project-renew';
const NODE_ID = 'node-renew';
const OTHER_NODE_ID = 'node-other';
const INSTANT_NODE_ID = 'node-instant';
const WORKSPACE_ID = 'workspace-renew';
const OTHER_WORKSPACE_ID = 'workspace-other';
const INSTANT_WORKSPACE_ID = 'workspace-instant';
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

/** In-memory KV that honours expirationTtl (the expiry clock is not under test here). */
function testKv() {
  const store = new Map<string, string>();
  const kv = {
    get: async (key: string, options?: { type?: string } | string) => {
      const raw = store.get(key) ?? null;
      if (raw === null) return null;
      const type = typeof options === 'string' ? options : options?.type;
      return type === 'json' ? JSON.parse(raw) : raw;
    },
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return {
    kv,
    record(token: string): McpTokenData | null {
      const raw = store.get(`mcp:${token}`);
      return raw === undefined ? null : (JSON.parse(raw) as McpTokenData);
    },
    /** The token's own record expires, as KV's TTL would remove it. */
    expire(token: string): void {
      store.delete(`mcp:${token}`);
    },
    tokenCount(): number {
      return [...store.keys()].filter((key) => key.startsWith('mcp:')).length;
    },
  };
}

describe('MCP token renewal — real route, real SQL, real JWTs', () => {
  let sqlite: Database.Database;
  let env: Env;
  let kv: ReturnType<typeof testKv>;
  let app: Hono<{ Bindings: Env }>;

  function insertNode(id: string, runtime: string): void {
    sqlite
      .prepare(
        `INSERT INTO nodes
           (id, user_id, name, status, health_status, node_role, node_class, runtime,
            provider_instance_id, credential_source, last_heartbeat_at)
         VALUES (?, ?, ?, 'running', 'healthy', 'workspace', 'managed', ?, ?, 'user', ?)`
      )
      .run(id, USER_ID, `Node ${id}`, runtime, `vm-${id}`, new Date().toISOString());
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
    insertWorkspace(WORKSPACE_ID, NODE_ID);
    insertWorkspace(OTHER_WORKSPACE_ID, OTHER_NODE_ID);
    insertWorkspace(INSTANT_WORKSPACE_ID, INSTANT_NODE_ID);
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
  });

  afterEach(() => {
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
    expect(kv.record(MCP_TOKEN)?.renewedTo).toBeUndefined();
  });

  it('a token inside the lead gets a successor with a fresh lifetime and the verified generation; the old token keeps working', async () => {
    await storeSessionToken(MCP_TOKEN, 20 * HOUR_MS);
    const result = await renew(await nodeBody(MCP_TOKEN));
    expect(result.status).toBe(200);
    expect(result.json.renewed).toBe(true);
    const successor = result.json.token as string;
    expect(successor).not.toBe(MCP_TOKEN);

    const successorData = await validateActiveWorkspaceMcpToken(env, successor);
    expect(successorData?.callbackGeneration).toBe(GENERATION);
    expect(successorData?.agentSessionId).toBe('agent-session-renew');
    const freshExpiry = Date.parse(result.json.expiresAt as string);
    expect(Math.abs(freshExpiry - (Date.now() + LIFETIME_MS))).toBeLessThan(60_000);
    expect(Date.parse(result.json.previousExpiresAt as string)).toBeLessThan(freshExpiry);

    // Until the agent installs the successor, the session keeps using the old token.
    expect(await validateActiveWorkspaceMcpToken(env, MCP_TOKEN)).not.toBeNull();
    expect(kv.record(MCP_TOKEN)?.renewedTo?.successorToken).toBe(successor);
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
    kv.expire(MCP_TOKEN);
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
      expect(kv.record(MCP_TOKEN)?.renewedTo).toBeUndefined();
      expect(kv.tokenCount()).toBe(1);
      expect(quotaCount(INSTANT_WORKSPACE_ID)).toBe(0);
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
