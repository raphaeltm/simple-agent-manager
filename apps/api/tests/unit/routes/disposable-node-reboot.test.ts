import { readFileSync } from 'node:fs';

import { GcpProvider } from '@simple-agent-manager/providers';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import { buildProvisionedNodeHoldSqlPredicate } from '../../../src/services/provisioned-node-ownership';
import { createMemoryKv, createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const mocks = vi.hoisted(() => ({
  provider: { name: 'gcp', requestVMReboot: vi.fn(), getVMRebootStatus: vi.fn() },
  resolve: vi.fn(),
  info: vi.fn(),
}));
vi.mock('../../../src/services/node-teardown-authority', async (original) => ({
  ...(await original<typeof import('../../../src/services/node-teardown-authority')>()),
  resolvePinnedNodeProvider: mocks.resolve,
}));
vi.mock('../../../src/services/node-agent-diagnostics', () => ({
  getNodeSystemInfoFromNode: mocks.info,
}));
const { disposableNodeRebootRoutes } =
  await import('../../../src/routes/nodes/disposable-reboot-test');
let sqlite: Database.Database, env: Env;
const nodeId = 'test-node',
  workspaceId = 'test-workspace',
  userId = 'test-user';
const liveInfo = (seconds: number) => ({ hostUptimeSource: 'proc-uptime-live-v1', uptime: { seconds } });
const installationId = 'a'.repeat(32);
const plan = () => ({
  nodeId,
  workspaceId,
  userId,
  incarnation: 'test-incarnation',
  instanceId: '123456789',
  providerScope: 'test-project',
  location: 'us-central1-a',
  installationId,
  environment: 'staging',
  expiresAt: Date.now() + 600_000,
  deadlineSeconds: 300,
  disposable: true,
});
const app = new Hono<{ Bindings: Env; Variables: { auth: unknown } }>();
app.use('*', async (c, next) => {
  c.set('auth', {
    user: {
      id: c.req.header('x-user') ?? userId,
      role: c.req.header('x-role') ?? 'superadmin',
      status: 'active',
    },
  });
  await next();
});
app.onError(handleAppError).route('/api/nodes', disposableNodeRebootRoutes);
const request = (method = 'POST', headers: Record<string, string> = {}) =>
  app.request(
    `/api/nodes/${nodeId}/disposable-reboot-test`,
    {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(method === 'POST'
        ? {
            body: JSON.stringify({
              confirmInstanceId: '123456789',
              confirmIncarnation: 'test-incarnation',
              disposable: true,
            }),
          }
        : {}),
    },
    env
  );

beforeEach(async () => {
  vi.resetAllMocks();
  sqlite = new Database(':memory:');
  createSchemaTables(sqlite, [schema.nodes, schema.workspaces]);
  sqlite.exec(
    readFileSync(
      new URL('../../../src/db/migrations/0290_disposable_node_reboot_tests.sql', import.meta.url),
      'utf8'
    )
  );
  env = {
    DATABASE: createSqliteD1(sqlite),
    KV: createMemoryKv(),
    ENVIRONMENT: 'staging',
    SAM_INSTALLATION_ID: installationId,
  } as Env;
  sqlite
    .prepare(
      `INSERT INTO nodes(id,user_id,name,status,health_status,runtime,node_class,node_role,cloud_provider,provider_instance_id,vm_location,vm_size,runtime_incarnation_id,last_heartbeat_at) VALUES(?,?,?,'running','healthy','vm','managed','workspace','gcp','123456789','us-central1-a','small','test-incarnation',?)`
    )
    .run(nodeId, userId, 'disposable', new Date().toISOString());
  sqlite
    .prepare(
      `INSERT INTO workspaces(id,user_id,node_id,project_id,name,status,resolved_reservation_json) VALUES(?,?,?,'test-project','disposable','running',?)`
    )
    .run(workspaceId, userId, nodeId, JSON.stringify({ version: 3, exclusiveNode: true }));
  await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(plan()));
  mocks.resolve.mockResolvedValue({ provider: mocks.provider, providerName: 'gcp' });
  mocks.provider.requestVMReboot.mockResolvedValue({
    state: 'accepted',
    ticket: 'operation-ticket',
  });
  mocks.provider.getVMRebootStatus.mockResolvedValue({
    state: 'complete',
    startedAt: '2027-01-02T00:00:00Z',
  });
  mocks.info.mockResolvedValue(liveInfo(1000));
});
afterEach(() => {
  vi.unstubAllGlobals();
  sqlite.close();
  vi.useRealTimers();
});

