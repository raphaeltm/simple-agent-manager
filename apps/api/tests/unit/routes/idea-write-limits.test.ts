/** Idea writes through both real HTTP/MCP adapters, with real SQLite mutations.
 * Authentication lifecycle and ProjectData activity are separate boundaries; neither idea
 * operation, Connector execution/idempotency nor SQL content handling is mocked here.
 */
import { readFileSync } from 'node:fs';

import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { connectorMcpRoutes } from '../../../src/routes/connector-mcp';
import { mcpRoutes } from '../../../src/routes/mcp';
import { __resetAdminSettingsCacheForTest } from '../../../src/services/admin-settings';
import { __resetPlatformConfigCacheForTest } from '../../../src/services/platform-config';
import { createAdminSettingsEnv } from '../../helpers/admin-settings-env';
import { createSchemaTables } from '../../helpers/sqlite-d1';

vi.mock('../../../src/services/mcp-token-lifecycle', async () => {
  const { validateMcpToken } = await import('../../../src/services/mcp-token');
  return {
    validateActiveWorkspaceMcpToken: (env: { KV: KVNamespace }, token: string) =>
      validateMcpToken(env.KV, token, env),
  };
});
vi.mock('../../../src/services/connector-oauth', () => ({
  authenticateConnectorOAuth: async () => ({
    userId: 'owner',
    via: 'connector',
    clientName: 'Idea limits test',
    scopes: new Set(['sam.read', 'sam.write']),
  }),
}));
vi.mock('../../../src/services/project-data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/project-data')>()),
  recordActivityEvent: vi.fn(async () => 'activity'),
}));

const CONTENT_CAP = 64;
const TITLE_CAP = 20;
const PROJECT = 'idea-limits';
const IDEA = 'existing-idea';
const execution = {
  waitUntil: (promise: Promise<unknown>) => void promise.catch(() => undefined),
  passThroughOnException() {},
} as unknown as ExecutionContext;

type RpcBody = {
  error?: { code: number; message: string; data?: unknown };
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: { data: Record<string, unknown> };
  };
};
let sqlite: Database.Database;
let env: Env;
let sequence = 0;

beforeEach(async () => {
  __resetAdminSettingsCacheForTest();
  __resetPlatformConfigCacheForTest();
  ({ sqlite, env } = createAdminSettingsEnv({
    BASE_DOMAIN: 'test.example.com',
    MCP_IDEA_CONTENT_MAX_LENGTH: String(CONTENT_CAP),
    MCP_IDEA_TITLE_MAX_LENGTH: String(TITLE_CAP),
  }));
  createSchemaTables(sqlite, [
    schema.users,
    schema.projects,
    schema.projectMembers,
    schema.tasks,
    schema.taskStatusEvents,
  ]);
  for (const migration of ['0191_connector_execution.sql', '0189_cli_operation_receipts.sql']) {
    sqlite.exec(
      readFileSync(new URL(`../../../src/db/migrations/${migration}`, import.meta.url), 'utf8')
    );
  }
  sqlite.exec(`
    INSERT INTO users (id, email, role, status) VALUES ('owner', 'owner@example.test', 'user', 'active');
    INSERT INTO projects (id, user_id, name) VALUES ('${PROJECT}', 'owner', 'Idea limits');
    INSERT INTO project_members (project_id, user_id, role, status) VALUES ('${PROJECT}', 'owner', 'owner', 'active');
    INSERT INTO tasks (id, project_id, user_id, title, description, status, is_idea, priority, updated_at)
      VALUES ('${IDEA}', '${PROJECT}', 'owner', 'Original title', 'Original content', 'draft', 1, 3, '2026-12-01');
  `);
  await env.KV.put(
    'mcp:idea-test',
    JSON.stringify({
      workspaceId: 'ws-idea-test',
      projectId: PROJECT,
      taskId: 'test-task',
      userId: 'owner',
      createdAt: new Date().toISOString(),
    })
  );
});
afterEach(() => sqlite.close());

function row() {
  return sqlite
    .prepare('SELECT title, description, status, priority, updated_at FROM tasks WHERE id = ?')
    .get(IDEA);
}
function setContent(content: string | null) {
  sqlite.prepare('UPDATE tasks SET description = ? WHERE id = ?').run(content, IDEA);
}

