/**
 * The Docker mode an agent reports on /ready and every heartbeat is stored through the real
 * node lifecycle routes, and an agent built before the field existed leaves it alone (rule 73).
 */
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { AppError } from '../../../src/middleware/error';
import { nodeLifecycleRoutes } from '../../../src/routes/node-lifecycle';
import { nodesRoutes } from '../../../src/routes/nodes';
import { nodeDockerModeRefusal } from '../../../src/services/node-docker-mode';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

// Only authentication transport is replaced; the routes, Drizzle and SQLite run unchanged.
vi.mock('../../../src/middleware/auth', async (load) => ({
  ...(await load<typeof import('../../../src/middleware/auth')>()),
  getUserId: () => 'owner-1',
  requireAuth: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requireApproved: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../../../src/services/jwt', async (load) => ({
  ...(await load<typeof import('../../../src/services/jwt')>()),
  shouldRefreshCallbackToken: () => false,
  verifyCallbackToken: vi.fn(async () => ({
    workspace: 'node-1',
    scope: 'node',
    type: 'callback',
  })),
}));

const databases: Database.Database[] = [];
afterEach(() => {
  databases.splice(0).forEach((db) => db.close());
});

interface DockerColumns {
  docker_mode: string | null;
  docker_mode_applied: string | null;
  docker_mode_problem: string | null;
  docker_version: string | null;
}

function fixture(input: {
  status: string;
  recorded: string | null;
  applied?: string | null;
  problem?: string | null;
  version?: string | null;
}) {
  const sqlite = new Database(':memory:');
  databases.push(sqlite);
  createAllSchemaTables(sqlite, schema);
  const now = '2026-12-28T10:00:00.000Z';
  sqlite
    .prepare(
      `INSERT INTO nodes (id,user_id,name,status,health_status,node_class,node_role,runtime,
        docker_mode,docker_mode_applied,docker_mode_problem,docker_version,created_at,updated_at)
       VALUES ('node-1','owner-1','VM',?,'healthy','managed','workspace','vm',?,?,?,?,?,?)`
    )
    .run(
      input.status,
      input.recorded,
      input.applied ?? null,
      input.problem ?? null,
      input.version ?? null,
      now,
      now
    );
  const env = { DATABASE: createSqliteD1(sqlite), BASE_DOMAIN: 'example.test' } as Env;
  const app = new Hono<{ Bindings: Env }>();
  app.onError((error, c) =>
    error instanceof AppError
      ? c.json(error.toJSON(), error.statusCode as never)
      : c.json({ error: error.message }, 500)
  );
  app.route('/api/nodes', nodeLifecycleRoutes);
  app.route('/api/nodes', nodesRoutes);

  async function post(path: 'ready' | 'heartbeat', body: Record<string, unknown>) {
    const pending: Promise<unknown>[] = [];
    const response = await app.request(
      `/api/nodes/node-1/${path}`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
      {
        waitUntil: (promise: Promise<unknown>) => pending.push(promise),
        passThroughOnException: vi.fn(),
      } as unknown as ExecutionContext
    );
    expect(response.status, JSON.stringify(await response.json())).toBe(200);
    await Promise.all(pending);
  }
  function row() {
    return sqlite
      .prepare(
        `SELECT docker_mode,docker_mode_applied,docker_mode_problem,docker_version,agent_version FROM nodes WHERE id='node-1'`
      )
      .get() as DockerColumns & { agent_version: string | null };
  }
  function refusal() {
    const r = row();
    return nodeDockerModeRefusal({
      dockerMode: r.docker_mode,
      dockerModeApplied: r.docker_mode_applied,
      dockerModeProblem: r.docker_mode_problem,
    });
  }
  return { post, row, refusal };
}

