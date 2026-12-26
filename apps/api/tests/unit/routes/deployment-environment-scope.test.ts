/**
 * Every deployment route that takes an environment ID refuses an ID from another project and
 * one that does not exist, on a real SQL engine. The owner control calls the same path in the
 * environment's own project, so a route that always answers 404 cannot pass.
 */
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { AppError } from '../../../src/middleware/error';
import { deploymentEnvironmentConfigRoutes } from '../../../src/routes/deployment-environment-config';
import { deploymentEnvironmentRoutes } from '../../../src/routes/deployment-environments';
import { deploymentReleaseRoutes } from '../../../src/routes/deployment-releases';
import { deploymentSecretRoutes } from '../../../src/routes/deployment-secrets';
import { deploymentVolumeRoutes } from '../../../src/routes/deployment-volumes';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

vi.mock('../../../src/middleware/auth', () => ({
  getAuth: () => ({ user: { id: 'user-a' } }),
  getUserId: () => 'user-a',
  requireApproved: () => vi.fn((_c: unknown, next: () => Promise<void>) => next()),
  requireAuth: () => vi.fn((_c: unknown, next: () => Promise<void>) => next()),
}));
vi.mock('../../../src/middleware/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/middleware/rate-limit')>()),
  rateLimitCredentialUpdate: () => (_c: unknown, next: () => Promise<void>) => next(),
}));

const ROUTES: Array<[method: string, path: string, body?: unknown]> = [
  ['GET', ''],
  ['DELETE', ''],
  ['GET', '/public-routes'],
  ['PATCH', '/policy', { agentDeployEnabled: false }],
  ['POST', '/stop'],
  ['POST', '/start'],
  ['GET', '/secrets'],
  ['PUT', '/secrets/API_KEY', { value: 'example-value' }],
  ['DELETE', '/secrets/API_KEY'],
  ['GET', '/runtime-config'],
  ['POST', '/runtime/env-vars', { key: 'MODE', value: 'example', isSecret: false }],
  ['DELETE', '/runtime/env-vars/MODE'],
  ['GET', '/releases'],
  ['GET', '/volumes'],
];

describe('deployment routes are scoped to the project of the environment', () => {
  let sqlite: Database.Database;
  let env: Env;
  let app: Hono<{ Bindings: Env }>;

  function call(projectId: string, envId: string, [method, path, body]: (typeof ROUTES)[number]) {
    return app.request(
      `/api/projects/${projectId}/environments/${envId}${path}`,
      {
        method,
        ...(body === undefined
          ? {}
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      },
      env
    );
  }

  function environments() {
    return sqlite.prepare('SELECT * FROM deployment_environments ORDER BY id').all();
  }

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    sqlite.exec(`
      INSERT INTO users (id, email, role, status) VALUES ('user-a', 'a@example.test', 'user', 'active');
      INSERT INTO projects (id, user_id, name) VALUES ('proj-a', 'user-a', 'A'), ('proj-b', 'user-a', 'B');
      INSERT INTO project_members (project_id, user_id, role, status)
        VALUES ('proj-a', 'user-a', 'owner', 'active'), ('proj-b', 'user-a', 'owner', 'active');
      INSERT INTO deployment_environments (id, project_id, name, status, created_at, updated_at)
        VALUES ('env-a', 'proj-a', 'staging', 'stopped', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z'),
               ('env-b', 'proj-b', 'staging', 'stopped', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z');
    `);
    env = { DATABASE: createSqliteD1(sqlite), BASE_DOMAIN: 'example.test' } as Env;
    app = new Hono<{ Bindings: Env }>();
    app.onError((error, c) =>
      error instanceof AppError
        ? c.json(error.toJSON(), error.statusCode as never)
        : c.json({ error: 'INTERNAL_ERROR', message: error.message }, 500)
    );
    for (const routes of [
      deploymentEnvironmentRoutes,
      deploymentEnvironmentConfigRoutes,
      deploymentSecretRoutes,
      deploymentReleaseRoutes,
      deploymentVolumeRoutes,
    ]) {
      app.route('/api/projects', routes);
    }
  });

  afterEach(() => sqlite.close());

  // The caller owns both projects, so only the environment lookup can refuse.
  it.each(ROUTES)('%s …/:envId%s answers 404 and changes nothing', async (...route) => {
    const before = environments();
    for (const envId of ['env-b', 'env-missing']) {
      const response = await call('proj-a', envId, route);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        message: expect.stringContaining('Deployment environment'),
      });
    }
    expect(environments()).toEqual(before);

    const owner = await call('proj-b', 'env-b', route);
    expect(await owner.text()).not.toContain('Deployment environment not found');
  });
});
