import { readFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { exportPKCS8 } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../../src/services/node-agent', async () => ({
  ...(await vi.importActual<typeof import('../../src/services/node-agent')>(
    '../../src/services/node-agent'
  )),
  fetchNodeAgent: boundary.fetch,
}));

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { mcpRoutes } from '../../src/routes/mcp';
import type { JsonRpcResponse } from '../../src/routes/mcp/_helpers';
import { SECRET_EXEC_FAILURES } from '../../src/routes/mcp/secret-exec-failures';
import { encrypt } from '../../src/services/encryption';
import { IoTimeoutError } from '../../src/services/fetch-timeout';
import type { McpTokenData } from '../../src/services/mcp-token';
import { createSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';

let sqlite: Database.Database | undefined;
afterEach(() => {
  sqlite?.close();
  vi.clearAllMocks();
});

/** What the VM agent received in one call. */
function sent(call: number) {
  const [, , url, options] = boundary.fetch.mock.calls[call];
  const body = options.body ? JSON.parse(String(options.body)) : {};
  return { query: new URL(url).searchParams, body };
}

async function fixture() {
  sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE platform_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  sqlite.exec(`
    CREATE TABLE workspaces(id TEXT PRIMARY KEY,user_id TEXT,project_id TEXT,agent_profile_hint TEXT,status TEXT,node_id TEXT, callback_generation TEXT);
    CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,workspace_id TEXT,user_id TEXT,agent_profile_id TEXT,skill_id TEXT);
    CREATE TABLE agent_profiles(id TEXT PRIMARY KEY,project_id TEXT,user_id TEXT);
    CREATE TABLE skills(id TEXT PRIMARY KEY,project_id TEXT);
    INSERT INTO workspaces VALUES('ws','user','project',NULL,'running','node-1',NULL),('other-ws','other-user','other-project',NULL,'running','node-2',NULL);
    CREATE TABLE nodes(id TEXT PRIMARY KEY,user_id TEXT,status TEXT, callback_generation TEXT);
    INSERT INTO nodes VALUES('node-1','user','running',NULL),('node-2','other-user','running',NULL);
    INSERT INTO agent_sessions VALUES('session','ws','user','profile','skill'),('other-session','other-ws','other-user',NULL,NULL);
    INSERT INTO agent_profiles VALUES('profile','project','user');
    INSERT INTO skills VALUES('skill','project');
  `);
  // The MCP token lifecycle gate requires each workspace owner to be an active project member.
  createSchemaTables(sqlite, [schema.users, schema.projectMembers]);
  sqlite.exec(`
    INSERT INTO users (id, email, status) VALUES
      ('user', 'user@example.test', 'active'),
      ('other-user', 'other-user@example.test', 'active');
    INSERT INTO project_members (project_id, user_id, role, status) VALUES
      ('project', 'user', 'owner', 'active'),
      ('other-project', 'other-user', 'owner', 'active');
  `);
  for (const scope of ['project', 'profile', 'skill']) {
    sqlite.exec(
      `CREATE TABLE ${scope}_runtime_env_vars(id TEXT PRIMARY KEY,${scope}_id TEXT,env_key TEXT,stored_value TEXT,value_iv TEXT,is_secret INTEGER)`
    );
  }
  const encryptionKey = btoa('01234567890123456789012345678901');
  const legacyEncryptionKey = btoa('98765432109876543210987654321098');
  const cipher = await encrypt("synthetic-selected\n'$(exit 99)'", encryptionKey);
  sqlite
    .prepare('INSERT INTO project_runtime_env_vars VALUES(?,?,?,?,?,?)')
    .run('p-selected', 'project', 'SELECTED', 'invalid-overridden-cipher', 'iv', 1);
  sqlite
    .prepare('INSERT INTO profile_runtime_env_vars VALUES(?,?,?,?,?,?)')
    .run('profile-selected', 'profile', 'SELECTED', cipher.ciphertext, cipher.iv, 1);
  sqlite
    .prepare('INSERT INTO skill_runtime_env_vars VALUES(?,?,?,?,?,?)')
    .run('other', 'skill', 'OTHER', 'invalid-unselected-cipher', null, 1);
  sqlite
    .prepare('INSERT INTO project_runtime_env_vars VALUES(?,?,?,?,?,?)')
    .run('plain', 'project', 'PLAIN', 'nonsecret', null, 0);
  // Agent-collected secret expiry (migration 0236); NULL keeps these rows non-expiring.
  sqlite.exec('ALTER TABLE project_runtime_env_vars ADD COLUMN expires_at INTEGER');
  const keys = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  const pem = await exportPKCS8(keys.privateKey);
  const store = new Map<string, string>();
  const kv = {
    get: async (key: string) => {
      const value = store.get(key);
      return value ? JSON.parse(value) : null;
    },
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  };
  const env = {
    DATABASE: createSqliteD1(sqlite),
    KV: kv,
    ENCRYPTION_KEY: legacyEncryptionKey,
    CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
    JWT_PRIVATE_KEY: pem,
    BASE_DOMAIN: 'synthetic.example',
  } as unknown as Env;
  const token: McpTokenData = {
    taskId: 'task',
    workspaceId: 'ws',
    agentSessionId: 'session',
    userId: 'user',
    projectId: 'project',
    createdAt: new Date().toISOString(),
  };
  boundary.fetch.mockImplementation(async (_node, _env, _url, options) => {
    const payload = JSON.parse(String(options.body));
    return new Response(
      JSON.stringify({
        jobId: payload.jobId,
        status: 'completed',
        stdout: '[REDACTED]',
        stderr: '',
        exitCode: 0,
        timedOut: false,
        redacted: true,
        truncated: false,
        execution: {
          containerId: 'live-container',
          user: 'node',
          cwd: '/workspaces/repo',
          environmentMode: 'placeholder',
        },
      })
    );
  });
  return { env, token };
}

describe('HTTP MCP → real auth/D1/encryption → mock VM HTTP', () => {
  it('prefers the credential encryption key and resolves only the winning selected row and sends every other secret as a placeholder', async () => {
    const { env, token } = await fixture();
    const response = await callMcp(
      1,
      {
        argv: ['printf', '%s', 'literal $HOME'],
        secretNames: ['SELECTED'],
        idempotencyKey: 'attempt',
        env: { PROBE: 'plain-override' },
      },
      token,
      env,
      'start'
    );
    expect(response.error).toBeUndefined();
    expect(boundary.fetch).toHaveBeenCalledOnce();
    const options = boundary.fetch.mock.calls[0]![3];
    const payload = JSON.parse(String(options.body));
    expect(boundary.fetch.mock.calls[0]![5]).toEqual({
      noWakeContainer: true,
      recoverContainerOnTimeout: false,
    });
    expect(boundary.fetch.mock.calls[0]![0]).toBe('node-1');
    expect(boundary.fetch.mock.calls[0]![2]).toContain('/workspaces/ws/mcp/secret-exec');
    expect(payload).toMatchObject({
      agentSessionId: 'session',
      argv: ['printf', '%s', 'literal $HOME'],
      env: { PROBE: 'plain-override' },
    });
    expect(payload.managedEnv).toEqual([
      { key: 'SELECTED', value: "synthetic-selected\n'$(exit 99)'", isSecret: true },
      { key: 'PLAIN', value: 'nonsecret', isSecret: false },
      { key: 'OTHER', value: '__SAM_SECRET_REQUIRES_EXEC_WITH_SECRETS__OTHER__', isSecret: true },
    ]);
    expect(JSON.stringify(response)).not.toContain('synthetic-selected');
  });
  it.each([
    { agentSessionId: 'other-session' },
    { projectId: 'other-project' },
    { userId: 'other-user' },
  ])('denies wrong session/project/user before the private VM call', async (change) => {
    const { env, token } = await fixture();
    const response = await callMcp(
      1,
      { argv: ['true'], secretNames: ['SELECTED'] },
      { ...token, ...change },
      env,
      'start'
    );
    expect(response.error).toBeDefined();
    expect(boundary.fetch).not.toHaveBeenCalled();
  });
  it('rejects unknown selected names without touching invalid unselected ciphertext', async () => {
    const { env, token } = await fixture();
    const response = await callMcp(
      1,
      { argv: ['true'], secretNames: ['MISSING'] },
      token,
      env,
      'start'
    );
    expect(response.error).toBeDefined();
    expect(boundary.fetch).not.toHaveBeenCalled();
  });
});

describe('waiting for a quick command', () => {
  const run = { argv: ['true'], secretNames: [] };
  it('sends waitMs in the query string only, below the request timeout, and not as part of the request identity', async () => {
    const { env, token } = await fixture();
    for (const [id, waitMs] of [undefined, 3000, 600_000].entries()) {
      const args = { ...run, idempotencyKey: 'same', ...(waitMs === undefined ? {} : { waitMs }) };
      expect((await callMcp(id, args, token, env, 'start')).error).toBeUndefined();
    }
    expect([0, 1, 2].map((call) => sent(call).query.get('waitMs'))).toEqual([null, '3000', '7500']);
    // Older VM agents reject a body field they do not know.
    expect(sent(1).body).not.toHaveProperty('waitMs');
    expect(sent(1).body).toEqual(sent(0).body);
    const short = { ...env, WORKSPACE_TOOL_TIMEOUT_MS: '4000' } as Env;
    await callMcp(3, { ...run, idempotencyKey: 'short', waitMs: 3000 }, token, short, 'start');
    expect(sent(3).query.get('waitMs')).toBe('2000');
  });

  it('waits on status, and refuses the option on cancel', async () => {
    const { env, token } = await fixture();
    const jobId = `sx-${'a'.repeat(64)}`;
    boundary.fetch.mockResolvedValue(new Response('{}'));
    await callMcp(1, { jobId, waitMs: 2000 }, token, env, 'status');
    expect(Object.fromEntries(sent(0).query)).toEqual({
      agentSessionId: 'session',
      waitMs: '2000',
    });
    await callMcp(2, { jobId }, token, env, 'status');
    expect(Object.fromEntries(sent(1).query)).toEqual({ agentSessionId: 'session' });
    expect((await callMcp(3, { jobId, waitMs: 1 }, token, env, 'cancel')).error).toBeDefined();
    expect((await callMcp(4, { jobId, waitMs: -1 }, token, env, 'status')).error).toBeDefined();
    expect(boundary.fetch).toHaveBeenCalledTimes(2);
  });

  it('reports pattern redaction, and accepts older VM agents that do not', async () => {
    const { env, token } = await fixture();
    const jobId = `sx-${'a'.repeat(64)}`;
    const snapshot = {
      jobId,
      status: 'completed',
      stdout: '',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      redacted: false,
      truncated: false,
      execution: { containerId: '', user: '', cwd: '/', environmentMode: 'placeholder' },
    };
    for (const extra of [{ patternRedacted: true }, {}]) {
      boundary.fetch.mockResolvedValue(Response.json({ ...snapshot, ...extra }));
      const response = await callMcp(1, { jobId }, token, env, 'status');
      const { content } = response.result as { content: { text: string }[] };
      expect(JSON.parse(content[0].text)).toEqual({ ...snapshot, ...extra });
    }
  });
});

describe('a refusal from the VM agent', () => {
  const start = async (answer: Response) => {
    const { env, token } = await fixture();
    boundary.fetch.mockResolvedValue(answer);
    return (await callMcp(1, { argv: ['true'], secretNames: [] }, token, env, 'start')).error;
  };

  it('names every cause the VM agent can send', async () => {
    const source = readFileSync(
      new URL(
        '../../../../packages/vm-agent/internal/server/mcp_secret_exec_policy.go',
        import.meta.url
      ),
      'utf8'
    );
    const codes = [...source.matchAll(/secretExecCode\w+\s+= "(\w+)"/g)].map((match) => match[1]);
    expect(codes.length).toBeGreaterThan(5);
    expect(codes.sort()).toEqual(Object.keys(SECRET_EXEC_FAILURES).sort());
    for (const code of codes) {
      const error = await start(
        Response.json({ error: 'synthetic-remote', code }, { status: 409 })
      );
      expect(error?.message).toContain(`(${code})`);
      expect(error?.message).not.toContain('synthetic-remote');
    }
  });

  it.each([
    [429, 'plain text', 'node_busy'],
    [429, '{"error":"Execution capacity reached"}', 'node_busy'],
    [409, '{"error":"synthetic-remote"}', 'Secret execution unavailable'],
    [400, '{"error":"synthetic-remote","code":"toString"}', 'Secret execution unavailable'],
  ])('understands older VM agents: %s %s', async (status, body, expected) => {
    const error = await start(new Response(body, { status }));
    expect(error?.message).toContain(expected);
    expect(error?.message).not.toContain('synthetic-remote');
  });

  // The command may have started, and without the ID nobody could check it.
  it('names the job when a start has no certain outcome', async () => {
    const { env, token } = await fixture();
    const call = async (failure: () => Promise<Response>, operation: 'start' | 'status') => {
      boundary.fetch.mockReset().mockImplementation(failure);
      const jobId = `sx-${'a'.repeat(64)}`;
      const args = operation === 'start' ? { argv: ['true'], secretNames: [] } : { jobId };
      return (await callMcp(1, args, token, env, operation)).error?.message ?? '';
    };
    const timeout = async () => {
      throw new IoTimeoutError('Request timed out after 15000ms');
    };
    const refuse = (code: string) => async () => Response.json({ code }, { status: 503 });
    const named = (message: string) => message.includes(`jobId ${sent(0).body.jobId} `);

    expect(named(await call(timeout, 'start'))).toBe(true);
    expect(named(await call(refuse('storage_unavailable'), 'start'))).toBe(true);
    // The controls: these never started, and a status call already has its job.
    expect(await call(refuse('session_inactive'), 'start')).not.toContain('jobId');
    expect(await call(timeout, 'status')).toContain('did not answer in time');
    expect(await call(timeout, 'status')).not.toContain('jobId');
  });

  it('logs a code it knows and never other remote text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const logged = async (code: string) => {
      warn.mockClear();
      await start(Response.json({ code }, { status: 409 }));
      return JSON.stringify(warn.mock.calls);
    };
    expect(await logged('key_conflict')).toContain('key_conflict');
    const unknown = await logged('synthetic-remote');
    expect(unknown).toContain('secret_exec.failed');
    expect(unknown).not.toContain('synthetic-remote');
    warn.mockRestore();
  });
});

async function callMcp(
  id: number,
  args: Record<string, unknown>,
  token: McpTokenData,
  env: Env,
  operation: 'start' | 'status' | 'cancel'
): Promise<JsonRpcResponse> {
  await env.KV.put('mcp:synthetic-test-token', JSON.stringify(token));
  const tool =
    operation === 'start'
      ? 'exec_with_secrets'
      : operation === 'status'
        ? 'exec_with_secrets_status'
        : 'exec_with_secrets_cancel';
  const response = await mcpRoutes.request(
    '/',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer synthetic-test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      }),
    },
    env
  );
  return response.json();
}
