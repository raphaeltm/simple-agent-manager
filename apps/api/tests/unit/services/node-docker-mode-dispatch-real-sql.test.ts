/**
 * A request that makes the agent start a container (create, restart, rebuild) must not reach a
 * machine whose Docker mode refuses work, even on paths that skip placement: a node turning ready
 * with pending workspaces, a restart, a rebuild. Driven through the real node-agent client against
 * a real SQL engine, so the gate reads the node row the way production does.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { AppError } from '../../../src/middleware/error';
import {
  createWorkspaceOnNode,
  rebuildWorkspaceOnNode,
  restartWorkspaceOnNode,
  stopWorkspaceOnNode,
} from '../../../src/services/node-agent';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const mocks = vi.hoisted(() => ({ signNodeManagementToken: vi.fn() }));

vi.mock('../../../src/services/jwt', () => ({
  signCallbackToken: vi.fn(),
  signCurrentWorkspaceCallbackToken: vi.fn(),
  signNodeCallbackToken: vi.fn(),
  signCurrentNodeCallbackToken: vi.fn(),
  signNodeManagementToken: (...args: unknown[]) => mocks.signNodeManagementToken(...args),
  verifyCallbackToken: vi.fn(),
}));

const USER_ID = 'user-docker-mode';
const NODE_ID = 'node-docker-mode';
const WORKSPACE_ID = 'workspace-docker-mode';

type DockerColumns = {
  mode: string | null;
  applied: string | null;
  problem: string | null;
};

const REFUSED: Array<[string, DockerColumns, string]> = [
  [
    'a reported problem',
    { mode: 'rootless', applied: 'rootless', problem: 'block missing' },
    'docker_mode_problem',
  ],
  [
    'a problem on a root-daemon node',
    { mode: null, applied: 'root', problem: 'daemon down' },
    'docker_mode_problem',
  ],
  [
    'a rootless node that has not reported',
    { mode: 'rootless', applied: null, problem: null },
    'docker_mode_unreported',
  ],
  [
    'a rootless node running the root daemon',
    { mode: 'rootless', applied: 'root', problem: null },
    'docker_mode_diverged',
  ],
  [
    'a root node running the rootless daemon',
    { mode: null, applied: 'rootless', problem: null },
    'docker_mode_diverged',
  ],
];

const ACCEPTED: Array<[string, DockerColumns]> = [
  [
    'a rootless node that reported rootless',
    { mode: 'rootless', applied: 'rootless', problem: null },
  ],
  ['a root node from before the report', { mode: null, applied: null, problem: null }],
  ['a root node that reported root', { mode: null, applied: 'root', problem: null }],
];

const STARTS_CONTAINER: Array<
  [string, (env: Env, beforeExternalMutation: () => Promise<void>) => Promise<unknown>]
> = [
  [
    'create',
    (env, beforeExternalMutation) =>
      createWorkspaceOnNode(
        NODE_ID,
        env,
        USER_ID,
        {
          workspaceId: WORKSPACE_ID,
          repository: 'example/repo',
          branch: 'main',
          callbackToken: 'cb',
        },
        { beforeExternalMutation }
      ),
  ],
  [
    'restart',
    (env, beforeExternalMutation) =>
      restartWorkspaceOnNode(NODE_ID, WORKSPACE_ID, env, USER_ID, { beforeExternalMutation }),
  ],
  [
    'rebuild',
    (env, beforeExternalMutation) =>
      rebuildWorkspaceOnNode(NODE_ID, WORKSPACE_ID, env, USER_ID, { beforeExternalMutation }),
  ],
];

describe('Docker-mode gate on requests that start a container — real SQL', () => {
  let sqlite: Database.Database;
  let env: Env;
  const fetchMock = vi.fn();

  function setDockerColumns(columns: DockerColumns): void {
    sqlite
      .prepare(
        'UPDATE nodes SET docker_mode = ?, docker_mode_applied = ?, docker_mode_problem = ? WHERE id = ?'
      )
      .run(columns.mode, columns.applied, columns.problem, NODE_ID);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    sqlite
      .prepare("INSERT INTO users (id, email, role, status) VALUES (?, ?, 'user', 'active')")
      .run(USER_ID, 'docker-mode@example.test');
    sqlite
      .prepare(
        `INSERT INTO nodes (id, user_id, name, status, health_status, node_role, node_class, runtime)
         VALUES (?, ?, 'Docker mode node', 'running', 'healthy', 'workspace', 'managed', 'vm')`
      )
      .run(NODE_ID, USER_ID);
    mocks.signNodeManagementToken.mockResolvedValue({ token: 'signed-test-token' });
    fetchMock.mockImplementation(async () => Response.json({ ok: true }, { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    env = { DATABASE: createSqliteD1(sqlite), BASE_DOMAIN: 'example.test' } as Env;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    sqlite.close();
  });

  for (const [action, send] of STARTS_CONTAINER) {
    describe(action, () => {
      it.each(REFUSED)(
        'is refused on %s before anything is sent',
        async (_name, columns, refusal) => {
          setDockerColumns(columns);
          const beforeExternalMutation = vi.fn(async () => undefined);

          const error = await send(env, beforeExternalMutation).catch((err: unknown) => err);

          expect(error).toBeInstanceOf(AppError);
          expect(error).toMatchObject({ statusCode: 409, error: 'NODE_DOCKER_MODE_REFUSED' });
          expect((error as AppError).toJSON()).toMatchObject({ details: { refusal } });
          expect(beforeExternalMutation).not.toHaveBeenCalled();
          expect(fetchMock).not.toHaveBeenCalled();
        }
      );

      it.each(ACCEPTED)('reaches %s', async (_name, columns) => {
        setDockerColumns(columns);
        const beforeExternalMutation = vi.fn(async () => undefined);

        await send(env, beforeExternalMutation);

        expect(beforeExternalMutation).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
    });
  }

  it('still lets a refused machine stop the work it already runs', async () => {
    // A refused machine keeps its running work and must stay manageable: only requests that start
    // a container are gated.
    setDockerColumns({ mode: 'rootless', applied: null, problem: 'block missing' });

    await stopWorkspaceOnNode(NODE_ID, WORKSPACE_ID, env, USER_ID, {
      expectedEvictionGeneration: '',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(`/workspaces/${WORKSPACE_ID}/stop`);
  });
});
