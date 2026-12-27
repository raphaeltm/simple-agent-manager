import { env } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { createInstrumentedLogger, serializeError } from '../../src/lib/logger';
import { markTaskSubmitOperation } from '../../src/lib/task-submit-diagnostics';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { errors } from '../../src/middleware/error';
import { persistErrorBatch, queryErrors } from '../../src/services/observability';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function executionContext(pending: Promise<unknown>[]): ExecutionContext {
  return {
    waitUntil(promise) {
      pending.push(promise);
    },
    passThroughOnException() {},
  } as ExecutionContext;
}

function errorApp(errorFactory: () => Error): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  app.onError(handleAppError);
  app.get('/api/projects/:projectId/tasks/:taskId/sessions/:sessionId/fail', () => {
    throw errorFactory();
  });
  app.get('/api/nodes/:id/fail', () => {
    throw errorFactory();
  });
  app.get('/api/workspaces/:id/fail', () => {
    throw errorFactory();
  });
  app.get('/api/bootstrap/:token', () => {
    throw errorFactory();
  });
  app.get('/api/notifications/ws', () => {
    throw errorFactory();
  });
  app.post('/api/admin/observability/logs/ingest', () => {
    throw errorFactory();
  });
  return app;
}

beforeEach(async () => {
  await env.OBSERVABILITY_DATABASE.prepare('DELETE FROM platform_errors').run();
});

