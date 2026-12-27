/**
 * The agent-key callback (`POST /api/workspaces/:id/agent-key`, real route) returns a model key
 * only for the agent type of the session that asks. One real SQLite database holds two
 * encrypted user keys, one per agent type, and the workspace's agent-session rows.
 *
 * Every refusal is paired with the owner path through the same fixture, and each refusal also
 * asserts that no credential table was queried, no task row was written and no session
 * attribution moved. The owner path shows those queries are visible to this recorder.
 */
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/services/jwt', () => ({
  verifyCallbackToken: vi.fn(async () => ({ workspace: 'w1', scope: 'workspace' })),
  signCallbackToken: vi.fn(),
  signCurrentWorkspaceCallbackToken: vi.fn(),
}));
vi.mock('../../src/services/project-data', () => ({ persistMessage: vi.fn(async () => 'notice') }));

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { AppError } from '../../src/middleware/error';
import { runtimeRoutes } from '../../src/routes/workspaces/runtime';
import { encrypt } from '../../src/services/encryption';
import { createAllSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';

const ENCRYPTION_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const NOW = '2026-12-27T00:00:00.000Z';
// Synthetic fixture keys, built at runtime so no secret-shaped literal sits in the source.
const CLAUDE_KEY = ['fixture', 'claude', 'key'].join('-');
const CODEX_KEY = ['fixture', 'codex', 'key'].join('-');

let sqlite: Database.Database;
let env: Env;
/** Every statement the route prepared on the D1 binding during the last request. */
let prepared: string[] = [];

/** The prepared statements that read a table holding stored credentials. */
function credentialQueries() {
  return prepared.filter((sql) =>
    /\b(credentials|platform_credentials|cc_credentials|cc_attachments)\b/i.test(sql)
  );
}

async function seedKey(id: string, agentType: string, provider: string, value: string) {
  const { ciphertext, iv } = await encrypt(value, ENCRYPTION_KEY);
  sqlite
    .prepare(
      `INSERT INTO credentials (id, user_id, provider, credential_type, agent_type, credential_kind,
         encrypted_token, iv, is_active, created_at, updated_at)
       VALUES (?, 'u1', ?, 'agent-api-key', ?, 'api-key', ?, ?, 1, ?, ?)`
    )
    .run(id, provider, agentType, ciphertext, iv, NOW, NOW);
}

function seedSession(
  id: string,
  agentType: string | null,
  status = 'running',
  workspace = 'w1',
  user = 'u1'
) {
  sqlite
    .prepare(
      `INSERT INTO agent_sessions (id, user_id, workspace_id, status, agent_type, agent_credential_generation)
       VALUES (?, ?, ?, ?, ?, 0)`
    )
    .run(id, user, workspace, status, agentType);
}

beforeEach(async () => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  const database = createSqliteD1(sqlite);
  const prepare = database.prepare.bind(database);
  database.prepare = (sql: string) => {
    prepared.push(sql);
    return prepare(sql);
  };
  env = {
    DATABASE: database,
    ENCRYPTION_KEY,
    BASE_DOMAIN: 'fixture.example',
    // Direct keys only: this suite is about which key leaves, not the model proxy.
    AI_PROXY_ENABLED: 'false',
    KV: { get: vi.fn(async () => null), put: vi.fn(async () => {}) },
  } as unknown as Env;
  sqlite.exec(`
    INSERT INTO users (id, email, role, status) VALUES ('u1', 'u1@example.com', 'user', 'active');
    INSERT INTO users (id, email, role, status) VALUES ('u2', 'u2@example.com', 'user', 'active');
    INSERT INTO projects (id, user_id, name, normalized_name, repository, default_branch, status, created_by, created_at, updated_at)
      VALUES ('p1', 'u1', 'P', 'p', 'acme/repo', 'main', 'active', 'u1', '${NOW}', '${NOW}');
    INSERT INTO nodes (id, user_id, status) VALUES ('n1', 'u1', 'running');
    INSERT INTO workspaces (id, user_id, node_id, project_id, status) VALUES ('w1', 'u1', 'n1', 'p1', 'running');
    INSERT INTO workspaces (id, user_id, node_id, project_id, status) VALUES ('w2', 'u1', 'n1', 'p1', 'running');
    INSERT INTO tasks (id, project_id, user_id, workspace_id, status) VALUES ('t1', 'p1', 'u1', 'w1', 'in_progress');
  `);
  await seedKey('cred-claude', 'claude-code', 'anthropic', CLAUDE_KEY);
  await seedKey('cred-codex', 'openai-codex', 'openai', CODEX_KEY);
});

afterEach(() => sqlite.close());

