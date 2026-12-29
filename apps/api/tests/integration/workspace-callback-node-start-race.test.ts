/**
 * A starting runtime makes two calls to SAM at once: its workspace asks for Git credentials, and
 * its node reports ready, which moves the node from `creating` to `running`. The Git-token route
 * reads the workspace's identity, asks the Git host, then reads the identity again before it hands
 * the token over. A node that became ready in between is still the same runtime, so the token must
 * be handed over; a runtime that ended or was replaced in between must still get nothing.
 *
 * Real: the routes, signed RS256 callback tokens and the D1 rows (SQLite). Substituted: the Git
 * host, which is also where each test makes the concurrent write land.
 */
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { AppError } from '../../src/middleware/error';
import { nodeLifecycleRoutes } from '../../src/routes/node-lifecycle';
import {
  assertWorkspaceCallbackIdentityCurrent,
  assertWorkspaceCallbackResourceById,
} from '../../src/routes/workspaces/_helpers';
import { runtimeRoutes } from '../../src/routes/workspaces/runtime';
import {
  signCurrentNodeCallbackToken,
  signCurrentWorkspaceCallbackToken,
} from '../../src/services/jwt';
import { createAllSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';

const NODE = 'node-1';
const WORKSPACE = 'workspace-1';
const CLONE_URL = 'https://git.example.test/repo-1.git';

let keys: { privateKey: string; publicKey: string };
let sqlite: Database.Database;
let env: Env;
let app: Hono<{ Bindings: Env }>;
let background: Promise<unknown>[];
/** Runs between the route's first identity read and its second. */
let whileAskingGitHost: () => Promise<void>;
/** Runs after the Git host made the token and before the route's last identity read. */
let whileGitHostMintsToken: () => Promise<void>;
let mintedTokens: number;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  keys = {
    privateKey: await exportPKCS8(pair.privateKey),
    publicKey: await exportSPKI(pair.publicKey),
  };
});

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema as unknown as Record<string, unknown>);
  background = [];
  mintedTokens = 0;
  whileAskingGitHost = async () => {};
  whileGitHostMintsToken = async () => {};
  env = {
    DATABASE: createSqliteD1(sqlite),
    BASE_DOMAIN: 'example.test',
    JWT_PRIVATE_KEY: keys.privateKey,
    JWT_PUBLIC_KEY: keys.publicKey,
    ARTIFACTS_ENABLED: 'true',
    ARTIFACTS: {
      get: async () => {
        await whileAskingGitHost();
        return {
          remote: CLONE_URL,
          createToken: async () => {
            mintedTokens += 1;
            await whileGitHostMintsToken();
            return { plaintext: 'clone-credential', expiresAt: '2026-12-30T00:00:00.000Z' };
          },
        };
      },
    },
  } as unknown as Env;
  app = new Hono<{ Bindings: Env }>();
  app.onError((err, c) =>
    err instanceof AppError
      ? c.json(err.toJSON(), err.statusCode as never)
      : c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500)
  );
  app.route('/api/workspaces', runtimeRoutes);
  app.route('/api/nodes', nodeLifecycleRoutes);

  sqlite.exec(`
    INSERT INTO users (id, name, email) VALUES ('user-1', 'Developer', 'dev@example.com');
    INSERT INTO projects (id, user_id, name, repository, repo_provider, artifacts_repo_id)
      VALUES ('project-1', 'user-1', 'Project', '${CLONE_URL}', 'artifacts', 'repo-1');
    INSERT INTO nodes (id, user_id, name, status, runtime, callback_generation)
      VALUES ('${NODE}', 'user-1', 'node', 'creating', 'cf-container', 'runtime-1');
    INSERT INTO workspaces
      (id, user_id, node_id, project_id, chat_session_id, name, status, callback_generation)
      VALUES ('${WORKSPACE}', 'user-1', '${NODE}', 'project-1', 'chat-1', 'workspace', 'creating',
              'runtime-1');`);
});

afterEach(async () => {
  await Promise.all(background);
  sqlite.close();
});