describe('Docker mode reports through the node lifecycle routes', () => {
  it('ready stores the applied mode and a rootless node becomes placeable', async () => {
    const f = fixture({ status: 'creating', recorded: 'rootless' });
    expect(f.refusal()).toBe('docker_mode_unreported');
    await f.post('ready', {
      agentVersion: 'v1',
      dockerMode: 'rootless',
      dockerModeProblem: '',
      dockerVersion: '29.10.2',
    });
    expect(f.row()).toMatchObject({
      docker_mode: 'rootless',
      docker_mode_applied: 'rootless',
      docker_mode_problem: null,
      docker_version: '29.10.2',
      agent_version: 'v1',
    });
    expect(f.refusal()).toBeNull();
  });

  // The coordinator requirement: the installed Docker version is readable from stored data.
  it.each(['ready', 'heartbeat'] as const)(
    '%s stores the reported Docker version but never clears a stored one',
    async (path) => {
      const f = fixture({
        status: path === 'ready' ? 'creating' : 'running',
        recorded: 'rootless',
        applied: 'rootless',
      });
      // A report carrying the version writes it.
      await f.post(path, { agentVersion: 'v1', dockerMode: 'rootless', dockerVersion: '29.10.2' });
      expect(f.row().docker_version).toBe('29.10.2');
      // A later report with the mode but no version must NOT erase the stored version (rule 73).
      await f.post(path, { agentVersion: 'v1', dockerMode: 'rootless' });
      expect(f.row()).toMatchObject({ docker_mode_applied: 'rootless', docker_version: '29.10.2' });
      // An empty-string version is treated as absent, so the stored version survives too.
      await f.post(path, { agentVersion: 'v1', dockerMode: 'rootless', dockerVersion: '' });
      expect(f.row().docker_version).toBe('29.10.2');
    }
  );

  it('a heartbeat problem refuses the node and a later clean heartbeat clears it', async () => {
    const f = fixture({ status: 'running', recorded: 'rootless', applied: 'rootless' });
    await f.post('heartbeat', {
      agentVersion: 'v1',
      dockerMode: 'rootless',
      dockerModeProblem: 'add metadata block for uid 1002: exit status 4',
    });
    expect(f.row().docker_mode_problem).toBe('add metadata block for uid 1002: exit status 4');
    expect(f.refusal()).toBe('docker_mode_problem');

    await f.post('heartbeat', {
      agentVersion: 'v1',
      dockerMode: 'rootless',
      dockerModeProblem: '',
    });
    expect(f.row().docker_mode_problem).toBeNull();
    expect(f.refusal()).toBeNull();
  });

  it('a node recorded rootless that reports the root daemon diverges', async () => {
    const f = fixture({ status: 'running', recorded: 'rootless', applied: 'rootless' });
    await f.post('heartbeat', { agentVersion: 'v1', dockerMode: 'root', dockerModeProblem: '' });
    expect(f.row().docker_mode_applied).toBe('root');
    expect(f.refusal()).toBe('docker_mode_diverged');
  });

  it('a node recorded with the root daemon that reports rootless diverges', async () => {
    const f = fixture({ status: 'running', recorded: null });
    await f.post('heartbeat', {
      agentVersion: 'v1',
      dockerMode: 'rootless',
      dockerModeProblem: '',
    });
    expect(f.refusal()).toBe('docker_mode_diverged');
  });

  // Rule 73: an agent that does not send the field must not clear the stored report.
  it.each(['ready', 'heartbeat'] as const)(
    '%s from an agent without the field keeps the stored report',
    async (path) => {
      const f = fixture({
        status: path === 'ready' ? 'creating' : 'running',
        recorded: 'rootless',
        applied: 'rootless',
        problem: 'metadata block missing',
        version: '29.10.2',
      });
      await f.post(path, { agentVersion: 'old-agent' });
      // Liveness: the callback was applied.
      expect(f.row().agent_version).toBe('old-agent');
      expect(f.row()).toMatchObject({
        docker_mode_applied: 'rootless',
        docker_mode_problem: 'metadata block missing',
        docker_version: '29.10.2',
      });
      expect(f.refusal()).toBe('docker_mode_problem');
    }
  );

  it('a root-daemon node from an agent without the field stays placeable', async () => {
    const f = fixture({ status: 'running', recorded: null });
    await f.post('heartbeat', { agentVersion: 'old-agent' });
    expect(f.row().docker_mode_applied).toBeNull();
    expect(f.refusal()).toBeNull();
  });
});