async function agentKey(body: Record<string, unknown>) {
  const app = new Hono<{ Bindings: Env }>();
  app.onError((err, c) =>
    err instanceof AppError
      ? c.json(err.toJSON(), err.statusCode)
      : c.json({ error: 'fixture_error', message: String(err) }, 500)
  );
  app.route('/api/workspaces', runtimeRoutes);
  prepared = [];
  const response = await app.request(
    '/api/workspaces/w1/agent-key',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture-callback', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} }
  );
  const text = await response.text();
  return { status: response.status, text };
}

function attribution(sessionId: string) {
  return sqlite
    .prepare(
      'SELECT agent_credential_reference AS ref, agent_credential_generation AS gen FROM agent_sessions WHERE id = ?'
    )
    .get(sessionId) as { ref: string | null; gen: number };
}

function taskCredentialSource() {
  return (
    sqlite.prepare("SELECT agent_credential_source AS source FROM tasks WHERE id = 't1'").get() as {
      source: string | null;
    }
  ).source;
}

function expectRefusedWithoutEffects(result: { status: number; text: string }, sessions: string[]) {
  expect(result.status).toBe(403);
  expect(result.text).not.toContain(CLAUDE_KEY);
  expect(result.text).not.toContain(CODEX_KEY);
  for (const id of sessions) expect(attribution(id)).toEqual({ ref: null, gen: 0 });
  expect(taskCredentialSource()).toBeNull();
  expect(credentialQueries()).toEqual([]);
}