describe('disposable reboot HTTP caller', () => {
  it('runs the documented CLI through the actual HTTP caller, SQL claim and real GCP adapter', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
    const authorized = plan();
    await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(authorized));
    const real = new GcpProvider('test-project', async () => 'synthetic-provider-token');
    mocks.resolve.mockResolvedValue({ provider: real, providerName: 'gcp' });
    const operation = {
      name: 'operation-123',
      operationType: 'reset',
      targetId: '123456789',
      status: 'DONE',
      startTime: '2027-01-02T00:00:00Z',
    };
    const providerFetch = vi.fn().mockImplementation(
      async (url: string, init?: RequestInit) =>
        new Response(
          JSON.stringify(
            init?.method === 'POST' || url.includes('/operations/')
              ? operation
              : {
                  id: '123456789',
                  name: 'test-vm',
                  status: 'RUNNING',
                  zone: 'zones/us-central1-a',
                  machineType: 'zones/us-central1-a/machineTypes/e2-medium',
                  creationTimestamp: '2027-01-01T00:00:00Z',
                  networkInterfaces: [],
                  labels: {
                    managed: 'simple-agent-manager',
                    installation: installationId,
                    node: nodeId,
                    incarnation: 'test-incarnation',
                    env: 'staging',
                    role: 'workspace',
                  },
                }
          )
        )
    );
    vi.stubGlobal('fetch', providerFetch);
    const { run } = await import('../../../../../scripts/e2e/disposable-node-reboot.mjs');
    const output: string[] = [];
    const code = await run(['run', 'staging2', '--plan', 'plan.json'], {
      env: { SAM_OIDC_TOKEN: 'synthetic-login' },
      read: async () => JSON.stringify(authorized),
      out: (line: string) => output.push(line),
      now: () => Date.now(),
      sleep: async () => {
        vi.setSystemTime(new Date('2027-01-02T00:01:00Z'));
        mocks.info.mockResolvedValue(liveInfo(30));
        sqlite
          .prepare('UPDATE nodes SET last_heartbeat_at=?')
          .run(new Date(Date.now() - 1000).toISOString());
      },
      fetch: async (url: string, init: RequestInit) =>
        url.includes('workload-identity-login')
          ? new Response(JSON.stringify({ sessionCookie: 'synthetic-cookie' }))
          : app.request(new URL(url).pathname, init, env),
    });
    expect(code).toBe(0);
    expect(providerFetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(providerFetch.mock.calls.find(([, init]) => init?.method === 'POST')?.[0]).toContain(
      '/instances/123456789/reset?requestId='
    );
    expect(output.at(-1)).toContain('"recovery":"recovered"');
    expect(output.join('')).not.toContain('synthetic-');
  });
  it('claims once under overlapping starts and fences admission until deletion', async () => {
    const responses = await Promise.all([request(), request()]);
    expect(responses.map((r) => r.status)).toEqual([202, 202]);
    expect(mocks.provider.requestVMReboot).toHaveBeenCalledTimes(1);
    expect(mocks.provider.requestVMReboot.mock.calls[0]?.[0]).toMatchObject({
      id: plan().instanceId,
      location: plan().location,
      providerScope: 'test-project',
      labels: {
        installation: installationId,
        node: nodeId,
        incarnation: 'test-incarnation',
        env: 'staging',
      },
    });
    const hold = buildProvisionedNodeHoldSqlPredicate('n');
    sqlite.exec(
      'CREATE TABLE tasks(id TEXT,auto_provisioned_node_id TEXT,workspace_id TEXT,status TEXT)'
    );
    expect(
      sqlite
        .prepare(`SELECT n.id FROM nodes n WHERE n.id = ? ${hold.sql}`)
        .all(nodeId, ...hold.binds)
    ).toEqual([]);
  });

  it.each(['production', 'prod', '', 'custom'])(
    'refuses environment %s with no provider call',
    async (environment) => {
      env.ENVIRONMENT = environment;
      expect((await request()).status).toBe(404);
      expect(mocks.resolve).not.toHaveBeenCalled();
    }
  );
  it.each([{ 'x-user': 'foreign' }, { 'x-role': 'user' }])('refuses caller %j', async (headers) => {
    expect((await request('POST', headers)).status).toBe(403);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
  it.each([
    "UPDATE nodes SET node_class='user-owned'",
    "UPDATE nodes SET runtime='cf-container'",
    "UPDATE nodes SET cloud_provider='hetzner'",
    "UPDATE nodes SET node_role='deployment'",
    "UPDATE nodes SET status='destroying'",
    "UPDATE nodes SET provider_instance_id='987'",
    "UPDATE nodes SET runtime_incarnation_id='replacement'",
    "UPDATE nodes SET vm_location='europe-west3-a'",
    "UPDATE workspaces SET user_id='foreign'",
    "UPDATE workspaces SET resolved_reservation_json='{}'",
  ])('refuses an unsafe target: %s', async (sql) => {
    sqlite.exec(sql);
    expect((await request()).status).toBe(409);
    expect(mocks.provider.requestVMReboot).not.toHaveBeenCalled();
  });
  it.each([
    'installationId',
    'environment',
    'userId',
    'workspaceId',
    'nodeId',
    'incarnation',
    'instanceId',
    'location',
  ])('refuses changed plan %s', async (key) => {
    const wrong = { ...plan(), [key]: key === 'instanceId' ? '987654321' : 'foreign' };
    await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(wrong));
    expect((await request()).status).toBe(
      ['installationId', 'environment', 'userId', 'nodeId'].includes(key) ? 403 : 409
    );
    expect(mocks.provider.requestVMReboot).not.toHaveBeenCalled();
  });
  it.each([
    "UPDATE nodes SET node_class='user-owned'",
    "UPDATE nodes SET runtime='cf-container'",
    "UPDATE nodes SET cloud_provider='hetzner'",
    "UPDATE nodes SET node_role='deployment'",
    "UPDATE nodes SET status='destroying'",
    "UPDATE nodes SET provider_instance_id='987'",
    "UPDATE nodes SET runtime_incarnation_id='replacement'",
    "UPDATE nodes SET vm_location='europe-west3-a'",
    "UPDATE nodes SET runtime_termination_confirmed_at='2027-01-02T00:00:00Z'",
    "UPDATE nodes SET provider_deletion_requested_at='2027-01-02T00:00:00Z'",
    "UPDATE workspaces SET user_id='foreign'",
    "UPDATE workspaces SET status='stopped'",
    "UPDATE workspaces SET resolved_reservation_json='{}'",
  ])('cannot claim when authority changes during awaited host evidence: %s', async (sql) => {
    mocks.info.mockImplementationOnce(async () => {
      sqlite.exec(sql);
      return liveInfo(1000);
    });
    expect((await request()).status).toBe(409);
    expect(mocks.provider.requestVMReboot).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT count(*) AS count FROM disposable_node_reboot_tests').get())
      .toEqual({ count: 0 });
  });
  it('refuses missing authorization and unsupported pinned provider', async () => {
    await env.KV.delete(`disposable-node-reboot-test:${nodeId}`);
    expect((await request()).status).toBe(403);
    await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(plan()));
    mocks.resolve.mockResolvedValue({ provider: { name: 'other' }, providerName: 'other' });
    expect((await request()).status).toBe(409);
  });
  it('keeps a lost provider response unknown and never resends', async () => {
    mocks.provider.requestVMReboot.mockRejectedValue(new Error('response lost'));
    expect((await request()).status).toBe(202);
    expect(await (await request()).json()).toMatchObject({ dispatch: 'unknown' });
    expect(await (await request('GET')).json()).toMatchObject({
      dispatch: 'unknown',
      recovery: 'unproven',
    });
    expect(mocks.provider.requestVMReboot).toHaveBeenCalledTimes(1);
  });
  it('requires a new host boot plus current heartbeat, independently from provider completion', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
    await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(plan()));
    expect((await request()).status).toBe(202);
    expect(await (await request('GET')).json()).toMatchObject({
      provider: { state: 'complete' },
      recovery: 'unproven',
    });
    vi.setSystemTime(new Date('2027-01-02T00:01:00Z'));
    mocks.info.mockResolvedValue(liveInfo(30));
    sqlite
      .prepare('UPDATE nodes SET last_heartbeat_at=?')
      .run(new Date(Date.now() - 1000).toISOString());
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'recovered' });
  });
  it.each([null, '2027-01-01T23:59:59Z', '2027-01-02T00:00:20Z', '2027-01-02T00:02:00Z'])(
    'withholds recovery for invalid heartbeat %s even with a fresh host boot',
    async (heartbeat) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
      await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(plan()));
      await request();
      vi.setSystemTime(new Date('2027-01-02T00:01:00Z'));
      mocks.info.mockResolvedValue(liveInfo(30));
      sqlite.prepare('UPDATE nodes SET last_heartbeat_at=?').run(heartbeat);
      expect(await (await request('GET')).json()).toMatchObject({ recovery: 'unproven' });
      sqlite.prepare('UPDATE nodes SET last_heartbeat_at=?').run('2027-01-02T00:00:59Z');
      expect(await (await request('GET')).json()).toMatchObject({ recovery: 'recovered' });
    }
  );
  it.each(['running', 'stopped', 'sleeping', 'creating', 'error'])(
    'refuses a shared node with another %s workspace',
    async (status) => {
      sqlite.prepare(`INSERT INTO workspaces(id,user_id,node_id,project_id,name,status)
        VALUES('another-workspace',?,?,'test-project','other',?)`).run(userId, nodeId, status);
      expect((await request()).status).toBe(409);
      expect(mocks.provider.requestVMReboot).not.toHaveBeenCalled();
      expect(sqlite.prepare('SELECT count(*) AS count FROM disposable_node_reboot_tests').get())
        .toEqual({ count: 0 });
      sqlite.exec("UPDATE workspaces SET status='deleted' WHERE id='another-workspace'");
      expect((await request()).status).toBe(202);
      expect(mocks.provider.requestVMReboot).toHaveBeenCalledTimes(1);
    }
  );
  it('requires a current heartbeat even when a post-boot heartbeat exists', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
    env.NODE_HEARTBEAT_STALE_SECONDS = '10';
    await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(plan()));
    await request();
    vi.setSystemTime(new Date('2027-01-02T00:01:00Z'));
    mocks.info.mockResolvedValue(liveInfo(30));
    sqlite.prepare('UPDATE nodes SET last_heartbeat_at=?').run('2027-01-02T00:00:40Z');
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'unproven' });
    sqlite.prepare('UPDATE nodes SET last_heartbeat_at=?').run('2027-01-02T00:00:59Z');
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'recovered' });
  });
  it('accepts a proven new boot when delayed inspection uptime exceeds pre-reset uptime', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
    await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(plan()));
    mocks.info.mockResolvedValue(liveInfo(120));
    await request();
    vi.setSystemTime(new Date('2027-01-02T00:04:00Z'));
    mocks.info.mockResolvedValue(liveInfo(170));
    sqlite.prepare('UPDATE nodes SET last_heartbeat_at=?').run('2027-01-02T00:03:59Z');
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'recovered' });
  });
  it.each(['pending', 'failed'])('does not claim SAM recovery on provider %s', async (state) => {
    await request();
    mocks.provider.getVMRebootStatus.mockResolvedValue({
      state,
      ...(state === 'failed' ? { message: 'provider refused' } : {}),
    });
    expect(await (await request('GET')).json()).toMatchObject({
      provider: { state },
      recovery: 'unproven',
    });
  });
  it('times out without retry or accepting late completion', async () => {
    await request();
    sqlite.exec("UPDATE disposable_node_reboot_tests SET deadline_at='2000-01-01T00:00:00Z'");
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'timed_out' });
    expect(mocks.provider.requestVMReboot).toHaveBeenCalledTimes(1);
  });

  it('does not send if plan expiry lands during the real provider final lookup', async () => {
    await env.KV.put(
      `disposable-node-reboot-test:${nodeId}`,
      JSON.stringify({ ...plan(), expiresAt: Date.now() + 100 })
    );
    const real = new GcpProvider('test-project', async () => 'synthetic-provider-token');
    mocks.resolve.mockResolvedValue({ provider: real, providerName: 'gcp' });
    const fetch = vi.fn().mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return new Response(
        JSON.stringify({
          id: '123456789',
          name: 'test-vm',
          status: 'RUNNING',
          zone: 'zones/us-central1-a',
          machineType: 'zones/us-central1-a/machineTypes/e2-medium',
          creationTimestamp: '2027-01-01T00:00:00Z',
          networkInterfaces: [],
          labels: {
            managed: 'simple-agent-manager',
            installation: installationId,
            node: nodeId,
            incarnation: 'test-incarnation',
            env: 'staging',
            role: 'workspace',
          },
        })
      );
    });
    vi.stubGlobal('fetch', fetch);
    expect(await (await request()).json()).toMatchObject({ dispatch: 'unknown' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('withholds success when awaited evidence crosses the recovery deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
    await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(plan()));
    await request();
    mocks.provider.getVMRebootStatus.mockImplementation(async () => {
      vi.setSystemTime(new Date('2027-01-02T00:05:01Z'));
      sqlite
        .prepare('UPDATE nodes SET last_heartbeat_at=?')
        .run(new Date(Date.now() - 1000).toISOString());
      return { state: 'complete', startedAt: '2027-01-02T00:00:00Z' };
    });
    mocks.info.mockResolvedValue(liveInfo(30));
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'timed_out' });
  });

  it('does not count an unrelated boot before the provider operation started', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
    await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(plan()));
    await request();
    vi.setSystemTime(new Date('2027-01-02T00:01:00Z'));
    mocks.info.mockResolvedValue(liveInfo(30));
    sqlite
      .prepare('UPDATE nodes SET last_heartbeat_at=?')
      .run(new Date(Date.now() - 1000).toISOString());
    mocks.provider.getVMRebootStatus.mockResolvedValue({
      state: 'complete',
      startedAt: '2027-01-02T00:00:40Z',
    });
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'unproven' });
    mocks.provider.getVMRebootStatus.mockResolvedValue({
      state: 'complete',
      startedAt: '2027-01-02T00:00:20Z',
    });
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'recovered' });
  });

  it('keeps bounded polling possible while the rebooted host is unreachable', async () => {
    await request();
    mocks.info.mockRejectedValue(new Error('node agent unavailable'));
    expect(await (await request('GET')).json()).toMatchObject({
      recovery: 'unproven',
      diagnostic: 'host_boot_evidence_unavailable',
    });
    expect(mocks.provider.requestVMReboot).toHaveBeenCalledTimes(1);
  });
  it('refuses legacy cached uptime before claiming or dispatching a reset', async () => {
    mocks.info.mockResolvedValue({ uptime: { seconds: 1000 } });
    const response = await request();
    expect(response.status).toBe(409);
    expect((await response.json()).message).toContain('live host uptime');
    expect(mocks.provider.requestVMReboot).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT count(*) AS count FROM disposable_node_reboot_tests').get())
      .toEqual({ count: 0 });
  });
  it('cannot recover from cached evidence after dispatch, with a fresh boot-shaped value', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
    await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(plan()));
    await request();
    vi.setSystemTime(new Date('2027-01-02T00:01:00Z'));
    sqlite.prepare('UPDATE nodes SET last_heartbeat_at=?').run('2027-01-02T00:00:59Z');
    mocks.info.mockResolvedValue({ uptime: { seconds: 30 } });
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'unproven' });
    mocks.info.mockResolvedValue(liveInfo(30));
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'recovered' });
    expect(mocks.provider.requestVMReboot).toHaveBeenCalledTimes(1);
  });
  it('does not turn procfs centisecond truncation into post-operation boot proof', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
    await env.KV.put(`disposable-node-reboot-test:${nodeId}`, JSON.stringify(plan()));
    await request();
    vi.setSystemTime(new Date('2027-01-02T00:01:00Z'));
    sqlite.prepare('UPDATE nodes SET last_heartbeat_at=?').run('2027-01-02T00:00:59Z');
    mocks.info.mockResolvedValue(liveInfo(60));
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'unproven' });
    mocks.info.mockResolvedValue(liveInfo(59.98));
    expect(await (await request('GET')).json()).toMatchObject({ recovery: 'recovered' });
  });
});
