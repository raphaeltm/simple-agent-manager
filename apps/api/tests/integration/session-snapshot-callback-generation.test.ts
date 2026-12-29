/**
 * A snapshot callback acts for the runtime whose token it carries. The runtime can be replaced while
 * the callback's body is still arriving: ids and statuses then read the same again, and only
 * `callback_generation` differs.
 *
 * Real: the routes, signed RS256 callback tokens, the recovery writes and SQLite.
 */
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import {
  persistRuntimeRecovered,
  persistRuntimeRecovering,
} from '../../src/durable-objects/vm-agent-container-recovery';
import type { Env } from '../../src/env';
import { AppError } from '../../src/middleware/error';
import { lifecycleTimingsRoutes } from '../../src/routes/workspaces/lifecycle-timings';
import { sessionSnapshotRoutes } from '../../src/routes/workspaces/session-snapshots';
import { signCurrentWorkspaceCallbackToken } from '../../src/services/jwt';
import { useRealCallbackJwtEnv } from '../helpers/real-callback-jwt-env';
import { MemoryR2 } from '../helpers/session-kept-save-fixture';

const ids = { chatSessionId: 'chat-1', generation: 'capture-1' };
const UPLOAD = 'artifacts/wip/upload-url?chatSessionId=chat-1&generation=capture-1';
const TIMINGS = '../lifecycle-timings';
const ROUTES = {
  prepare: { chatSessionId: 'chat-1', agentSessionId: 'agent-1', runtime: 'cf-container' },
  progress: ids,
  failure: { ...ids, error: 'the save failed' },
  'restore-result': { chatSessionId: 'chat-1', status: 'failed', message: 'the restore failed' },
  [UPLOAD]: { sizeBytes: 4, sha256: 'a'.repeat(64) },
  [TIMINGS]: {
    operation: 'checkpoint',
    outcome: 'success',
    phases: [{ phase: 'prepare', durationMs: 5 }],
  },
  complete: {
    ...ids,
    agentSessionId: 'agent-1',
    runtime: 'cf-container',
    status: 'degraded',
    degradation: 'transcript-only',
    manifest: {
      version: 1,
      chatSessionId: 'chat-1',
      workspaceId: 'workspace-1',
      agentSessionId: 'agent-1',
      status: 'degraded',
      degradation: 'transcript-only',
      artifacts: {},
      skipped: [],
      createdAt: '2026-12-29T00:00:00.000Z',
    },
  },
};
const runtime = useRealCallbackJwtEnv();
let env: Env;
/** Runs once, right before the first statement that writes the snapshot. */
let beforeWrite: (() => Promise<void>) | null;

/** Everything these routes write. */
const recorded = () => ({
  snapshots: runtime.sqlite.prepare('SELECT * FROM session_snapshots').all(),
  timings: runtime.sqlite.prepare('SELECT * FROM lifecycle_phase_timings').all(),
  traces: runtime.sqlite.prepare('SELECT * FROM session_snapshot_traces').all(),
  objects: [...(env.R2 as unknown as MemoryR2).objects.keys()],
});

/** The container is recovered in place, through the real writes, and runs again. */
async function replaceRuntime(): Promise<void> {
  const target = await persistRuntimeRecovering(env, {
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    userId: 'user-1',
    projectId: 'project-1',
    chatSessionId: 'chat-1',
    agentSessionId: 'agent-1',
    runtimeIncarnationId: null,
  });
  if (!target) throw new Error('the recovery was not recorded');
  expect(await persistRuntimeRecovered(env, target, 'none')).toBe(true);
}

/** `whileReading` runs once the route waits for the request's body. */
async function send(
  route: keyof typeof ROUTES,
  whileReading: () => Promise<void> = async () => {}
): Promise<Response> {
  const app = new Hono<{ Bindings: Env }>();
  app.onError((err, c) =>
    err instanceof AppError
      ? c.json(err.toJSON(), err.statusCode as never)
      : c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500)
  );
  app.route('/api/workspaces', sessionSnapshotRoutes);
  app.route('/api/workspaces', lifecycleTimingsRoutes);
  const token = await signCurrentWorkspaceCallbackToken('workspace-1', env);
  const bytes = new TextEncoder().encode(JSON.stringify(ROUTES[route]));
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        await whileReading();
        controller.enqueue(bytes);
        controller.close();
      },
    },
    { highWaterMark: 0 }
  );
  return app.request(
    new URL(route, 'https://api.example.test/api/workspaces/workspace-1/session-snapshot/').href,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': String(bytes.byteLength),
      },
      body,
      duplex: 'half',
    } as RequestInit,
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
  );
}

/** The real database; an update of the snapshot, and a batch that inserts it, first runs `beforeWrite`. */
function databaseWithHook(database: D1Database): D1Database {
  const inserts = new WeakSet<D1PreparedStatement>();
  const runHook = async () => {
    const hook = beforeWrite;
    beforeWrite = null;
    await hook?.();
  };
  return new Proxy(database, {
    get(target, property, receiver) {
      if (property === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          if (statements.some((statement) => inserts.has(statement))) await runHook();
          return target.batch(statements);
        };
      }
      if (property !== 'prepare') return Reflect.get(target, property, receiver);
      return (query: string) => {
        const statement = target.prepare(query);
        if (/^insert into "session_snapshots"/i.test(query)) {
          return {
            bind: (...values: unknown[]) => {
              const bound = statement.bind(...values);
              inserts.add(bound);
              return bound;
            },
          };
        }
        if (!/^update "session_snapshots"/i.test(query)) return statement;
        return {
          bind: (...values: unknown[]) => ({
            run: async () => {
              await runHook();
              return statement.bind(...values).run();
            },
          }),
        };
      };
    },
  });
}

