/**
 * `POST /api/workspaces` with a `nodeId` on a managed node whose allocation authority changed.
 * The route used to surface the guard's plain Error as HTTP 500 (#2853); it must answer a
 * designed 409 and persist nothing, while the same request on a current node still succeeds.
 */
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { AppError } from '../../../src/middleware/error';
import { registerWorkspaceCreateRoute } from '../../../src/routes/workspaces/workspace-create';
import { directProvisioningHarness } from '../../helpers/direct-provisioning';
import { fixture, seedHost } from './node-pool-upgrade-test-helpers';

vi.mock('../../../src/middleware/auth', () => ({
  requireAuth: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requireApproved: () => async (_c: unknown, next: () => Promise<void>) => next(),
  getAuth: () => ({
    user: {
      id: 'user-1',
      name: 'User One',
      email: 'user-1@example.com',
      role: 'user',
      status: 'active',
    },
  }),
}));
vi.mock('../../../src/routes/projects/_helpers', async (load) => ({
  ...(await load<typeof import('../../../src/routes/projects/_helpers')>()),
  requireRepositoryUserAccess: vi.fn(async () => undefined),
}));

afterEach(() => vi.unstubAllGlobals());

async function pinnedHost() {
  const f = fixture();
  const start = await f.run();
  const snapshot = await seedHost(f, start);
  // A provisioned node has a runtime incarnation; direct provisioning refuses one without it.
  f.sqlite
    .prepare("UPDATE nodes SET runtime_incarnation_id = 'incarnation-1' WHERE id = 'host'")
    .run();
  directProvisioningHarness(f.env);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('External HTTP unavailable in test');
    })
  );
  const app = new Hono<{ Bindings: Env }>();
  app.onError((error, c) =>
    error instanceof AppError
      ? c.json(error.toJSON(), error.statusCode as never)
      : c.json({ error: error.message }, 500)
  );
  registerWorkspaceCreateRoute(app);
  const create = async (name: string, nodeId: string | undefined = 'host') => {
    const pending: Promise<unknown>[] = [];
    const response = await app.request(
      '/',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, projectId: 'project-1', nodeId: nodeId || undefined }),
      },
      f.env,
      {
        waitUntil: (promise: Promise<unknown>) => {
          pending.push(promise);
        },
        passThroughOnException: vi.fn(),
      } as unknown as ExecutionContext
    );
    const body = (await response.json()) as Record<string, unknown>;
    await Promise.allSettled(pending);
    return { status: response.status, body };
  };
  const workspacesNamed = (name: string) =>
    (
      f.sqlite.prepare('SELECT COUNT(*) AS n FROM workspaces WHERE name = ?').get(name) as {
        n: number;
      }
    ).n;
  return { f, snapshot, create, workspacesNamed };
}

describe('pinned workspace creation on a node whose allocation authority changed', () => {
  it('places on the current node, then answers 409 and persists nothing once its source is excluded', async () => {
    const { f, snapshot, create, workspacesNamed } = await pinnedHost();

    // Owner-path control: the identical request succeeds while the node's source is current.
    const placed = await create('pinned-current');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.nodeId).toBe('host');
    expect(workspacesNamed('pinned-current')).toBe(1);

    f.sqlite
      .prepare('UPDATE capacity_pools SET excluded_source_ids_json = json_array(?) WHERE id = ?')
      .run(snapshot.capacitySourceId, snapshot.capacityPoolId);
    const refused = await create('pinned-excluded');
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body).toMatchObject({
      error: 'CONFLICT',
      message: 'Node allocation plan is no longer current. Choose another node or omit nodeId.',
    });
    expect(workspacesNamed('pinned-excluded')).toBe(0);
  });
});

describe('workspace creation pinned to your own machine', () => {
  /** Turns the host into a machine in one project's pool. */
  async function machineIn(projectId: string) {
    const host = await pinnedHost();
    const now = new Date().toISOString();
    host.f.sqlite
      .prepare(
        `INSERT INTO capacity_pools (id, scope, owner_project_id, name, is_default, revision, status,
           configuration_state, strategy, exhaustion_policy, migration_state, created_at, updated_at)
         VALUES ('machine-pool', 'project', ?, 'P', 1, 1, 'active', 'configured-empty', 'balanced',
           'queue', 'complete', ?, ?)`
      )
      .run(projectId, now, now);
    host.f.sqlite
      .prepare(
        `UPDATE nodes SET node_class = 'user-owned', credential_source = 'self-hosted',
           capacity_pool_id = 'machine-pool', capacity_pool_scope = 'project',
           capacity_pool_project_id = ?, capacity_source_id = NULL, capacity_pool_candidate_id = NULL
         WHERE id = 'host'`
      )
      .run(projectId);
    return host;
  }

  it('places when the machine is in the pool of the project', async () => {
    const { create } = await machineIn('project-1');
    const placed = await create('own-machine');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.nodeId).toBe('host');
  });

  it('does not count toward the limit on rented machines', async () => {
    const rented = await pinnedHost();
    Object.assign(rented.f.env, { MAX_NODES_PER_USER: '1' });
    const refused = await rented.create('second-rented', '');
    expect(refused.body.message).toBe('Maximum 1 nodes allowed');

    const own = await machineIn('project-2');
    Object.assign(own.f.env, { MAX_NODES_PER_USER: '1' });
    const allowed = await own.create('first-rented', '');
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(201);
    expect(allowed.body.nodeId).not.toBe('host');
  });

  it("refuses a machine in another project's pool", async () => {
    const { create, workspacesNamed } = await machineIn('project-2');
    expect((await create('foreign')).status).toBe(409);
    expect(workspacesNamed('foreign')).toBe(0);
  });
});

describe('workspace creation pinned to a node that has not confirmed its Docker mode', () => {
  const setDockerMode = (
    f: Awaited<ReturnType<typeof pinnedHost>>['f'],
    mode: string | null,
    applied: string | null,
    problem: string | null
  ) =>
    f.sqlite
      .prepare(
        `UPDATE nodes SET docker_mode = ?, docker_mode_applied = ?, docker_mode_problem = ?
         WHERE id = 'host'`
      )
      .run(mode, applied, problem);

  it.each([
    { name: 'no report yet', applied: null, problem: null },
    { name: 'a reported problem', applied: 'rootless', problem: 'metadata rule missing' },
    { name: 'the root daemon reported', applied: 'root', problem: null },
  ])('answers 400 and persists nothing: $name', async ({ name, applied, problem }) => {
    const { f, create, workspacesNamed } = await pinnedHost();
    setDockerMode(f, 'rootless', applied, problem);

    const refused = await create(`refused-${name}`);

    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(workspacesNamed(`refused-${name}`)).toBe(0);
  });

  it('places once the node reports the mode it was created for', async () => {
    const { f, create, workspacesNamed } = await pinnedHost();
    setDockerMode(f, 'rootless', 'rootless', null);

    const placed = await create('rootless-confirmed');

    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(workspacesNamed('rootless-confirmed')).toBe(1);
  });

  it('places on a root-daemon node whose agent predates the report', async () => {
    const { f, create, workspacesNamed } = await pinnedHost();
    setDockerMode(f, null, null, null);

    const placed = await create('root-unreported');

    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(workspacesNamed('root-unreported')).toBe(1);
  });
});