describe('agent-key returns the key for the session agent type only', () => {
  it('owner path: a session gets the key for its own agent type', async () => {
    seedSession('s-claude', 'claude-code');
    const result = await agentKey({ agentType: 'claude-code', agentSessionId: 's-claude' });
    expect(result.status).toBe(200);
    expect(JSON.parse(result.text).apiKey).toBe(CLAUDE_KEY);
    expect(attribution('s-claude').gen).toBe(1);
    expect(credentialQueries().length).toBeGreaterThan(0);
  });

  it('refuses a different agent type for the same session, before any credential is used', async () => {
    seedSession('s-claude', 'claude-code');
    const result = await agentKey({ agentType: 'openai-codex', agentSessionId: 's-claude' });
    expectRefusedWithoutEffects(result, ['s-claude']);
  });

  describe('through the platform model proxy (writes the task credential source)', () => {
    beforeEach(() => {
      // The proxy path is the one that records the task's credential source before it
      // answers, so a refusal here proves the check runs before anything is written.
      env = {
        ...env,
        AI_PROXY_ENABLED: undefined,
        AI_GATEWAY_ID: 'fixture-gateway',
        CF_ACCOUNT_ID: 'fixture-account',
      } as unknown as Env;
      sqlite.prepare("DELETE FROM credentials WHERE id = 'cred-codex'").run();
      sqlite
        .prepare(
          `INSERT INTO agent_settings (id, user_id, agent_type, provider_mode, created_at, updated_at)
           VALUES ('as-codex', 'u1', 'openai-codex', 'sam', 0, 0)`
        )
        .run();
    });

    it('owner path: a codex session gets the platform proxy and the task records it', async () => {
      seedSession('s-codex', 'openai-codex');
      const result = await agentKey({ agentType: 'openai-codex', agentSessionId: 's-codex' });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.text).apiKey).toBe('__platform_proxy__');
      expect(taskCredentialSource()).toBe('platform');
    });

    it('refuses a claude session asking for the codex proxy, before the task is written', async () => {
      seedSession('s-claude', 'claude-code');
      const result = await agentKey({ agentType: 'openai-codex', agentSessionId: 's-claude' });
      expectRefusedWithoutEffects(result, ['s-claude']);
    });
  });

  // A live codex session exists, so dropping the id and falling back to the workspace-wide
  // comparison would admit the request.
  it('refuses a session id that does not exist', async () => {
    seedSession('s-codex', 'openai-codex');
    const result = await agentKey({ agentType: 'openai-codex', agentSessionId: 's-missing' });
    expectRefusedWithoutEffects(result, ['s-codex']);
  });

  // Project workspaces and workspaces with no project take different lookups before the
  // credential read, so both shapes are run.
  describe.each([
    { shape: 'a project workspace', unlink: false },
    { shape: 'a workspace with no project', unlink: true },
  ])('session ids outside $shape and user', ({ unlink }) => {
    beforeEach(() => {
      if (unlink) sqlite.exec("UPDATE workspaces SET project_id = NULL WHERE id = 'w1'");
      seedSession('s-codex', 'openai-codex');
    });

    it('owner path: its own session gets the key', async () => {
      const result = await agentKey({ agentType: 'openai-codex', agentSessionId: 's-codex' });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.text).apiKey).toBe(CODEX_KEY);
    });

    it("refuses a session id that is another workspace's", async () => {
      seedSession('s-other', 'openai-codex', 'running', 'w2');
      const result = await agentKey({ agentType: 'openai-codex', agentSessionId: 's-other' });
      expectRefusedWithoutEffects(result, ['s-codex', 's-other']);
    });

    it("refuses a session id that is another user's in this workspace", async () => {
      seedSession('s-codex-u2', 'openai-codex', 'running', 'w1', 'u2');
      const result = await agentKey({ agentType: 'openai-codex', agentSessionId: 's-codex-u2' });
      expectRefusedWithoutEffects(result, ['s-codex', 's-codex-u2']);
    });
  });

  it('allows any type for a session with no recorded agent type (the browser picks it)', async () => {
    seedSession('s-unset', null);
    const result = await agentKey({ agentType: 'openai-codex', agentSessionId: 's-unset' });
    expect(result.status).toBe(200);
    expect(JSON.parse(result.text).apiKey).toBe(CODEX_KEY);
  });

  // VM agents built before 2026-09-13 (f78831c43, archive/pre-fresh-root-2026-12) send
  // `{ agentType }` only; rented servers keep their agent for life. Their own session row is
  // inserted `running` before the agent starts (agent-sessions.ts, agent-session-bootstrap.ts),
  // so a normal start always finds its own live session.
  describe('agents that send no session id (builds before 2026-09-13)', () => {
    it('old-build start: allowed when its own live session runs the requested type', async () => {
      seedSession('s-claude', 'claude-code');
      const result = await agentKey({ agentType: 'claude-code' });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.text).apiKey).toBe(CLAUDE_KEY);
    });

    it('refuses when every live session runs a different type', async () => {
      seedSession('s-claude', 'claude-code');
      const result = await agentKey({ agentType: 'openai-codex' });
      expectRefusedWithoutEffects(result, ['s-claude']);
    });

    it('only live sessions count: a stopped session of the requested type does not admit it', async () => {
      seedSession('s-claude', 'claude-code');
      seedSession('s-codex-old', 'openai-codex', 'stopped');
      const result = await agentKey({ agentType: 'openai-codex' });
      expectRefusedWithoutEffects(result, ['s-claude', 's-codex-old']);
    });

    it('old-build start: allowed when its only live session has no recorded type', async () => {
      seedSession('s-unset', null);
      const result = await agentKey({ agentType: 'openai-codex' });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.text).apiKey).toBe(CODEX_KEY);
    });

    it('old-build start: allowed beside a sibling session of another type', async () => {
      seedSession('s-claude', 'claude-code');
      seedSession('s-codex', 'openai-codex');
      const result = await agentKey({ agentType: 'openai-codex' });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.text).apiKey).toBe(CODEX_KEY);
    });

    it('allows a live session with no recorded type', async () => {
      seedSession('s-claude', 'claude-code');
      seedSession('s-unset', null);
      const result = await agentKey({ agentType: 'openai-codex' });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.text).apiKey).toBe(CODEX_KEY);
    });

    it('a recovering session counts as live: its type is admitted', async () => {
      seedSession('s-codex', 'openai-codex', 'recovery');
      const result = await agentKey({ agentType: 'openai-codex' });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.text).apiKey).toBe(CODEX_KEY);
    });

    // Discriminating partner of the case above: with only a recovering session of another type,
    // ignoring 'recovery' would read as "no live sessions" and admit anything.
    it('a recovering session of another type is the only live one: its type alone is admitted', async () => {
      seedSession('s-claude', 'claude-code', 'recovery');
      expectRefusedWithoutEffects(await agentKey({ agentType: 'openai-codex' }), ['s-claude']);
      const owner = await agentKey({ agentType: 'claude-code' });
      expect(owner.status).toBe(200);
      expect(JSON.parse(owner.text).apiKey).toBe(CLAUDE_KEY);
    });

    // Scoping attacks on the no-session-id lookup: a live session of the requested type in another
    // workspace, or under another user in this workspace, must not admit the request.
    it("refuses on the strength of another workspace's live session", async () => {
      seedSession('s-claude', 'claude-code');
      seedSession('s-codex-w2', 'openai-codex', 'running', 'w2');
      const result = await agentKey({ agentType: 'openai-codex' });
      expectRefusedWithoutEffects(result, ['s-claude', 's-codex-w2']);
    });

    it("refuses on the strength of another user's live session in this workspace", async () => {
      seedSession('s-claude', 'claude-code');
      seedSession('s-codex-u2', 'openai-codex', 'running', 'w1', 'u2');
      const result = await agentKey({ agentType: 'openai-codex' });
      expectRefusedWithoutEffects(result, ['s-claude', 's-codex-u2']);
    });

    it('allows a workspace with no live session (nothing to compare against)', async () => {
      const result = await agentKey({ agentType: 'openai-codex' });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.text).apiKey).toBe(CODEX_KEY);
    });
  });
});