beforeEach(() => {
  beforeWrite = null;
  env = {
    ...runtime.env,
    DATABASE: databaseWithHook(runtime.env.DATABASE),
    R2: new MemoryR2(),
    CF_ACCOUNT_ID: 'account',
    R2_ACCESS_KEY_ID: 'key',
    R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET_NAME: 'bucket',
  } as unknown as Env;
  runtime.sqlite.exec(`
    INSERT INTO users (id, name, email) VALUES ('user-1', 'Developer', 'dev@example.com');
    INSERT INTO projects (id, user_id, name, repository)
      VALUES ('project-1', 'user-1', 'Project', 'acme/repo');
    INSERT INTO nodes (id, user_id, name, status, runtime, callback_generation)
      VALUES ('node-1', 'user-1', 'node', 'running', 'cf-container', 'runtime-1');
    INSERT INTO workspaces
      (id, user_id, node_id, project_id, chat_session_id, name, status, callback_generation)
      VALUES ('workspace-1', 'user-1', 'node-1', 'project-1', 'chat-1', 'workspace', 'running', 'runtime-1');
    INSERT INTO agent_sessions (id, user_id, workspace_id, status, agent_type)
      VALUES ('agent-1', 'user-1', 'workspace-1', 'running', 'claude-code');
    INSERT INTO session_snapshots
      (id, chat_session_id, project_id, user_id, workspace_id, node_id, status, capture_generation,
       created_at, updated_at, expires_at)
      VALUES ('snapshot-1', 'chat-1', 'project-1', 'user-1', 'workspace-1', 'node-1', 'pending',
       'capture-1', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z', '2099-01-01T00:00:00.000Z');`);
});

describe.each(Object.keys(ROUTES) as Array<keyof typeof ROUTES>)('%s', (route) => {
  // Null: a runtime that was never replaced. Its token carries no generation.
  describe.each(['runtime-1', null])('sent by generation %s', (generation) => {
    beforeEach(() => {
      runtime.sqlite.prepare('UPDATE workspaces SET callback_generation = ?').run(generation);
      runtime.sqlite.prepare('UPDATE nodes SET callback_generation = ?').run(generation);
    });

    it('is recorded for the current runtime', async () => {
      const before = recorded();

      const response = await send(route);

      expect(response.status, await response.text()).toBeLessThan(300);
      expect(recorded()).not.toEqual(before);
    });

    it('records nothing when the runtime is replaced while the request is read', async () => {
      let replaced: ReturnType<typeof recorded> | undefined;
      const write = vi.fn(async () => {});
      beforeWrite = write;

      const response = await send(route, async () => {
        await replaceRuntime();
        replaced = recorded();
      });

      expect(replaced?.snapshots).toHaveLength(1);
      expect(recorded()).toEqual(replaced);
      expect(response.status).toBe(410);
      expect(write).not.toHaveBeenCalled();
      expect(await response.text()).not.toContain('uploadUrl');
    });
  });
});

// These two do more work between their check and their write than the others.
describe.each([
  ['prepare', 'an unfinished save'],
  ['prepare', 'a completed save'],
  ['prepare', 'no save yet'],
  ['complete', 'an unfinished save'],
] as const)('the write of %s with %s', (route, saves) => {
  beforeEach(() => {
    if (saves === 'no save yet') runtime.sqlite.exec('DELETE FROM session_snapshots');
    if (saves === 'a completed save')
      runtime.sqlite.exec("UPDATE session_snapshots SET status = 'available'");
  });

  it.each(['runtime-1', null])('is accepted from the current runtime %s', async (generation) => {
    runtime.sqlite.prepare('UPDATE workspaces SET callback_generation = ?').run(generation);
    runtime.sqlite.prepare('UPDATE nodes SET callback_generation = ?').run(generation);

    const before = recorded().snapshots;

    const response = await send(route);

    expect(response.status, await response.text()).toBeLessThan(300);
    expect(recorded().snapshots).toHaveLength(1);
    expect(recorded().snapshots).not.toEqual(before);
  });

  it.each(['runtime-1', null])(
    'changes no save when runtime %s is replaced just before it',
    async (generation) => {
      runtime.sqlite.prepare('UPDATE workspaces SET callback_generation = ?').run(generation);
      runtime.sqlite.prepare('UPDATE nodes SET callback_generation = ?').run(generation);
      let replaced: ReturnType<typeof recorded>['snapshots'] | undefined;
      beforeWrite = async () => {
        await replaceRuntime();
        replaced = recorded().snapshots;
      };

      const response = await send(route);

      expect(replaced).toHaveLength(saves === 'no save yet' ? 0 : 1);
      expect(recorded().snapshots).toEqual(replaced);
      expect(response.status).toBe(410);
    }
  );
});