async function post(path: string, token: string): Promise<Response> {
  return app.request(path, { method: 'POST', headers: { Authorization: `Bearer ${token}` } }, env, {
    waitUntil: (promise: Promise<unknown>) => background.push(promise),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext);
}

const askForGitToken = async () =>
  post(
    `/api/workspaces/${WORKSPACE}/git-token`,
    await signCurrentWorkspaceCallbackToken(WORKSPACE, env)
  );

/** The node's first ready call, through its real route. */
async function reportNodeReady(): Promise<void> {
  const response = await post(
    `/api/nodes/${NODE}/ready`,
    await signCurrentNodeCallbackToken(NODE, env)
  );
  expect(response.status).toBe(200);
  expect(nodeStatus()).toBe('running');
}

const nodeStatus = () => sqlite.prepare('SELECT status FROM nodes').pluck().get();

describe('a node that becomes ready while its workspace asks for Git credentials', () => {
  it.each([
    ['before the token is made', () => void (whileAskingGitHost = reportNodeReady)],
    ['before the token is handed over', () => void (whileGitHostMintsToken = reportNodeReady)],
  ])('still gets them when it becomes ready %s', async (_when, arrange) => {
    arrange();

    const response = await askForGitToken();

    expect(nodeStatus()).toBe('running');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      token: 'clone-credential',
      cloneUrl: CLONE_URL,
    });
  });

  it('still gets them when a woken container restores its repository', async () => {
    // What `persistRuntimeRecovering` leaves before the container starts again.
    sqlite.exec(`UPDATE nodes SET status = 'recovery'; UPDATE workspaces SET status = 'recovery'`);
    whileAskingGitHost = reportNodeReady;

    const response = await askForGitToken();

    expect(nodeStatus()).toBe('running');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ token: 'clone-credential' });
  });

  // Controls: the runtime that asked is gone, so its credentials must not be handed over.
  it.each([
    ['the node is stopping', `UPDATE nodes SET status = 'stopping'`],
    ['the node was deleted', `UPDATE nodes SET status = 'deleted'`],
    ['the node went to sleep', `UPDATE nodes SET status = 'sleeping'`],
    ['the node row is gone', `DELETE FROM nodes WHERE id = '${NODE}'`],
    ['the workspace is stopping', `UPDATE workspaces SET status = 'stopping'`],
    ['the workspace moved to another node', `UPDATE workspaces SET node_id = 'node-2'`],
    [
      'a new runtime replaced this one and is ready',
      `UPDATE nodes SET status = 'running', callback_generation = 'runtime-2';
       UPDATE workspaces SET callback_generation = 'runtime-2'`,
    ],
    ['the workspace belongs to another user', `UPDATE workspaces SET user_id = 'user-2'`],
    ['the workspace belongs to another project', `UPDATE workspaces SET project_id = 'project-2'`],
    [
      'a new runtime replaced this one',
      `UPDATE nodes SET callback_generation = 'runtime-2';
       UPDATE workspaces SET callback_generation = 'runtime-2'`,
    ],
    ['the workspace belongs to another chat', `UPDATE workspaces SET chat_session_id = 'chat-2'`],
  ])('refuses them when %s in the same moment', async (_change, sql) => {
    sqlite.exec(
      `INSERT INTO nodes (id, user_id, name, status, runtime)
         VALUES ('node-2', 'user-1', 'node', 'running', 'cf-container')`
    );
    whileAskingGitHost = async () => {
      sqlite.exec(sql);
    };

    const response = await askForGitToken();

    expect(response.status).toBe(410);
    expect(await response.text()).not.toContain('clone-credential');
    expect(mintedTokens).toBe(0);
  });
});

describe('another workspace on the same node', () => {
  it("cannot ask for this one's credentials", async () => {
    sqlite.exec(`INSERT INTO workspaces
        (id, user_id, node_id, project_id, chat_session_id, name, status, callback_generation)
      VALUES ('workspace-2', 'user-1', '${NODE}', 'project-1', 'chat-2', 'workspace', 'creating',
              'runtime-1')`);
    whileAskingGitHost = reportNodeReady;

    const response = await post(
      `/api/workspaces/${WORKSPACE}/git-token`,
      await signCurrentWorkspaceCallbackToken('workspace-2', env)
    );

    expect(response.status).toBe(403);
    expect(mintedTokens).toBe(0);
  });
});

describe('a token that is already made', () => {
  it.each([
    ['the node is stopping', `UPDATE nodes SET status = 'stopping'`],
    ['the node is gone', `DELETE FROM nodes`],
    [
      'a new runtime replaced this one and is ready',
      `UPDATE nodes SET status = 'running', callback_generation = 'runtime-2';
       UPDATE workspaces SET callback_generation = 'runtime-2'`,
    ],
  ])('is not handed over when %s', async (_change, sql) => {
    whileGitHostMintsToken = async () => {
      sqlite.exec(sql);
    };

    const response = await askForGitToken();

    expect(mintedTokens).toBe(1);
    expect(response.status).toBe(410);
    expect(await response.text()).not.toContain('clone-credential');
  });
});

// Rule 42: this pins today's limit, not the wanted end state. Each caller needs its own proof first:
// tasks/backlog/2026-12-29-other-callbacks-refused-while-node-becomes-ready.md
describe('a callback that is not a Git-token request', () => {
  it('is for now still refused when the node becomes ready, pending that proof', async () => {
    const callback = 'agent_credential_sync';
    const expected = await assertWorkspaceCallbackResourceById(env, WORKSPACE, callback);
    await reportNodeReady();

    await expect(
      assertWorkspaceCallbackIdentityCurrent(env, expected, callback)
    ).rejects.toMatchObject({ statusCode: 410 });
  });
});
