/** Join codes and machine identity through the real routes, on a real SQLite engine. */
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import {
  createAllSchemaTables,
  createDeclaredIndexes,
  createSqliteD1,
  withNumberedD1Bindings,
} from '../../helpers/sqlite-d1';

const state = vi.hoisted(() => ({
  user: { id: 'user-1', role: 'user', status: 'active' },
  agentSignIn: false,
  settings: {} as Record<string, unknown>,
}));
// Only signing in is replaced; what a signed-in person may do is decided by the real checks.
vi.mock('../../../src/middleware/auth', async (original) => ({
  ...(await original<typeof import('../../../src/middleware/auth')>()),
  requireAuth: () => (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    c.set('auth', { user: state.user, session: { id: 's', agentSignIn: state.agentSignIn } });
    return next();
  },
}));
vi.mock('../../../src/middleware/rate-limit', () => ({
  rateLimit: () => (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../../../src/services/admin-settings-resolution', async (original) => {
  const real = await original<typeof import('../../../src/services/admin-settings-resolution')>();
  return {
    ...real,
    resolveAdminSetting: async (env: never, name: never) =>
      name in state.settings ? state.settings[name] : real.resolveAdminSetting(env, name),
  };
});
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

import { machinesRoutes } from '../../../src/routes/machines';
import { ensureNodeTunnelForProvisioning } from '../../../src/services/node-tunnel-provisioning';

let sqlite: Database.Database;
let env: Env;
const app = new Hono<{ Bindings: Env }>();
app.onError(handleAppError);
app.route('/api/machines', machinesRoutes);

const PROJECT_POOL = { scope: 'project', projectId: 'project-1' };
const facts = { hostname: 'box', os: 'linux', arch: 'amd64', vcpu: 4, memoryMb: 8000, diskGb: 50 };

async function request(path: string, init: RequestInit = {}) {
  const res = await app.request(`/api/machines${path}`, init, env);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
const create = (pool: object = { scope: 'user' }) => post('', { name: 'My box', pool });
const enroll = (code: string, installId: string = crypto.randomUUID()) =>
  post('/enroll', { code, installId, facts });
const join = async (pool?: object) => enroll((await create(pool)).body.code);
const token = (key: string, nodeId: string) =>
  post(`/${nodeId}/token`, {}, { Authorization: `Bearer ${key}` }).then((r) => r.status);
const as = (id: string) => {
  state.user = { id, role: 'user', status: 'active' };
};
const count = (table: string) =>
  (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  createDeclaredIndexes(sqlite, [schema.machineEnrollments]);
  as('user-1');
  state.settings = {};
  state.agentSignIn = false;
  sqlite.exec(`
    INSERT INTO users (id, email, name, role, status, created_at, updated_at) VALUES
      ('user-1', 'a@example.com', 'A', 'user', 'active', 0, 0),
      ('user-2', 'b@example.com', 'B', 'user', 'active', 0, 0);
    INSERT INTO projects
      (id, user_id, name, normalized_name, installation_id, repository, created_by, created_at, updated_at)
      VALUES ('project-1', 'user-1', 'P', 'p', 'i', 'o/r', 'user-1', '', '');
    INSERT INTO project_members (project_id, user_id, role, status, created_at, updated_at) VALUES
      ('project-1', 'user-1', 'owner', 'active', '', ''),
      ('project-1', 'user-2', 'maintainer', 'active', '', '');`);
  env = {
    DATABASE: withNumberedD1Bindings(createSqliteD1(sqlite)),
    BASE_DOMAIN: 'example.com',
  } as unknown as Env;
});
afterEach(() => sqlite.close());

describe('joining', () => {
  it.each([
    [
      'lost their project role',
      `UPDATE project_members SET role = 'viewer' WHERE user_id = 'user-1'`,
    ],
    ['was suspended', `UPDATE users SET status = 'suspended' WHERE id = 'user-1'`],
  ])('refuses a code whose owner %s since, and leaves no pool behind', async (_why, change) => {
    const { code } = (await create(PROJECT_POOL)).body;
    sqlite.exec(change);
    expect((await enroll(code)).status).toBe(403);
    expect(count('nodes')).toBe(0);
    expect(count('capacity_pools')).toBe(0);
  });

  it('puts the machine in the chosen pool, as a machine SAM does not own', async () => {
    const created = await create();
    expect(created.status).toBe(201);
    expect(created.body.command).toBe(
      `{ echo SAM_JOIN_CODE=${created.body.code}; curl -fsSL https://api.example.com/api/machines/install.sh; } | sudo sh`
    );
    const joined = await enroll(created.body.code);
    expect(joined.status).toBe(201);
    const pool = sqlite.prepare('SELECT * FROM capacity_pools').get() as Record<string, unknown>;
    expect(pool).toMatchObject({ scope: 'user', owner_user_id: 'user-1' });
    expect(sqlite.prepare('SELECT * FROM nodes').get()).toMatchObject({
      id: joined.body.nodeId,
      user_id: 'user-1',
      node_class: 'user-owned',
      credential_source: 'self-hosted',
      capacity_pool_id: pool.id,
      capacity_pool_scope: 'user',
      capacity_pool_project_id: null,
      observed_provider_instance_vcpu_count: 4,
      observed_provider_instance_memory_mb: 8000,
      observed_provider_instance_disk_gb: 50,
    });
  });

  it('puts the machine in a project pool when that was chosen', async () => {
    const joined = await join(PROJECT_POOL);
    expect(joined.status).toBe(201);
    expect(sqlite.prepare('SELECT * FROM nodes').get()).toMatchObject({
      capacity_pool_scope: 'project',
      capacity_pool_project_id: 'project-1',
    });
  });

  it('stores neither the code nor the machine key', async () => {
    const created = await create();
    const joined = await enroll(created.body.code);
    const row = JSON.stringify(sqlite.prepare('SELECT * FROM machine_enrollments').get());
    expect(row).toContain(joined.body.nodeId);
    expect(row).not.toContain(created.body.code);
    expect(row).not.toContain(joined.body.machineKey);
  });

  it('lets the same install retry a lost answer, and refuses a second machine', async () => {
    const { code } = (await create()).body;
    const installId = crypto.randomUUID();
    const first = await enroll(code, installId);
    const retry = await enroll(code, installId);
    expect(retry.body.nodeId).toBe(first.body.nodeId);
    // The retry replaced the key, so the lost answer is worth nothing.
    expect(await token(retry.body.machineKey, retry.body.nodeId)).toBe(200);
    expect(await token(first.body.machineKey, first.body.nodeId)).toBe(401);
    expect((await enroll(code)).status).toBe(401);
    expect(count('nodes')).toBe(1);
  });

  it('keeps the operating system a machine joined with when the same install retries', async () => {
    const { code } = (await create()).body;
    const installId = crypto.randomUUID();
    const first = await post('/enroll', {
      code,
      installId,
      facts: { ...facts, os: 'darwin', arch: 'arm64' },
    });
    const retry = await post('/enroll', {
      code,
      installId,
      facts: { ...facts, os: 'linux', vcpu: 8 },
    });
    expect(retry.body.nodeId).toBe(first.body.nodeId);
    const stored = sqlite.prepare('SELECT facts_json AS f FROM machine_enrollments').get() as {
      f: string;
    };
    // The retry's other facts are taken; the operating system is not.
    expect(JSON.parse(stored.f)).toMatchObject({ os: 'darwin', vcpu: 8 });
  });

  it('gives the same machine to a retry after its tunnel could not be made', async () => {
    const { code } = (await create()).body;
    const installId = crypto.randomUUID();
    vi.mocked(ensureNodeTunnelForProvisioning).mockRejectedValueOnce(
      new Error('Cloudflare is away')
    );
    expect((await enroll(code, installId)).status).toBe(500);
    const retry = await enroll(code, installId);
    expect(retry.status).toBe(201);
    expect(sqlite.prepare('SELECT id FROM nodes').all()).toEqual([{ id: retry.body.nodeId }]);
  });

  it("keeps a joined machine's key when old codes are cleaned up", async () => {
    const joined = await join();
    const unused = await create();
    sqlite.exec(`UPDATE machine_enrollments SET expires_at = '2020-01-01T00:00:00.000Z'`);
    await create();
    expect(await token(joined.body.machineKey, joined.body.nodeId)).toBe(200);
    expect(
      sqlite.prepare('SELECT id FROM machine_enrollments WHERE id = ?').get(unused.body.id)
    ).toBeUndefined();
  });

  it('leaves one machine when two race with the same code', async () => {
    const { code } = (await create()).body;
    const results = await Promise.all([enroll(code), enroll(code)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 401]);
    expect(count('nodes')).toBe(1);
  });

  it('refuses an unknown and an expired code, also for a retry', async () => {
    expect((await enroll('samreg_unknown')).status).toBe(401);
    const { code } = (await create()).body;
    const installId = crypto.randomUUID();
    expect((await enroll(code, installId)).status).toBe(201);
    sqlite.exec(`UPDATE machine_enrollments SET expires_at = '2020-01-01T00:00:00.000Z'`);
    expect((await enroll(code, installId)).status).toBe(401);
    expect(count('nodes')).toBe(1);
  });

  it('refuses a code whose project is gone', async () => {
    const { code } = (await create(PROJECT_POOL)).body;
    sqlite.exec('UPDATE machine_enrollments SET pool_project_id = NULL');
    expect((await enroll(code)).status).toBe(401);
    expect(count('nodes') + count('capacity_pools')).toBe(0);
  });

  it('does not create a pool for a code nobody has used', async () => {
    // An empty pool would outrank the pools below it and leave its owner with nowhere to run.
    await create();
    expect(count('capacity_pools')).toBe(0);
  });
});

describe('limits and permissions', () => {
  it('refuses a code above the limit, and frees a place when a machine is removed', async () => {
    state.settings['machines.maxPerUser'] = 1;
    await join();
    const refused = await create();
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain('already have 1 machine,');
    sqlite.exec(`DELETE FROM nodes`);
    expect((await create()).status).toBe(201);
  });

  it('allows five machines when no admin has set a limit', async () => {
    for (let n = 0; n < 5; n++) expect((await join()).status).toBe(201);
    expect((await create()).body.message).toContain('already have 5 machines,');
  });

  it('leaves no pool behind for a machine above the limit', async () => {
    state.settings['machines.maxPerUser'] = 1;
    const user = (await create()).body.code;
    const project = (await create(PROJECT_POOL)).body.code;
    expect((await enroll(user)).status).toBe(201);
    expect((await enroll(project)).status).toBe(409);
    expect(sqlite.prepare('SELECT scope FROM capacity_pools').all()).toEqual([{ scope: 'user' }]);
  });

  it('holds the limit when two codes race for the last place', async () => {
    state.settings['machines.maxPerUser'] = 1;
    const codes = [(await create()).body.code, (await create()).body.code];
    const results = await Promise.all(codes.map((code) => enroll(code)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(count('nodes')).toBe(1);
  });

  it('counts only the person\u2019s own machines', async () => {
    state.settings['machines.maxPerUser'] = 1;
    await join();
    as('user-2');
    expect((await join()).status).toBe(201);
  });

  it('stops codes and joins when an admin turns machines off', async () => {
    const { code } = (await create()).body;
    state.settings['machines.registrationEnabled'] = false;
    expect((await create()).status).toBe(403);
    expect((await enroll(code)).status).toBe(403);
    state.settings['machines.registrationEnabled'] = true;
    expect((await enroll(code)).status).toBe(201);
  });

  it('lets only a project owner or admin add to the project pool', async () => {
    as('user-2');
    expect((await create(PROJECT_POOL)).status).toBeGreaterThanOrEqual(403);
    expect(count('machine_enrollments')).toBe(0);
    sqlite.exec(`UPDATE project_members SET role = 'admin' WHERE user_id = 'user-2'`);
    expect((await create(PROJECT_POOL)).status).toBe(201);
  });

  it('offers no pool for the whole installation', async () => {
    state.user.role = 'superadmin';
    expect((await create({ scope: 'installation' })).status).toBe(400);
  });
});

describe('a registered machine', () => {
  it('gets no more tokens while its owner is suspended', async () => {
    const { nodeId, machineKey } = (await join()).body;
    sqlite.exec(`UPDATE users SET status = 'suspended' WHERE id = 'user-1'`);
    expect(await token(machineKey, nodeId)).toBe(401);
    sqlite.exec(`UPDATE users SET status = 'active' WHERE id = 'user-1'`);
    expect(await token(machineKey, nodeId)).toBe(200);
  });

  it('gets a fresh token for its key only while it is registered', async () => {
    const { nodeId, machineKey } = (await join()).body;
    expect(await token(machineKey, nodeId)).toBe(200);
    expect(await token('sammk_wrong', nodeId)).toBe(401);
    expect(await token(machineKey, 'another-node')).toBe(401);
    sqlite.exec(`UPDATE nodes SET status = 'deleted'`);
    expect(await token(machineKey, nodeId)).toBe(401);
    sqlite.exec(`DELETE FROM nodes`);
    expect(await token(machineKey, nodeId)).toBe(401);
  });

  it('is told which programs this installation runs, for its own processor', async () => {
    env.VM_AGENT_REQUIRED_VERSION = 'release-2';
    const { code } = (await create()).body;
    const joined = await post('/enroll', {
      code,
      installId: crypto.randomUUID(),
      facts: { ...facts, arch: 'arm64' },
    });
    const { nodeId, machineKey } = joined.body;
    const ask = () => post(`/${nodeId}/token`, {}, { Authorization: `Bearer ${machineKey}` });
    const { body } = await ask();
    expect(body.agentRelease).toBe('release-2');
    expect(body.cloudflared).toEqual(joined.body.cloudflared);
    expect(body.cloudflared.url).toMatch(/cloudflared-linux-arm64$/);
    sqlite.exec(`UPDATE machine_enrollments SET facts_json = 'broken'`);
    expect(await ask()).toMatchObject({ status: 200, body: { cloudflared: null } });
  });

  it('of a Mac gets the connector for Macs, when it joins and later', async () => {
    const enrollAs = async (over: object) =>
      post('/enroll', {
        code: (await create()).body.code,
        installId: crypto.randomUUID(),
        facts: { ...facts, os: 'darwin', arch: 'arm64', ...over },
      });
    const { nodeId, machineKey, cloudflared } = (await enrollAs({})).body;
    expect(cloudflared.url).toMatch(/\/cloudflared-darwin-arm64\.tgz$/);
    const later = await post(`/${nodeId}/token`, {}, { Authorization: `Bearer ${machineKey}` });
    expect(later.body.cloudflared).toEqual(cloudflared);
    expect((await request('')).body.machines).toContainEqual(
      expect.objectContaining({ nodeId, os: 'darwin', arch: 'arm64' })
    );
    // An Intel Mac has no agent to run.
    expect((await enrollAs({ arch: 'amd64' })).status).toBe(400);
  });

  it('hears which files of sleeping chats are still wanted', async () => {
    const { nodeId, machineKey } = (await join()).body;
    const slept = (id: string, node: string) =>
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, project_id, workspace_id, node_id, user_id, chat_session_id, runtime, manifest_r2_key, expires_at, created_at, updated_at)
           VALUES (?, 'project-1', ?, ?, 'user-1', ?, 'vm', 'm', '2999', '', '')`
        )
        .run(`snap-${id}`, id, node, `chat-${id}`);
    slept('ws-here', nodeId);
    // These woke since, in a workspace that is still there, and in one that was deleted with the chat.
    for (const [id, status] of [
      ['ws-woke', 'running'],
      ['ws-woke-and-ended', 'deleted'],
    ] as const) {
      slept(id, nodeId);
      sqlite.exec(
        `INSERT INTO workspaces (id, node_id, user_id, name, status, created_at, updated_at)
           VALUES ('next-${id}', '${nodeId}', 'user-1', 'w', '${status}', '', '');
         UPDATE session_snapshots SET recovery_status = 'restored', recovery_workspace_id = 'next-${id}'
          WHERE workspace_id = '${id}'`
      );
    }
    slept('ws-elsewhere', 'another-node');
    const ask = (kept?: string[]) =>
      post(
        `/${nodeId}/token`,
        kept ? { kept: kept.map((workspaceId) => ({ workspaceId, keptAt: 'x', bytes: 1 })) } : {},
        { Authorization: `Bearer ${machineKey}` }
      ).then((res) => res.body.kept);
    expect(
      await ask(['ws-here', 'ws-elsewhere', 'ws-ended', 'ws-woke', 'ws-woke-and-ended'])
    ).toEqual({
      forget: ['ws-elsewhere', 'ws-ended', 'ws-woke-and-ended'],
      days: 7,
      diskPercent: 80,
    });
    state.settings = { 'machines.keepFilesDays': 2 };
    env.TASK_RUN_NODE_DISK_PRESSURE_THRESHOLD_PERCENT = '70';
    expect(await ask([])).toEqual({ forget: [], days: 2, diskPercent: 70 });
    // Asleep once more: the workspace it woke in is gone, and the files are the chat's again.
    sqlite.exec(
      `UPDATE session_snapshots SET sleeping_at = '2026' WHERE chat_session_id = 'chat-ws-woke-and-ended'`
    );
    expect((await ask(['ws-woke-and-ended'])).forget).toEqual([]);
    // A machine of an earlier release does not know the question.
    expect(await ask()).toBeNull();
  });

  it('gets its new token although SAM cannot say which files are wanted', async () => {
    const { nodeId, machineKey } = (await join()).body;
    sqlite.exec('ALTER TABLE session_snapshots RENAME TO unreachable');
    const { status, body } = await post(
      `/${nodeId}/token`,
      { kept: [{ workspaceId: 'ws-1' }] },
      { Authorization: `Bearer ${machineKey}` }
    );
    expect(status).toBe(200);
    expect(body).toMatchObject({ callbackToken: expect.any(String), kept: null });
  });

  it('hears which of its workspaces SAM ended while it was off', async () => {
    const { nodeId, machineKey } = (await join()).body;
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const rows: [id: string, node: string, status: string, updatedAt: string, receipt?: string][] =
      [
        ['runs', nodeId, 'running', daysAgo(30)],
        ['starts', nodeId, 'creating', daysAgo(30)],
        ['stopped', nodeId, 'stopped', daysAgo(6)],
        ['stopped-unsaved', nodeId, 'stopped', daysAgo(30)],
        ['failed-unsaved', nodeId, 'error', daysAgo(30)],
        ['saved', nodeId, 'stopped', daysAgo(6), '{}'],
        ['saved-long-ago', nodeId, 'stopped', daysAgo(8), '{}'],
        ['slept', nodeId, 'sleeping', daysAgo(6)],
        ['slept-long-ago', nodeId, 'sleeping', daysAgo(8)],
        ['quarantined', nodeId, 'stopping', daysAgo(8)],
        ['deleted', nodeId, 'deleted', daysAgo(0)],
        ['elsewhere', 'another-node', 'running', daysAgo(0)],
      ];
    for (const [id, node, status, updatedAt, receipt] of rows) {
      sqlite
        .prepare(
          `INSERT INTO workspaces
             (id, node_id, user_id, name, status, created_at, updated_at, preservation_receipt_json)
           VALUES (?, ?, 'user-1', 'w', ?, ?, ?, ?)`
        )
        .run(id, node, status, updatedAt, updatedAt, receipt ?? null);
    }
    const { status, body } = await post(
      `/${nodeId}/token`,
      { kept: [], running: [...rows.map(([id]) => id), 'unknown'] },
      { Authorization: `Bearer ${machineKey}` }
    );
    expect(status).toBe(200);
    expect(body.kept.forget).toEqual([
      'saved-long-ago',
      'slept-long-ago',
      'quarantined',
      'deleted',
      'elsewhere',
      'unknown',
    ]);
    state.settings = { 'machines.keepFilesDays': 9 };
    const later = await post(
      `/${nodeId}/token`,
      { kept: [], running: ['saved-long-ago', 'slept-long-ago', 'deleted'] },
      { Authorization: `Bearer ${machineKey}` }
    );
    expect(later.body.kept.forget).toEqual(['deleted']);
  });

  it('cannot use its key for another machine', async () => {
    const mine = (await join()).body;
    const other = (await join()).body;
    expect(await token(mine.machineKey, other.nodeId)).toBe(401);
    expect(await token(other.machineKey, other.nodeId)).toBe(200);
  });

  it('is listed for its owner and nobody else', async () => {
    const { nodeId } = (await join()).body;
    await create();
    const mine = (await request('')).body.machines;
    expect(mine).toHaveLength(2);
    expect(mine.find((m: { nodeId: string }) => m.nodeId === nodeId)).toMatchObject({
      name: 'My box',
      os: 'linux',
      arch: 'amd64',
      poolScope: 'user',
      codeExpiresAt: null,
    });
    as('user-2');
    expect((await request('')).body.machines).toEqual([]);
  });

  it('is not listed as healthy after an hour of silence, whatever was stored', async () => {
    await join();
    const heard = (ago: number) =>
      sqlite
        .prepare(
          `UPDATE nodes SET status = 'running', health_status = 'healthy', heartbeat_stale_after_seconds = 180, last_heartbeat_at = ?`
        )
        .run(new Date(Date.now() - ago).toISOString());
    heard(3_600_000);
    expect((await request('')).body.machines).toMatchObject([{ healthStatus: 'unhealthy' }]);
    heard(10_000);
    expect((await request('')).body.machines).toMatchObject([{ healthStatus: 'healthy' }]);
  });

  it('names no project once the person has left it', async () => {
    await join(PROJECT_POOL);
    expect((await request('')).body.machines).toMatchObject([{ projectName: 'P' }]);
    sqlite.exec(`UPDATE project_members SET status = 'removed' WHERE user_id = 'user-1'`);
    expect((await request('')).body.machines).toMatchObject([
      { poolScope: 'project', projectId: null, projectName: null },
    ]);
  });

  it('stays listed when its stored facts cannot be read', async () => {
    await join();
    sqlite.exec(`UPDATE machine_enrollments SET facts_json = '{broken'`);
    expect((await request('')).body.machines).toMatchObject([{ name: 'My box', os: null }]);
  });
});

describe('who may use these routes', () => {
  it('needs an approved account for each of them', async () => {
    const { nodeId } = (await join()).body;
    env = { ...env, REQUIRE_APPROVAL: 'true' } as Env;
    state.user = { id: 'user-1', role: 'user', status: 'pending' };
    expect((await create()).status).toBe(403);
    expect((await request('')).status).toBe(403);
    const init = { method: 'PATCH', headers: { 'Content-Type': 'application/json' } };
    const renamed = await request(`/${nodeId}`, { ...init, body: JSON.stringify({ name: 'x' }) });
    expect(renamed.status).toBe(403);
    as('user-1');
    expect((await create()).status).toBe(201);
  });

  it('gives no code to an agent that is signed in for an hour, because a machine stays', async () => {
    state.agentSignIn = true;
    expect((await create()).status).toBe(403);
    expect(count('machine_enrollments')).toBe(0);
    expect((await request('')).status).toBe(200);
  });
});

describe('changing a machine', () => {
  const patch = (nodeId: string, body: unknown) =>
    request(`/${nodeId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const node = () => sqlite.prepare('SELECT * FROM nodes').get() as Record<string, unknown>;
  const pools = () =>
    sqlite.prepare('SELECT scope, owner_project_id AS project FROM capacity_pools').all();

  it('renames it and moves it, leaving no empty pool behind', async () => {
    const { nodeId } = (await join()).body;
    expect((await patch(nodeId, { name: '  Attic  ', pool: PROJECT_POOL })).status).toBe(200);
    expect(pools()).toEqual([{ scope: 'project', project: 'project-1' }]);
    expect(node()).toMatchObject({
      name: 'Attic',
      capacity_pool_id: (sqlite.prepare('SELECT id FROM capacity_pools').get() as { id: string })
        .id,
      capacity_pool_scope: 'project',
      capacity_pool_project_id: 'project-1',
    });
    expect((await request('')).body.machines).toMatchObject([
      { name: 'Attic', poolScope: 'project', projectId: 'project-1', projectName: 'P' },
    ]);
    // And back again.
    expect((await patch(nodeId, { pool: { scope: 'user' } })).status).toBe(200);
    expect(pools()).toEqual([{ scope: 'user', project: null }]);
    expect(node()).toMatchObject({ capacity_pool_scope: 'user', capacity_pool_project_id: null });
  });

  it('leaves no empty pool when the join command is run again after a move', async () => {
    const { code } = (await create(PROJECT_POOL)).body;
    const installId = crypto.randomUUID();
    const { nodeId } = (await enroll(code, installId)).body;
    await patch(nodeId, { pool: { scope: 'user' } });
    expect((await enroll(code, installId)).body.nodeId).toBe(nodeId);
    expect(pools()).toEqual([{ scope: 'user', project: null }]);
  });

  it('keeps the old pool while another machine or a cloud account is in it', async () => {
    const { nodeId } = (await join()).body;
    await join();
    await patch(nodeId, { pool: PROJECT_POOL });
    expect(pools()).toHaveLength(2);
  });

  it('changes nothing when the machine is already there', async () => {
    const { nodeId } = (await join()).body;
    const before = node();
    expect((await patch(nodeId, { pool: { scope: 'user' } })).status).toBe(200);
    expect(node()).toEqual(before);
    expect(pools()).toHaveLength(1);
  });

  it('is only for its owner, and only into a pool they may add to', async () => {
    const { nodeId } = (await join()).body;
    const before = node();
    as('user-2');
    expect((await patch(nodeId, { name: 'Mine now' })).status).toBe(404);
    expect((await patch(nodeId, { pool: { scope: 'user' } })).status).toBe(404);
    expect((await patch(nodeId, { pool: PROJECT_POOL })).status).toBe(403);
    expect(node()).toEqual(before);
    expect(pools()).toEqual([{ scope: 'user', project: null }]);
    as('user-1');
    expect((await patch(nodeId, { name: 'Attic' })).status).toBe(200);
  });

  it('refuses a machine that is being removed, and a machine SAM rents', async () => {
    const { nodeId } = (await join()).body;
    sqlite.exec(`UPDATE nodes SET status = 'destroying'`);
    expect((await patch(nodeId, { name: 'x' })).status).toBe(404);
    sqlite.exec(`UPDATE nodes SET status = 'running', node_class = 'managed'`);
    expect((await patch(nodeId, { name: 'x' })).status).toBe(404);
    sqlite.exec(`UPDATE nodes SET node_class = 'user-owned'`);
    expect((await patch(nodeId, { name: 'x' })).status).toBe(200);
  });

  it('refuses its owner a project where they may not add machines', async () => {
    const { nodeId } = (await join()).body;
    sqlite.exec(`UPDATE project_members SET role = 'viewer' WHERE user_id = 'user-1'`);
    expect((await patch(nodeId, { pool: PROJECT_POOL })).status).toBe(403);
    expect(pools()).toEqual([{ scope: 'user', project: null }]);
  });

  it('stays where it is when the new pool disappears before the move is written', async () => {
    const { nodeId } = (await join()).body;
    const before = node();
    const { batch } = env.DATABASE;
    env.DATABASE.batch = ((statements: D1PreparedStatement[]) => {
      sqlite.exec(`DELETE FROM capacity_pools WHERE scope = 'project'`);
      return batch.call(env.DATABASE, statements);
    }) as typeof batch;
    expect((await patch(nodeId, { pool: PROJECT_POOL })).status).toBe(409);
    expect(node()).toEqual(before);
  });

  it('refuses an empty change', async () => {
    const { nodeId } = (await join()).body;
    expect((await patch(nodeId, {})).status).toBe(400);
    expect((await patch(nodeId, { name: '   ' })).status).toBe(400);
  });

  it('ends with the machine in one pool and no empty one when two moves race', async () => {
    sqlite.exec(`
      INSERT INTO projects
        (id, user_id, name, normalized_name, installation_id, repository, created_by, created_at, updated_at)
        VALUES ('project-2', 'user-1', 'Q', 'q', 'i', 'o/q', 'user-1', '', '');
      INSERT INTO project_members (project_id, user_id, role, status, created_at, updated_at)
        VALUES ('project-2', 'user-1', 'admin', 'active', '', '');`);
    const { nodeId } = (await join()).body;
    const answers = await Promise.all([
      patch(nodeId, { pool: PROJECT_POOL }),
      patch(nodeId, { pool: { scope: 'project', projectId: 'project-2' } }),
    ]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(pools()).toHaveLength(1);
    expect(pools()).toMatchObject([{ project: node().capacity_pool_project_id }]);
  });
});

describe('what a person may add', () => {
  it('offers the projects whose pool they may use, and says when machines are off or full', async () => {
    expect((await request('')).body).toMatchObject({
      registrationEnabled: true,
      maxMachines: 5,
      poolProjects: [{ id: 'project-1', name: 'P' }],
    });
    state.settings = { 'machines.registrationEnabled': false, 'machines.maxPerUser': 2 };
    as('user-2');
    expect((await request('')).body).toMatchObject({
      registrationEnabled: false,
      maxMachines: 2,
      poolProjects: [],
    });
  });

  it('does not offer a project the person has left', async () => {
    sqlite.exec(`UPDATE project_members SET status = 'removed' WHERE user_id = 'user-1'`);
    expect((await request('')).body.poolProjects).toEqual([]);
  });
});