describe('global app.onError observability persistence', () => {
  it('persists a credential-bearing request path with the credential segment redacted', async () => {
    const pending: Promise<unknown>[] = [];
    // A bootstrap-token-shaped value made at runtime; not a real credential.
    const secret = `bootstrap-${crypto.randomUUID()}`;
    const app = errorApp(() => new Error('route exploded'));
    const response = await app.fetch(
      new Request(`https://api.test.example.com/api/bootstrap/${secret}`),
      env,
      executionContext(pending)
    );
    expect(response.status).toBe(500);
    await Promise.all(pending);

    const rows = await env.OBSERVABILITY_DATABASE.prepare(
      'SELECT message, stack, context FROM platform_errors'
    ).all<{ message: string; stack: string | null; context: string }>();
    expect(rows.results).toHaveLength(1);
    const context = JSON.parse(rows.results[0]!.context) as { path?: string };
    expect(context.path).toBe('/api/bootstrap/[REDACTED]');
    expect(JSON.stringify(rows.results)).not.toContain(secret);
  });

  it('round-trips one requestId through the 5xx response and persisted row', async () => {
    const pending: Promise<unknown>[] = [];
    const app = errorApp(() => new Error('route exploded'));
    const response = await app.fetch(
      new Request(
        'https://api.test.example.com/api/projects/project-1/tasks/task-1/sessions/session-1/fail'
      ),
      env,
      executionContext(pending)
    );

    expect(response.status).toBe(500);
    const body = await response.json<{ requestId: string; message: string }>();
    expect(body.message).toBe('Internal server error');
    expect(body.requestId).toMatch(UUID_PATTERN);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);

    const row = await env.OBSERVABILITY_DATABASE.prepare(
      `SELECT source, level, task_id, session_id, context
       FROM platform_errors WHERE task_id = ?`
    )
      .bind('task-1')
      .first<{
        source: string;
        level: string;
        task_id: string;
        session_id: string;
        context: string;
      }>();
    expect(row).toMatchObject({
      source: 'api',
      level: 'error',
      task_id: 'task-1',
      session_id: 'session-1',
    });
    expect(JSON.parse(row!.context)).toEqual({
      requestId: body.requestId,
      path: '/api/projects/project-1/tasks/task-1/sessions/session-1/fail',
      method: 'GET',
      status: 500,
      taskId: 'task-1',
      sessionId: 'session-1',
      projectId: 'project-1',
    });
  });

  it('persists only an allowlisted cause code for a real Drizzle/D1 failure', async () => {
    const canary = 'private-parameter-with-no-token-pattern';
    const pending: Promise<unknown>[] = [];
    const app = new Hono<{ Bindings: Env }>();
    app.onError(handleAppError);
    app.get('/fail', async (c) => {
      const db = drizzle(c.env.DATABASE, { schema });
      try {
        await db.insert(schema.tasks).values({
          id: crypto.randomUUID(),
          projectId: 'nonexistent-project',
          userId: 'nonexistent-user',
          title: canary,
          createdBy: 'nonexistent-user',
        });
      } catch (error) {
        markTaskSubmitOperation(error, 'task_insert');
        // An outer boundary must not overwrite the more precise inner label.
        markTaskSubmitOperation(error, 'route_project_authorization');
        createInstrumentedLogger(c.env.OBSERVABILITY_DATABASE, (p) => pending.push(p), c.env).error(
          'query_failure',
          serializeError(error)
        );
        throw error;
      }
      return c.json({ unexpected: true });
    });
    const response = await app.fetch(
      new Request('https://api.test.example.com/fail'),
      env,
      executionContext(pending)
    );
    expect(response.status).toBe(500);
    const body = await response.json<{ requestId: string }>();
    await Promise.all(pending);
    const rows = await env.OBSERVABILITY_DATABASE.prepare(
      'SELECT message, stack, context FROM platform_errors'
    ).all<{ message: string; stack: string | null; context: string }>();
    expect(rows.results).toHaveLength(2);
    const requestRow = rows.results.find(
      (row) => JSON.parse(row.context).requestId === body.requestId
    );
    expect(JSON.parse(requestRow!.context).failingOperation).toBe('task_insert');
    expect(JSON.parse(requestRow!.context).d1Category).toBe('constraint_foreignkey');
    for (const row of rows.results) {
      expect(JSON.parse(row.context).causeCode).toMatch(/^SQLITE_CONSTRAINT(?:_FOREIGNKEY)?$/);
      expect(JSON.stringify(row)).not.toContain(canary);
      expect(JSON.stringify(row)).not.toContain('nonexistent-project');
    }
  });

  it('ignores an untrusted serializable operation property on an error', async () => {
    const pending: Promise<unknown>[] = [];
    const error = Object.assign(new Error('ordinary error'), { failingOperation: 'task_insert' });
    const response = await errorApp(() => error).fetch(
      new Request('https://api.test.example.com/api/nodes/node-1/fail'),
      env,
      executionContext(pending)
    );
    expect(response.status).toBe(500);
    await Promise.all(pending);
    const row = await env.OBSERVABILITY_DATABASE.prepare(
      'SELECT context FROM platform_errors'
    ).first<{ context: string }>();
    expect(JSON.parse(row!.context)).not.toHaveProperty('failingOperation');
  });

  it.each([
    ['D1_ERROR: D1 DB is overloaded. Requests queued for too long.', 'D1_OVERLOADED'],
    ['D1_ERROR: Network connection lost.', 'D1_NETWORK'],
    [
      'D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.',
      'D1_TIMEOUT',
    ],
    ['unknown-private-cause', undefined],
  ])('stores safe cause classification for %s', async (cause, expectedCode) => {
    const pending: Promise<unknown>[] = [];
    const app = errorApp(
      () => new Error('Failed query: select ?\nparams: private-canary', { cause: new Error(cause) })
    );
    const response = await app.fetch(
      new Request('https://api.example.com/api/workspaces/ws/fail'),
      env,
      executionContext(pending)
    );
    expect(response.status).toBe(500);
    await Promise.all(pending);
    const row = await env.OBSERVABILITY_DATABASE.prepare(
      'SELECT message, stack, context FROM platform_errors LIMIT 1'
    ).first<{ message: string; stack: string | null; context: string }>();
    expect(JSON.parse(row!.context).causeCode).toBe(expectedCode);
    expect(JSON.parse(row!.context).d1Category).toBe(expectedCode ? 'd1_transient' : undefined);
    expect(row!.stack).toBeNull();
    expect(row!.message).toBe('Failed query: [REDACTED]');
    expect(JSON.stringify(row)).not.toContain('private');
    expect(JSON.stringify(row)).not.toContain(cause);
  });

  it('redacts secrets and bounds persisted message and stack lengths', async () => {
    const secret = `sk-ant-${'A'.repeat(24)}`;
    const pending: Promise<unknown>[] = [];
    const app = errorApp(() => {
      const error = new Error(`${secret}:${'m'.repeat(200)}`);
      error.stack = `${secret}:${'s'.repeat(300)}`;
      return error;
    });
    const bindings = {
      OBSERVABILITY_DATABASE: env.OBSERVABILITY_DATABASE,
      OBSERVABILITY_ERROR_MESSAGE_MAX_LENGTH: '32',
      OBSERVABILITY_ERROR_STACK_MAX_LENGTH: '48',
    } as Env;

    const response = await app.fetch(
      new Request(
        'https://api.test.example.com/api/projects/project-1/tasks/task-1/sessions/session-1/fail'
      ),
      bindings,
      executionContext(pending)
    );
    expect(response.status).toBe(500);
    await Promise.all(pending);

    const row = await env.OBSERVABILITY_DATABASE.prepare(
      'SELECT message, stack FROM platform_errors LIMIT 1'
    ).first<{ message: string; stack: string }>();
    expect(row!.message.length).toBeLessThanOrEqual(35);
    expect(row!.stack.length).toBeLessThanOrEqual(51);
    expect(row!.message).toContain('[REDACTED]');
    expect(row!.stack).toContain('[REDACTED]');
    expect(JSON.stringify(row)).not.toContain(secret);
  });

  it('derives node and workspace correlation from conventional :id route params', async () => {
    const pending: Promise<unknown>[] = [];
    const app = errorApp(() => new Error('route exploded'));
    const [nodeResponse, workspaceResponse] = await Promise.all([
      app.fetch(
        new Request('https://api.test.example.com/api/nodes/node-1/fail'),
        env,
        executionContext(pending)
      ),
      app.fetch(
        new Request('https://api.test.example.com/api/workspaces/workspace-1/fail'),
        env,
        executionContext(pending)
      ),
    ]);
    expect(nodeResponse.status).toBe(500);
    expect(workspaceResponse.status).toBe(500);
    await Promise.all(pending);

    const rows = await env.OBSERVABILITY_DATABASE.prepare(
      'SELECT node_id, workspace_id FROM platform_errors ORDER BY node_id DESC'
    ).all<{ node_id: string | null; workspace_id: string | null }>();
    expect(rows.results).toEqual(
      expect.arrayContaining([
        { node_id: 'node-1', workspace_id: null },
        { node_id: null, workspace_id: 'workspace-1' },
      ])
    );
  });

  it('does not persist 4xx AppErrors or add a requestId to their response', async () => {
    const pending: Promise<unknown>[] = [];
    const app = errorApp(() => errors.badRequest('invalid request'));
    const response = await app.fetch(
      new Request(
        'https://api.test.example.com/api/projects/project-1/tasks/task-1/sessions/session-1/fail'
      ),
      env,
      executionContext(pending)
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'BAD_REQUEST', message: 'invalid request' });
    expect(pending).toHaveLength(0);
    expect(
      await env.OBSERVABILITY_DATABASE.prepare(
        'SELECT COUNT(*) AS count FROM platform_errors'
      ).first('count')
    ).toBe(0);
  });

  it('returns the original 5xx response when observability persistence fails', async () => {
    const pending: Promise<unknown>[] = [];
    const app = errorApp(() => new Error('primary failure'));
    const brokenDatabase = {
      prepare() {
        throw new Error('observability unavailable');
      },
    } as unknown as D1Database;

    const response = await app.fetch(
      new Request(
        'https://api.test.example.com/api/projects/project-1/tasks/task-1/sessions/session-1/fail'
      ),
      { OBSERVABILITY_DATABASE: brokenDatabase } as Env,
      executionContext(pending)
    );

    expect(response.status).toBe(500);
    expect((await response.json<{ requestId: string }>()).requestId).toMatch(UUID_PATTERN);
    await expect(Promise.all(pending)).resolves.toHaveLength(1);
  });

  it('silently skips persistence when the observability binding is absent', async () => {
    const pending: Promise<unknown>[] = [];
    const app = errorApp(() => new Error('primary failure'));
    const response = await app.fetch(
      new Request(
        'https://api.test.example.com/api/projects/project-1/tasks/task-1/sessions/session-1/fail'
      ),
      {} as Env,
      executionContext(pending)
    );
    expect(response.status).toBe(500);
    expect(pending).toHaveLength(0);
  });

  it('does not persist benign disconnects from websocket and log-ingest control paths', async () => {
    const app = errorApp(() => new Error('Network connection lost.'));
    for (const [method, url] of [
      ['GET', 'https://api.test.example.com/api/notifications/ws'],
      ['POST', 'https://api.test.example.com/api/admin/observability/logs/ingest'],
    ] as const) {
      const pending: Promise<unknown>[] = [];
      const response = await app.fetch(
        new Request(url, { method }),
        env,
        executionContext(pending)
      );

      expect(response.status).toBe(204);
      expect(pending).toHaveLength(0);
    }

    expect(
      await env.OBSERVABILITY_DATABASE.prepare(
        'SELECT COUNT(*) AS count FROM platform_errors'
      ).first('count')
    ).toBe(0);
  });
});