for (const surface of ['workspace MCP', 'Connector'] as const) {
  async function call(
    method: 'create' | 'update' | 'list',
    args: Record<string, unknown>,
    requestKey?: string
  ) {
    const connector = surface === 'Connector';
    const res = await (connector ? connectorMcpRoutes : mcpRoutes).request(
      'https://api.test.example.com/',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${connector ? 'oauth-test' : 'idea-test'}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: ++sequence,
          method: 'tools/call',
          params: {
            name: connector
              ? method === 'list'
                ? 'sam_ideas_search'
                : `sam_idea_${method}`
              : method === 'list'
                ? 'ideas_read'
                : 'ideas_write',
            arguments: connector
              ? {
                  projectId: PROJECT,
                  ...(method === 'list'
                    ? {}
                    : { requestKey: requestKey ?? `idea-limits-${sequence}` }),
                  ...args,
                }
              : { method, ...args },
          },
        }),
      },
      env,
      execution
    );
    expect(res.status, await res.clone().text()).toBe(200);
    const text = await res.text();
    const body = JSON.parse(
      text.startsWith('event:') ? text.split('\ndata: ')[1]!.trim() : text
    ) as RpcBody;
    return body;
  }
  function expectRefused(body: RpcBody, field: 'title' | 'content', cap: number) {
    expect(body.error ?? body.result?.isError, JSON.stringify(body)).toBeTruthy();
    const details = body.error?.message ?? body.result?.content?.[0]?.text ?? '';
    expect(details).toMatch(new RegExp(field, 'i'));
    expect(details).toContain(String(cap));
    if (field === 'content') expect(details).toMatch(/note/i);
    expect(JSON.stringify(body)).not.toContain('"updated":true');
  }
  function success(body: RpcBody) {
    expect(body.error, JSON.stringify(body)).toBeUndefined();
    expect(body.result?.isError, JSON.stringify(body)).not.toBe(true);
    return surface === 'Connector'
      ? body.result!.structuredContent!.data
      : (JSON.parse(body.result!.content![0]!.text) as Record<string, unknown>);
  }

  describe(`${surface} idea write limits`, () => {
    it.each([
      ['at cap', CONTENT_CAP, 'more'],
      ['separator alone overflows', CONTENT_CAP - 1, 'x'],
    ])('refuses append %s and preserves every supplied field', async (_label, length, content) => {
      setContent('a'.repeat(length));
      const before = row();
      const body = await call('update', {
        ideaId: IDEA,
        content,
        title: 'Should not change',
        priority: 8,
        status: 'completed',
      });
      expectRefused(body, 'content', CONTENT_CAP);
      expect(row()).toEqual(before);
      expect(sqlite.prepare('SELECT count(*) AS n FROM task_status_events').get()).toEqual({
        n: 0,
      });
    });

    it('still lists an idea whose existing content is at the cap', async () => {
      setContent('a'.repeat(CONTENT_CAP));
      const listed = success(await call('list', {}));
      expect(listed.count).toBe(1);
      expect(listed.ideas).toEqual([
        expect.objectContaining({ ideaId: IDEA, title: 'Original title' }),
      ]);
    });

    it('counts UTF-16 units consistently for create and append boundaries', async () => {
      const exact = '😀'.repeat(32);
      const created = success(await call('create', { title: 'Unicode plan', content: exact }));
      expect(
        sqlite.prepare('SELECT description FROM tasks WHERE id = ?').get(created.ideaId)
      ).toEqual({ description: exact });
      expectRefused(
        await call('create', { title: 'Unicode overflow', content: `${exact}x` }),
        'content',
        CONTENT_CAP
      );
      expect(sqlite.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 2 });
      // SQLite length() counts this as 31 characters, while JS and the documented
      // write limit count 62 UTF-16 units: adding two LF and x must therefore fail.
      setContent('😀'.repeat(31));
      const before = row();
      expectRefused(await call('update', { ideaId: IDEA, content: 'x' }), 'content', CONTENT_CAP);
      expect(row()).toEqual(before);
    });

    it('refuses oversize create content without creating a partial idea', async () => {
      const body = await call('create', {
        title: 'New idea',
        content: 'a'.repeat(CONTENT_CAP + 1),
      });
      expectRefused(body, 'content', CONTENT_CAP);
      expect(sqlite.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 1 });
    });

    it.each(['create', 'update'] as const)('refuses oversize %s title', async (method) => {
      const before = row();
      const body = await call(method, {
        ...(method === 'update' ? { ideaId: IDEA, append: false } : {}),
        title: 't'.repeat(TITLE_CAP + 1),
        content: 'Valid content',
        priority: 8,
      });
      expectRefused(body, 'title', TITLE_CAP);
      expect(row()).toEqual(before);
      expect(sqlite.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 1 });
    });

    it('refuses oversize replacement without changing the existing plan', async () => {
      const before = row();
      const body = await call('update', {
        ideaId: IDEA,
        content: 'r'.repeat(CONTENT_CAP + 1),
        append: false,
        title: 'Should not change',
      });
      expectRefused(body, 'content', CONTENT_CAP);
      expect(row()).toEqual(before);
    });

    it('preserves ordinary create, append and replace behavior below the cap', async () => {
      const created = success(await call('create', { title: 'New idea', content: 'New plan' }));
      expect(
        sqlite.prepare('SELECT title, description FROM tasks WHERE id = ?').get(created.ideaId)
      ).toEqual({
        title: 'New idea',
        description: 'New plan',
      });
      expect(success(await call('update', { ideaId: IDEA, content: 'Next step' }))).toMatchObject({
        updated: true,
        ideaId: IDEA,
        updatedFields: ['description'],
      });
      expect(row()).toMatchObject({ description: 'Original content\n\nNext step' });
      expect(
        success(await call('update', { ideaId: IDEA, content: 'Replacement', append: false }))
      ).toMatchObject({ updated: true });
      expect(row()).toMatchObject({ description: 'Replacement', title: 'Original title' });
    });

    it('accepts create, title and replacement exactly at their configured limits', async () => {
      const title = 't'.repeat(TITLE_CAP);
      const content = 'c'.repeat(CONTENT_CAP);
      const created = success(await call('create', { title, content }));
      expect(
        sqlite.prepare('SELECT title, description FROM tasks WHERE id = ?').get(created.ideaId)
      ).toEqual({ title, description: content });
      success(await call('update', { ideaId: IDEA, title, content, append: false }));
      expect(row()).toMatchObject({ title, description: content });
    });

    it('accepts an append that fits exactly, including both separator characters', async () => {
      setContent('a'.repeat(CONTENT_CAP - 3));
      success(await call('update', { ideaId: IDEA, content: 'b' }));
      expect(row()).toMatchObject({ description: `${'a'.repeat(CONTENT_CAP - 3)}\n\nb` });
    });

    it('allows only one overlapping fitting append and records only its status event', async () => {
      setContent('a'.repeat(CONTENT_CAP - 3));
      const database = env.DATABASE;
      let reads = 0;
      let release!: () => void;
      const bothRead = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Hold both HTTP calls after the actual SELECT has read the same old description.
      // The final UPDATE predicate, not an incidental JavaScript scheduling order, must
      // decide the winner. Every mutation still executes on the shared SQLite engine.
      env.DATABASE = {
        ...database,
        prepare(sql: string) {
          const statement = database.prepare(sql);
          if (
            !sql.startsWith('SELECT id, title, description, status, priority, is_idea FROM tasks')
          )
            return statement;
          return {
            ...statement,
            bind(...values: unknown[]) {
              const bound = statement.bind(...values);
              return {
                ...bound,
                async first() {
                  const value = await bound.first();
                  reads += 1;
                  if (reads === 2) release();
                  await bothRead;
                  return value;
                },
              };
            },
          } as D1PreparedStatement;
        },
      } as D1Database;
      const contenders = [
        { content: 'b', title: 'Contender B', priority: 8 },
        { content: 'c', title: 'Contender C', priority: 9 },
      ];
      const responses = await Promise.all(
        contenders.map((input, index) =>
          call('update', { ideaId: IDEA, status: 'completed', ...input }, `race-${index}`)
        )
      );
      const refused = responses.map((body) => Boolean(body.error ?? body.result?.isError));
      expect(refused.filter(Boolean)).toHaveLength(1);
      const winner = refused.indexOf(false);
      success(responses[winner]!);
      const failure = responses[refused.indexOf(true)]!;
      expect(failure.error?.message ?? failure.result?.content?.[0]?.text).toMatch(
        /changed.*retry.*note/i
      );
      expect(row()).toMatchObject({
        title: contenders[winner]!.title,
        priority: contenders[winner]!.priority,
        status: 'completed',
        description: `${'a'.repeat(CONTENT_CAP - 3)}\n\n${contenders[winner]!.content}`,
      });
      expect(sqlite.prepare('SELECT count(*) AS n FROM task_status_events').get()).toEqual({
        n: 1,
      });
      if (surface === 'Connector') {
        expect(sqlite.prepare('SELECT state FROM cli_operation_receipts').all()).toEqual([
          { state: 'completed' },
        ]);
        // A proven no-effect conflict must release its key. After another writer shortens
        // the plan, the identical rejected request can safely retry with that same key.
        env.DATABASE = database;
        setContent('Short plan');
        const loser = refused.indexOf(true);
        const retryArgs = { ideaId: IDEA, status: 'completed', ...contenders[loser]! };
        success(await call('update', retryArgs, `race-${loser}`));
        expect(row()).toMatchObject({
          description: `Short plan\n\n${contenders[loser]!.content}`,
          title: contenders[loser]!.title,
          priority: contenders[loser]!.priority,
        });
        expect(sqlite.prepare('SELECT state FROM cli_operation_receipts').all()).toEqual([
          { state: 'completed' },
          { state: 'completed' },
        ]);
        const afterRetry = row();
        success(await call('update', retryArgs, `race-${loser}`));
        expect(row()).toEqual(afterRetry);
        expect(sqlite.prepare('SELECT count(*) AS n FROM task_status_events').get()).toEqual({
          n: 2,
        });
      }
    });

    it.each([null, ''])('preserves append behavior for existing content %s', async (existing) => {
      setContent(existing);
      success(await call('update', { ideaId: IDEA, content: 'Plan' }));
      expect(row()).toMatchObject({ description: existing === null ? 'Plan' : '\n\nPlan' });
    });
  });
}
