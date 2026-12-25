/** Join codes and machine identity through the real routes, on a real SQLite engine. */
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const state = vi.hoisted(() => ({ user: { id: 'user-1', role: 'user' } }));
vi.mock('../../../src/middleware/auth', () => ({
  requireAuth: () => (_c: unknown, next: () => Promise<void>) => next(),
  requireApproved: () => (_c: unknown, next: () => Promise<void>) => next(),
  getAuth: () => ({ user: state.user }),
  getUserId: () => state.user.id,
}));
vi.mock('../../../src/middleware/rate-limit', () => ({
  rateLimit: () => (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../../../src/services/node-tunnel-provisioning', () => ({
  ensureNodeTunnelForProvisioning: vi.fn(async () => ({
    tunnelId: 't',
    tunnelName: 'n',
    hostname: 'h.vm.example.com',
    tunnelPort: '8444',
    connectorToken: 'connector',
  })),
}));
vi.mock('../../../src/services/jwt', () => ({
  signCurrentNodeCallbackToken: vi.fn(async (id: string) => `token-for-${id}`),
}));

import { runnersRoutes } from '../../../src/routes/runners';

let sqlite: Database.Database;
let env: Env;
const app = new Hono<{ Bindings: Env }>();
app.onError(handleAppError);
app.route('/api/runners', runnersRoutes);

const facts = { hostname: 'box', os: 'linux', arch: 'amd64', vcpu: 4, memoryMb: 8000, diskGb: 50 };
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(
    `/api/runners${path}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    env
  );
const create = async (body: object = { name: 'My box', scope: 'user' }) => {
  const res = await post('', body);
  return { status: res.status, body: (await res.json()) as Record<string, string> };
};
const enroll = async (code: string, installId = crypto.randomUUID()) => {
  const res = await post('/enroll', { code, installId, facts });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
};

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  state.user = { id: 'user-1', role: 'user' };
  sqlite.exec(`INSERT INTO users (id, email, name, created_at, updated_at)
    VALUES ('user-1', 'a@example.com', 'A', 0, 0)`);
  env = { DATABASE: createSqliteD1(sqlite), BASE_DOMAIN: 'example.com' } as unknown as Env;
});
afterEach(() => sqlite.close());

describe('registering a machine', () => {
  it('joins the chosen pool as a machine SAM does not own', async () => {
    const created = await create();
    expect(created.status).toBe(201);
    expect(created.body.command).toContain(`--code ${created.body.code}`);
    const joined = await enroll(created.body.code!);
    expect(joined.status).toBe(201);
    const node = sqlite.prepare('SELECT * FROM nodes').get() as Record<string, unknown>;
    expect(node).toMatchObject({
      id: joined.body.nodeId,
      user_id: 'user-1',
      node_class: 'user-owned',
      credential_source: 'self-hosted',
      capacity_pool_id: created.body.poolId,
      capacity_pool_scope: 'user',
      observed_provider_instance_vcpu_count: 4,
    });
  });

  it('stores neither the code nor the machine key', async () => {
    const created = await create();
    const joined = await enroll(created.body.code!);
    const row = JSON.stringify(sqlite.prepare('SELECT * FROM poc_machine_enrollments').get());
    expect(row).toContain(joined.body.nodeId);
    expect(row).not.toContain(created.body.code);
    expect(row).not.toContain(joined.body.machineKey);
  });

  it('lets the same install retry, and refuses a second machine', async () => {
    const { body } = await create();
    const installId = crypto.randomUUID();
    const first = await enroll(body.code!, installId);
    const retry = await enroll(body.code!, installId);
    expect(retry.body.nodeId).toBe(first.body.nodeId);
    expect((await enroll(body.code!)).status).toBe(401);
    expect(sqlite.prepare('SELECT COUNT(*) n FROM nodes').get()).toEqual({ n: 1 });
  });

  it('refuses an expired and an unknown code', async () => {
    const { body } = await create();
    expect((await enroll('samreg_unknown')).status).toBe(401);
    sqlite.exec(`UPDATE poc_machine_enrollments SET expires_at = '2020-01-01T00:00:00.000Z'`);
    expect((await enroll(body.code!)).status).toBe(401);
  });

  it('gives a fresh token for the machine key only while the machine is registered', async () => {
    const joined = await enroll((await create()).body.code!);
    const token = (key: string, node = joined.body.nodeId) =>
      post(`/${node}/token`, {}, { Authorization: `Bearer ${key}` }).then((r) => r.status);
    expect(await token(joined.body.machineKey!)).toBe(200);
    expect(await token('sammk_wrong')).toBe(401);
    expect(await token(joined.body.machineKey!, 'another-node')).toBe(401);
    sqlite.exec(`UPDATE nodes SET status = 'deleted'`);
    expect(await token(joined.body.machineKey!)).toBe(401);
  });

  it('checks who may add to a shared pool', async () => {
    const project = { name: 'x', scope: 'project', projectId: 'project-1' };
    expect((await create({ name: 'x', scope: 'installation' })).status).toBe(403);
    expect((await create(project)).status).toBeGreaterThanOrEqual(403);
    state.user.role = 'superadmin';
    expect((await create({ name: 'x', scope: 'installation' })).status).toBe(201);
  });
});