describe('real observability migration chain', () => {
  it('adds correlation columns and every required exact-match index', async () => {
    const columns = await env.OBSERVABILITY_DATABASE.prepare(
      'PRAGMA table_info(platform_errors)'
    ).all<{ name: string }>();
    expect(columns.results.map((column) => column.name)).toEqual(
      expect.arrayContaining(['task_id', 'session_id'])
    );

    const indexes = await env.OBSERVABILITY_DATABASE.prepare(
      'PRAGMA index_list(platform_errors)'
    ).all<{ name: string }>();
    expect(indexes.results.map((index) => index.name)).toEqual(
      expect.arrayContaining([
        'idx_platform_errors_task_id',
        'idx_platform_errors_session_id',
        'idx_platform_errors_node_id',
        'idx_platform_errors_workspace_id',
      ])
    );
  });

  it('queries every new correlation filter by exact match and returns task/session IDs', async () => {
    const timestamp = Date.UTC(2026, 7, 7, 1, 0, 0);
    await persistErrorBatch(env.OBSERVABILITY_DATABASE, [
      {
        id: 'target-error',
        source: 'api',
        message: 'target',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        taskId: 'task-1',
        sessionId: 'session-1',
        userId: 'user-1',
        timestamp,
      },
      {
        id: 'suffix-error',
        source: 'api',
        message: 'suffix',
        nodeId: 'node-10',
        workspaceId: 'workspace-10',
        taskId: 'task-10',
        sessionId: 'session-10',
        userId: 'user-10',
        timestamp: timestamp + 1,
      },
    ]);

    const filters = [
      { nodeId: 'node-1' },
      { workspaceId: 'workspace-1' },
      { taskId: 'task-1' },
      { sessionId: 'session-1' },
      { userId: 'user-1' },
      { endTime: timestamp },
    ];
    for (const filter of filters) {
      const result = await queryErrors(env.OBSERVABILITY_DATABASE, filter);
      expect(result.errors.map((error) => error.id)).toEqual(['target-error']);
      expect(result.errors[0]).toMatchObject({ taskId: 'task-1', sessionId: 'session-1' });
    }
  });
});
