import { GcpProvider, HetznerProvider } from '@simple-agent-manager/providers';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { AppError } from '../../../src/middleware/error';
import { registerDeploymentEnvironmentLifecycleRoutes } from '../../../src/routes/deployment-environment-lifecycle';
import { nodesRoutes } from '../../../src/routes/nodes';
import { runDeploymentNodeCleanup } from '../../../src/scheduled/deployment-node-cleanup';
import { cleanupDeploymentNode } from '../../../src/services/deployment-node-cleanup';
import { provisionDeploymentNode } from '../../../src/services/deployment-provisioning';
import { deleteDNSRecord } from '../../../src/services/dns';
import { teardownDeploymentEnvironmentOnNode } from '../../../src/services/node-agent';
import { stopNodeResources } from '../../../src/services/node-resource-lifecycle';
import { recordDeploymentEnvironmentLifecycleEventBestEffort } from '../../../src/services/project-lifecycle-events';
import { exactProviderCredentialBindingFromPlacementSnapshot } from '../../../src/services/provider-credential-exact';
import { createProviderForUser } from '../../../src/services/provider-credentials';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const provider = vi.hoisted(() => ({
  deleteVM: vi.fn(),
  listVMs: vi.fn(),
  getVM: vi.fn(),
  detachVolume: vi.fn(),
  attachVolume: vi.fn(),
}));
vi.mock('../../../src/services/deployment-provisioning', () => ({
  provisionDeploymentNode: vi.fn(),
}));
vi.mock('../../../src/services/provider-credentials', () => ({
  createProviderForUser: vi.fn(async (_db, _user, _key, _env, _provider, _project, binding) => {
    if (binding && binding.credentialFingerprint !== 'sha256:original')
      throw new Error('Credential rotated');
    return { provider, providerName: 'hetzner' };
  }),
  exactProviderCredentialBindingFromPlacementSnapshot: (
    snapshot: Parameters<typeof exactProviderCredentialBindingFromPlacementSnapshot>[0]
  ) => exactProviderCredentialBindingFromPlacementSnapshot(snapshot),
}));
vi.mock('../../../src/lib/secrets', () => ({ getCredentialEncryptionKey: () => 'test-key' }));
vi.mock('../../../src/services/dns', () => ({
  deleteDNSRecord: vi.fn(),
  cleanupAppRouteDNSRecords: vi.fn(async () => 0),
}));
vi.mock('../../../src/services/workspace-lifecycle-finalizer', () => ({
  finalizeWorkspaceLifecycleClosure: vi.fn(),
}));
vi.mock('../../../src/services/project-lifecycle-events', () => ({
  recordDeploymentEnvironmentLifecycleEventBestEffort: vi.fn(),
}));
vi.mock('../../../src/services/node-agent', () => ({
  teardownDeploymentEnvironmentOnNode: vi.fn(),
  getNodeAgentBackgroundRequestTimeoutMs: () => 5000,
}));
vi.mock('../../../src/services/deployment-environment-summary', () => ({
  buildDeploymentEnvironmentResponse: vi.fn(async (_db, _env, row) => row),
}));
vi.mock('../../../src/middleware/auth', () => ({
  getUserId: () => 'user',
  requireAuth: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requireApproved: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../../../src/middleware/project-auth', async (original) => ({
  ...(await original<typeof import('../../../src/middleware/project-auth')>()),
  requireProjectCapability: vi.fn(),
}));

let sqlite: Database.Database;
let env: Env;
const options = { retryAfterMs: 60000, requestTimeoutMs: 5000 };
function row() {
  return sqlite.prepare('SELECT * FROM nodes WHERE id = ?').get('node') as Record<string, unknown>;
}
function environment() {
  return sqlite
    .prepare('SELECT * FROM deployment_environments WHERE id = ?')
    .get('environment') as Record<string, unknown>;
}
async function seedNode(overrides: Partial<schema.Node> = {}) {
  await drizzle(env.DATABASE)
    .insert(schema.nodes)
    .values({
      id: 'node',
      userId: 'user',
      name: 'deployment',
      status: 'running',
      runtime: 'vm',
      nodeClass: 'managed',
      nodeRole: 'deployment',
      workloadRole: 'deployment',
      vmSize: 'small',
      vmLocation: 'fsn1',
      cloudProvider: 'hetzner',
      providerInstanceId: '123',
      runtimeIncarnationId: 'incarnation',
      createdAt: '2026-10-22T08:53:43.601Z',
      updatedAt: '2026-10-22T08:53:43.601Z',
      placementCredentialSource: 'user',
      placementCredentialReference: 'credentials:original',
      placementCredentialVersion: 1,
      placementCredentialFingerprint: 'sha256:original',
      capacityPoolId: 'pool',
      capacityPoolScope: 'user',
      capacityPoolRevision: 1,
      capacitySourceId: 'source',
      capacitySourceGeneration: 1,
      capacityPoolCandidateId: 'candidate',
      providerInstanceType: 'cx23',
      providerInstanceVcpuCount: 2,
      providerInstanceMemoryMb: 4096,
      ...overrides,
    });
}
async function seedEnvironment(status = 'active') {
  await drizzle(env.DATABASE)
    .insert(schema.deploymentEnvironments)
    .values({
      id: 'environment',
      projectId: 'project',
      name: 'app',
      nodeId: 'node',
      status,
    } as schema.NewDeploymentEnvironmentRow);
}
function app() {
  const app = new Hono<{ Bindings: Env }>();
  app.onError((e, c) => c.json({ message: e.message }, e instanceof AppError ? e.statusCode : 500));
  registerDeploymentEnvironmentLifecycleRoutes(app);
  return app;
}
const start = () =>
  app().request('/project/environments/environment/start', { method: 'POST' }, env);
const stop = () => app().request('/project/environments/environment/stop', { method: 'POST' }, env);

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  env = {
    DATABASE: createSqliteD1(sqlite),
    ENVIRONMENT: 'production',
    SAM_INSTALLATION_ID: '0123456789abcdef0123456789abcdef',
  } as Env;
  vi.clearAllMocks();
  provider.deleteVM.mockResolvedValue(undefined);
  provider.listVMs.mockResolvedValue([]);
  provider.attachVolume.mockResolvedValue({ linuxDevice: '/dev/data' });
});
afterEach(() => {
  sqlite.close();
  vi.unstubAllGlobals();
});

describe('deployment teardown with real SQL and strict provider boundary', () => {
  async function gcpDeletion(
    mode: 'slow' | 'failed' | 'stalled' | 'interrupted' | 'refused' | 'foreign',
    providerless = false
  ) {
    vi.useFakeTimers({ now: Date.parse('2026-12-08T12:00:00Z'), toFake: ['Date'] });
    onTestFinished(() => vi.useRealTimers());
    await seedNode({
      cloudProvider: 'gcp',
      providerInstanceId: providerless ? null : '123',
      vmLocation: 'us-central1-a',
      providerInstanceType: 'e2-medium',
    });
    await seedEnvironment();
    sqlite
      .prepare(
        "INSERT INTO deployment_releases (id,environment_id,version) VALUES ('release','environment',1)"
      )
      .run();
    const began = Date.now();
    let deletes = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'DELETE') {
        deletes++;
        if (mode === 'refused')
          return Response.json(
            { error: { code: 403, message: 'GCP submission refused' } },
            { status: 403 }
          );
        // The write-ahead ticket must survive a lost response after GCP accepts DELETE.
        if (mode === 'interrupted') {
          const signal = init.signal!;
          return await new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return Response.json({ name: 'delete-op', status: 'PENDING' });
      }
      if (url.includes('/operations/delete-op'))
        return Response.json({
          name: 'delete-op',
          status: Date.now() - began < 90_000 ? 'PENDING' : 'DONE',
        });
      if (url.includes('/operations?')) {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return Response.json({
          items: [
            {
              name: 'delete-op',
              operationType: 'delete',
              targetId: '123',
              status: mode === 'stalled' || Date.now() - began < 90_000 ? 'PENDING' : 'DONE',
              ...(mode === 'failed' && Date.now() - began >= 90_000
                ? { error: { errors: [{ code: 'RESOURCE_IN_USE', message: 'delete refused' }] } }
                : {}),
            },
          ],
        });
      }
      if (url.includes('/instances/'))
        return Response.json({
          id: '123',
          name: 'node-node',
          status: 'RUNNING',
          zone: 'zones/us-central1-a',
          machineType: 'zones/us-central1-a/machineTypes/e2-medium',
          creationTimestamp: '2026-10-22T08:53:44Z',
          networkInterfaces: [],
          labels: {
            managed: 'simple-agent-manager',
            node: 'node',
            role: 'deployment',
            env: 'production',
            installation: mode === 'foreign' ? 'foreign-installation' : env.SAM_INSTALLATION_ID,
            incarnation: 'incarnation',
            'sam-managed': 'true',
          },
        });
      throw new Error(`Unexpected GCP request: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    const original = vi.mocked(createProviderForUser).getMockImplementation()!;
    onTestFinished(() => vi.mocked(createProviderForUser).mockImplementation(original));
    vi.mocked(createProviderForUser).mockResolvedValue({
      provider: new GcpProvider('test-project', async () => 'fixture-token'),
      providerName: 'gcp',
    });
    return { began, fetch, deletes: () => deletes };
  }

  it.each(['slow', 'interrupted', 'refused', 'foreign'] as const)(
    'recovers a missing GCP provider ID before a %s deletion attempt',
    async (mode) => {
      const gcp = await gcpDeletion(mode, true);
      sqlite.prepare("UPDATE deployment_environments SET status = 'stopping'").run();
      sqlite.prepare("UPDATE nodes SET status = 'destroying'").run();
      expect(row().provider_instance_id).toBeNull();
      if (mode === 'foreign') {
        expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 1 });
        expect(row()).toMatchObject({
          provider_instance_id: null,
          runtime_termination_confirmed_at: null,
        });
        expect(environment()).toMatchObject({ status: 'error', node_id: 'node' });
        expect(gcp.deletes()).toBe(0);
        return;
      }
      if (mode === 'slow') {
        expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 0 });
      } else {
        // Reproduce the sweep's conservative pre-I/O backoff for a lost response.
        sqlite
          .prepare('UPDATE nodes SET cleanup_backoff_until = ?')
          .run(new Date(gcp.began + 60 * 60_000).toISOString());
        const result = await cleanupDeploymentNode(env, 'node', 'user', {
          ...options,
          retryAfterMs: 60 * 60_000,
          requestTimeoutMs: 100,
        });
        if (mode === 'interrupted') expect(result).toMatchObject({ pending: true, warnings: [] });
        else expect(result.warnings.join('; ')).toContain('GCP submission refused');
      }
      expect(row().provider_instance_id).toBe('123');
      expect(row().runtime_termination_confirmed_at).toBeNull();
      if (mode === 'refused') {
        expect(environment()).toMatchObject({ status: 'error', node_id: 'node' });
        expect((await start()).status).toBe(409);
        expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 0 });
        expect(gcp.deletes()).toBe(1);
        return;
      }
      expect(environment()).toMatchObject({ status: 'stopping', node_id: 'node' });
      expect(Date.parse(String(row().cleanup_backoff_until)) - gcp.began).toBeLessThan(60_000);
      vi.setSystemTime(gcp.began + 5 * 60_000);
      expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 1, failed: 0 });
      expect(gcp.deletes()).toBe(1);
      expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
      expect(row().runtime_termination_confirmed_at).toEqual(expect.any(String));
    }
  );

  it('resumes a GCP delete longer than one request budget, then starts the environment again', async () => {
    const gcp = await gcpDeletion('slow');
    const response = await stop();
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      lifecycle: { stopped: false, nodeDeleted: false },
    });
    expect(row().provider_deletion_requested_at).toEqual(expect.any(String));
    expect(environment()).toMatchObject({ status: 'stopping', node_id: 'node' });
    expect(row()).toMatchObject({ status: 'destroying', runtime_termination_confirmed_at: null });
    expect(recordDeploymentEnvironmentLifecycleEventBestEffort).not.toHaveBeenCalled();
    expect((await start()).status).toBe(409);
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 0 });
    vi.setSystemTime(gcp.began + 60_000);
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 0 });
    expect(environment().status).toBe('stopping');
    vi.setSystemTime(gcp.began + 5 * 60_000);
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 1, failed: 0 });
    expect(gcp.deletes()).toBe(1);
    expect(row()).toMatchObject({
      status: 'deleted',
      runtime_termination_confirmed_at: expect.any(String),
    });
    expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
    expect(recordDeploymentEnvironmentLifecycleEventBestEffort).toHaveBeenCalledExactlyOnceWith(
      env,
      expect.objectContaining({
        projectId: 'project',
        environmentId: 'environment',
        lifecycle: 'stopped',
        status: 'stopped',
        nodeId: 'node',
        userId: 'user',
        occurredAt: new Date(gcp.began + 5 * 60_000).toISOString(),
      })
    );
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 0 });
    expect((await stop()).status).toBe(200);
    expect(recordDeploymentEnvironmentLifecycleEventBestEffort).toHaveBeenCalledTimes(1);
    vi.mocked(provisionDeploymentNode).mockImplementationOnce(async () => {
      await seedNode({ id: 'replacement', providerInstanceId: '456' });
      sqlite.prepare("UPDATE deployment_environments SET node_id = 'replacement'").run();
      return {
        nodeId: 'replacement',
        provisioningStarted: false,
        provisioningPromise: Promise.resolve(),
      };
    });
    const restarted = await start();
    expect(restarted.status, await restarted.clone().text()).toBe(200);
  }, 25_000);

  it.each(['failed', 'stalled'] as const)(
    'surfaces a genuinely %s GCP delete and preserves proof fences',
    async (mode) => {
      const gcp = await gcpDeletion(mode);
      expect((await stop()).status).toBe(200);
      vi.setSystemTime(gcp.began + (mode === 'failed' ? 5 : 35) * 60_000);
      expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 1 });
      expect(environment()).toMatchObject({
        status: 'error',
        node_id: 'node',
        observed_status: 'failed',
      });
      expect(environment().observed_error_message).toContain(
        mode === 'failed' ? 'RESOURCE_IN_USE' : 'teardown_deletion_unconfirmed'
      );
      expect(row().runtime_termination_confirmed_at).toBeNull();
      expect((await start()).status).toBe(409);
      expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 0 });
      expect(gcp.deletes()).toBe(1);
      expect(recordDeploymentEnvironmentLifecycleEventBestEffort).not.toHaveBeenCalled();
    }
  );

  it('resumes an accepted GCP DELETE after its HTTP response exceeds the attempt deadline', async () => {
    const gcp = await gcpDeletion('interrupted');
    sqlite.prepare("UPDATE deployment_environments SET status = 'stopping'").run();
    expect(
      await cleanupDeploymentNode(env, 'node', 'user', { ...options, requestTimeoutMs: 100 })
    ).toMatchObject({
      pending: true,
      nodeDeleted: false,
      warnings: [],
    });
    expect(environment().status).toBe('stopping');
    expect(row().runtime_termination_confirmed_at).toBeNull();
    vi.setSystemTime(gcp.began + 5 * 60_000);
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 1, failed: 0 });
    expect(gcp.deletes()).toBe(1);
    expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
  });

  it.each(['before_receipt', 'foreign_receipt', 'replacement', 'expired'] as const)(
    'does not excuse a timed-out GCP request with %s evidence',
    async (kind) => {
      const gcp = await gcpDeletion('interrupted');
      sqlite.prepare("UPDATE deployment_environments SET status = 'stopping'").run();
      const originalFetch = gcp.fetch.getMockImplementation()!;
      gcp.fetch.mockImplementation(async (input, init) => {
        if (kind === 'before_receipt' || init?.method === 'DELETE') {
          if (kind === 'foreign_receipt') {
            const receipt = JSON.parse(String(row().provider_deletion_json));
            sqlite
              .prepare('UPDATE nodes SET provider_deletion_json = ?')
              .run(JSON.stringify({ ...receipt, runtimeIncarnationId: 'foreign' }));
          }
          if (kind === 'replacement')
            sqlite
              .prepare(
                "UPDATE nodes SET runtime_incarnation_id = 'replacement', error_message = 'replacement diagnostic'"
              )
              .run();
          if (kind === 'expired') vi.setSystemTime(gcp.began + 31 * 60_000);
          const signal = init!.signal!;
          return await new Promise<Response>((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          );
        }
        return originalFetch(input, init);
      });
      const result = await cleanupDeploymentNode(env, 'node', 'user', {
        ...options,
        requestTimeoutMs: 100,
      });
      expect(result.pending).not.toBe(true);
      expect(result.warnings).toHaveLength(1);
      expect(row().runtime_termination_confirmed_at).toBeNull();
      if (kind === 'replacement') {
        expect(row()).toMatchObject({
          runtime_incarnation_id: 'replacement',
          error_message: 'replacement diagnostic',
        });
        expect(environment().status).toBe('stopping');
      } else
        expect(environment()).toMatchObject({
          status: 'error',
          observed_status: 'failed',
          node_id: 'node',
        });
    }
  );

  it('uses the node limit as a page size and reaches healthy work behind a full failing page', async () => {
    env.NODE_CLEANUP_SWEEP_LIMIT = '2';
    provider.deleteVM.mockImplementation(async (id) => {
      if (id !== 'last') throw new Error('provider refused');
    });
    for (let i = 0; i < 5; i++) {
      await seedNode({
        id: `page-${i}`,
        providerInstanceId: i === 4 ? 'last' : `vm-${i}`,
        status: 'destroying',
      });
    }
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 1, failed: 4 });
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 0 });
    expect(provider.deleteVM).toHaveBeenCalledTimes(5);
  });

  it('backs off a proved-deleted linked node whose DNS cleanup fails, across pages and sweeps', async () => {
    await seedNode({
      status: 'deleted',
      runtimeTerminationConfirmedAt: '2026-12-08T11:00:00Z',
      backendDnsRecordId: 'dns',
    });
    await seedEnvironment('stopping');
    vi.mocked(deleteDNSRecord).mockRejectedValue(new Error('DNS unavailable'));
    onTestFinished(() => vi.mocked(deleteDNSRecord).mockResolvedValue(undefined));
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 1 });
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 0 });
    expect(deleteDNSRecord).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({
      status: 'deleted',
      runtime_termination_confirmed_at: '2026-12-08T11:00:00Z',
      backend_dns_record_id: 'dns',
    });
    expect(environment()).toMatchObject({ status: 'error', node_id: 'node' });
    expect(provider.deleteVM).not.toHaveBeenCalled();
  });

  it('stops at the sweep deadline and reaches the next page on a later tick', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-08T12:00:00Z'), toFake: ['Date'] });
    onTestFinished(() => vi.useRealTimers());
    env.NODE_CLEANUP_SWEEP_LIMIT = '2';
    provider.deleteVM.mockImplementation(async (id) => {
      vi.setSystemTime(Date.now() + 10_000);
      if (id !== 'last') throw new Error('provider refused');
    });
    for (let i = 0; i < 5; i++)
      await seedNode({
        id: `page-${i}`,
        providerInstanceId: i === 4 ? 'last' : `vm-${i}`,
        status: 'destroying',
      });
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 2 });
    expect(provider.deleteVM).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 2 });
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 1, failed: 0 });
    expect(provider.deleteVM).toHaveBeenCalledTimes(5);
  });

  function seedAttachedVolume(id = 'volume', serverId = '123', envId = 'environment') {
    sqlite
      .prepare(
        `INSERT INTO deployment_volumes
      (id,environment_id,name,provider_volume_id,provider_name,location,attached_server_id,linux_device,status)
      VALUES (?,?,?,?,'hetzner','fsn1',?,'/dev/data','attached')`
      )
      .run(id, envId, id, 'physical-' + id, serverId);
    sqlite
      .prepare('UPDATE deployment_environments SET requires_volumes = 1 WHERE id = ?')
      .run(envId);
  }

  it('pauses a failed first apply when the agent confirms the compose project is absent', async () => {
    await seedNode();
    await seedEnvironment('error');
    seedAttachedVolume();
    vi.mocked(teardownDeploymentEnvironmentOnNode).mockResolvedValueOnce({
      environmentId: 'environment',
      status: 'torn_down',
    });
    const response = await stop();
    expect(response.status, await response.clone().text()).toBe(200);
    expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
    expect(
      sqlite.prepare('SELECT status,attached_server_id FROM deployment_volumes').get()
    ).toEqual({ status: 'available', attached_server_id: null });
    expect(provider.detachVolume).toHaveBeenCalledOnce();
    expect(provider.deleteVM).toHaveBeenCalledOnce();
  });

  it.each(['previous-agent', null])(
    'preserves existing torn_down Pause success for agent %s',
    async (agentVersion) => {
      await seedNode({ agentVersion });
      await seedEnvironment('active');
      seedAttachedVolume();
      env.VM_AGENT_REQUIRED_VERSION = 'current-agent';
      vi.mocked(teardownDeploymentEnvironmentOnNode).mockResolvedValueOnce({
        environmentId: 'environment',
        status: 'torn_down',
      });
      expect((await stop()).status).toBe(200);
      expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
      expect(
        sqlite.prepare('SELECT status,attached_server_id FROM deployment_volumes').get()
      ).toEqual({ status: 'available', attached_server_id: null });
      expect(teardownDeploymentEnvironmentOnNode).toHaveBeenCalledOnce();
      expect(provider.detachVolume).toHaveBeenCalledOnce();
      expect(provider.deleteVM).toHaveBeenCalledOnce();
    }
  );

  it.each([
    'Node Agent request failed: 409 {"error":"deployment compose project still has containers"}',
    'Node Agent request failed: 404 {"error":"deployment environment is not active on this node"}',
  ])('refuses to detach on a still-running or legacy unknown answer: %s', async (message) => {
    await seedNode();
    await seedEnvironment('error');
    seedAttachedVolume();
    vi.mocked(teardownDeploymentEnvironmentOnNode).mockRejectedValueOnce(new Error(message));
    expect((await stop()).status).toBe(409);
    expect(environment()).toMatchObject({ status: 'error', node_id: 'node' });
    expect(
      sqlite.prepare('SELECT status,attached_server_id FROM deployment_volumes').get()
    ).toEqual({ status: 'attached', attached_server_id: '123' });
    expect(provider.detachVolume).not.toHaveBeenCalled();
    expect(provider.deleteVM).not.toHaveBeenCalled();
  });

  it('DELETE releases only volumes on the proven deleted server through the real deletion adapter', async () => {
    await seedNode();
    await seedEnvironment('error');
    await drizzle(env.DATABASE)
      .insert(schema.deploymentEnvironments)
      .values({ id: 'other-environment', projectId: 'project', name: 'other', status: 'active' });
    seedAttachedVolume();
    seedAttachedVolume('other-server-volume', '999');
    seedAttachedVolume('other-environment-volume', '123', 'other-environment');
    // Production's owner-removal audit conflict target is declared in migration 0172.
    sqlite.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS deletion_audit_identity ON node_health_events (node_id,episode_started_at,event,reason)'
    );
    env.NODE_LIFECYCLE = {
      idFromName: (id: string) => id,
      get: () => ({ finalizeDeletion: vi.fn(async () => undefined) }),
    } as unknown as Env['NODE_LIFECYCLE'];
    const deleteApp = new Hono<{ Bindings: Env }>();
    deleteApp.onError((e, c) =>
      c.json({ message: e.message }, e instanceof AppError ? e.statusCode : 500)
    );
    deleteApp.route('/api/nodes', nodesRoutes);
    const response = await deleteApp.request('/api/nodes/node', { method: 'DELETE' }, env);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(provider.deleteVM).toHaveBeenCalledOnce();
    expect(provider.deleteVM.mock.calls[0][0]).toBe('123');
    expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
    expect(row()).toMatchObject({ status: 'deleted', provider_instance_id: null });
    expect(
      sqlite
        .prepare(
          'SELECT id,status,attached_server_id,linux_device FROM deployment_volumes ORDER BY id'
        )
        .all()
    ).toEqual([
      {
        id: 'other-environment-volume',
        status: 'attached',
        attached_server_id: '123',
        linux_device: '/dev/data',
      },
      {
        id: 'other-server-volume',
        status: 'attached',
        attached_server_id: '999',
        linux_device: '/dev/data',
      },
      { id: 'volume', status: 'available', attached_server_id: null, linux_device: null },
    ]);
  });

  it('retains placement and visible failure, then retries the real stop to strict termination', async () => {
    await seedNode();
    await seedEnvironment();
    provider.deleteVM.mockRejectedValueOnce(new Error('provider unavailable'));
    expect((await stop()).status).toBe(409);
    expect(environment()).toMatchObject({
      status: 'error',
      node_id: 'node',
      observed_status: 'failed',
    });
    expect(row()).toMatchObject({ status: 'destroying', runtime_termination_confirmed_at: null });
    expect((await stop()).status).toBe(200);
    expect(provider.deleteVM).toHaveBeenCalledTimes(2);
    expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
    expect(row().runtime_termination_confirmed_at).toEqual(expect.any(String));
    expect(row().status).toBe('deleted');
  });

  it('backstop recovers an interrupted claim but protects a healthy legacy deployment', async () => {
    await seedNode({ status: 'destroying' });
    await drizzle(env.DATABASE)
      .insert(schema.nodes)
      .values({
        id: 'healthy',
        userId: 'user',
        name: 'legacy',
        status: 'running',
        runtime: 'vm',
        nodeClass: 'managed',
        nodeRole: 'deployment',
        providerInstanceId: 'healthy-vm',
      } as schema.NewNode);
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 1, failed: 0 });
    expect(sqlite.prepare('SELECT status FROM nodes WHERE id = ?').get('healthy')).toEqual({
      status: 'running',
    });
    expect(provider.deleteVM).toHaveBeenCalledTimes(1);
    expect(provider.deleteVM.mock.calls[0]?.[0]).toBe('123');
  });

  it('resumes a stale stop before the deletion claim through live teardown and volume detach', async () => {
    await seedNode();
    await seedEnvironment('stopping');
    sqlite
      .prepare(
        "UPDATE deployment_environments SET updated_at = '2026-10-22T09:00:00Z', requires_volumes = 1"
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO deployment_volumes (id, environment_id, name, provider_volume_id,
      provider_name, location, attached_server_id, status) VALUES
      ('volume','environment','data','physical-volume','hetzner','fsn1','123','attached')`
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO deployment_releases (id, environment_id, version) VALUES ('release','environment',1)"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO deployment_environment_config_vars (id, environment_id, env_key, stored_value) VALUES ('config','environment','MODE','production')"
      )
      .run();
    const releases = sqlite.prepare('SELECT * FROM deployment_releases').all();
    const config = sqlite.prepare('SELECT * FROM deployment_environment_config_vars').all();
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 0 });
    expect(teardownDeploymentEnvironmentOnNode).toHaveBeenCalled();
    expect(provider.detachVolume).toHaveBeenCalledWith({
      volumeId: 'physical-volume',
      serverId: '123',
      location: 'fsn1',
    });
    expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
    expect(
      sqlite
        .prepare('SELECT provider_volume_id, attached_server_id, status FROM deployment_volumes')
        .get()
    ).toEqual({
      provider_volume_id: 'physical-volume',
      attached_server_id: null,
      status: 'available',
    });
    expect(sqlite.prepare('SELECT * FROM deployment_releases').all()).toEqual(releases);
    expect(sqlite.prepare('SELECT * FROM deployment_environment_config_vars').all()).toEqual(
      config
    );
  });

  it.each(['environment', 'node'])(
    'keeps DNS cleanup retryable after provider termination: %s',
    async (entryPoint) => {
      await seedNode({ backendDnsRecordId: 'dns-record' });
      await seedEnvironment();
      vi.mocked(deleteDNSRecord).mockRejectedValueOnce(new Error('DNS unavailable'));
      if (entryPoint === 'environment') expect((await stop()).status).toBe(409);
      else
        await expect(stopNodeResources('node', 'user', env)).rejects.toThrow(
          'DNS cleanup remains pending'
        );
      expect(environment()).toMatchObject({ status: 'error', node_id: 'node' });
      expect(row()).toMatchObject({ status: 'destroying', backend_dns_record_id: 'dns-record' });
      expect(row().runtime_termination_confirmed_at).toEqual(expect.any(String));
      expect((await stop()).status).toBe(200);
      expect(deleteDNSRecord).toHaveBeenCalledTimes(2);
      expect(provider.deleteVM).toHaveBeenCalledTimes(1);
    }
  );

  it('rolls back terminalization atomically and retries using existing external deletion proof', async () => {
    await seedNode();
    await seedEnvironment();
    sqlite.exec(`CREATE TRIGGER fail_environment_retirement BEFORE UPDATE ON deployment_environments
      WHEN NEW.status = 'stopped' BEGIN SELECT RAISE(ABORT, 'simulated commit failure'); END;`);
    expect((await stop()).status).toBe(409);
    expect(row()).toMatchObject({ status: 'destroying', provider_instance_id: '123' });
    expect(row().runtime_termination_confirmed_at).toEqual(expect.any(String));
    expect(environment()).toMatchObject({ status: 'error', node_id: 'node' });
    expect(recordDeploymentEnvironmentLifecycleEventBestEffort).not.toHaveBeenCalled();
    sqlite.exec('DROP TRIGGER fail_environment_retirement');
    expect((await stop()).status).toBe(200);
    expect(provider.deleteVM).toHaveBeenCalledTimes(1);
    expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
    expect(recordDeploymentEnvironmentLifecycleEventBestEffort).toHaveBeenCalledTimes(1);
  });

  it('publishes the synchronous stopped transition once across node retirement and the route', async () => {
    await seedNode();
    await seedEnvironment();
    expect((await stop()).status).toBe(200);
    expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
    expect(recordDeploymentEnvironmentLifecycleEventBestEffort).toHaveBeenCalledExactlyOnceWith(
      env,
      expect.objectContaining({
        projectId: 'project',
        environmentId: 'environment',
        nodeId: 'node',
        userId: 'user',
        lifecycle: 'stopped',
        status: 'stopped',
      })
    );
    expect((await stop()).status).toBe(200);
    expect(recordDeploymentEnvironmentLifecycleEventBestEffort).toHaveBeenCalledTimes(1);
  });

  it('recovers old partial terminalization from exact persisted proof without provider I/O', async () => {
    await seedNode({
      status: 'deleted',
      providerInstanceId: null,
      runtimeTerminationConfirmedAt: '2026-10-22T10:00:00Z',
    });
    await seedEnvironment('stopping');
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 1, failed: 0 });
    expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
    expect(provider.deleteVM).not.toHaveBeenCalled();
  });

  it('recovers a direct node stop failure with a linked environment', async () => {
    await seedNode();
    await seedEnvironment();
    provider.deleteVM.mockRejectedValueOnce(new Error('transient provider failure'));
    await expect(stopNodeResources('node', 'user', env)).rejects.toThrow('remains unconfirmed');
    expect(environment()).toMatchObject({ status: 'error', node_id: 'node' });
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 1, failed: 0 });
    expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
  });

  it('preserves the same provider volume through a real SQL stop/start round trip', async () => {
    await seedNode();
    await seedEnvironment();
    sqlite.prepare('UPDATE deployment_environments SET requires_volumes = 1').run();
    sqlite
      .prepare(
        `INSERT INTO deployment_volumes (id,environment_id,name,provider_volume_id,
      provider_name,location,attached_server_id,status) VALUES
      ('volume','environment','data','physical-volume','hetzner','fsn1','123','attached')`
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO deployment_releases (id,environment_id,version) VALUES ('release','environment',1)"
      )
      .run();
    expect((await stop()).status).toBe(200);
    vi.mocked(provisionDeploymentNode).mockImplementation(async () => {
      await seedNode({ id: 'replacement', providerInstanceId: '456' });
      sqlite.prepare("UPDATE deployment_environments SET node_id = 'replacement'").run();
      return {
        nodeId: 'replacement',
        provisioningStarted: false,
        provisioningPromise: Promise.resolve(),
      };
    });
    const response = await start();
    expect(response.status, await response.clone().text()).toBe(200);
    expect(provider.attachVolume).toHaveBeenCalledWith({
      volumeId: 'physical-volume',
      serverId: '456',
      location: 'fsn1',
    });
    expect(
      sqlite.prepare('SELECT provider_volume_id, attached_server_id FROM deployment_volumes').get()
    ).toEqual({ provider_volume_id: 'physical-volume', attached_server_id: '456' });
  });

  it('rejects malformed stored reservations before provisioning a stopped environment', async () => {
    await seedEnvironment('stopped');
    sqlite
      .prepare(
        "UPDATE deployment_environments SET node_id = NULL, resolved_reservation_json = 'malformed'"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO deployment_releases (id,environment_id,version) VALUES ('release','environment',1)"
      )
      .run();
    expect((await start()).status).toBe(409);
    expect(provisionDeploymentNode).not.toHaveBeenCalled();
  });

  it('marks failed provisioning visibly rather than leaving a start stuck', async () => {
    await seedEnvironment('stopped');
    sqlite.prepare('UPDATE deployment_environments SET node_id = NULL').run();
    sqlite
      .prepare(
        "INSERT INTO deployment_releases (id,environment_id,version) VALUES ('release','environment',1)"
      )
      .run();
    vi.mocked(provisionDeploymentNode).mockResolvedValueOnce(null);
    expect((await start()).status).toBe(409);
    expect(environment()).toMatchObject({ status: 'error', node_id: null });
  });

  it('keeps workspace bytes and snapshots protected during deployment cleanup', async () => {
    await seedNode({ status: 'destroying' });
    sqlite
      .prepare(
        "INSERT INTO workspaces (id,node_id,user_id,status) VALUES ('workspace','node','user','sleeping')"
      )
      .run();
    expect((await cleanupDeploymentNode(env, 'node', 'user', options)).nodeDeleted).toBe(false);
    expect(provider.deleteVM).not.toHaveBeenCalled();
    expect(row().runtime_termination_confirmed_at).toBeNull();
    expect(sqlite.prepare('SELECT status FROM workspaces').get()).toEqual({ status: 'sleeping' });
  });

  it('backs off provider failures so another sweep does not repeat I/O immediately', async () => {
    await seedNode({ status: 'destroying' });
    provider.deleteVM.mockRejectedValue(new Error('timeout'));
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 1 });
    expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 0, failed: 0 });
    expect(provider.deleteVM).toHaveBeenCalledTimes(1);
  });

  it('retains unresolved providerless deployments after empty inventory with exact labels', async () => {
    await seedNode({ status: 'destroying', providerInstanceId: null });
    expect(await cleanupDeploymentNode(env, 'node', 'user', options)).toEqual({
      nodeDeleted: false,
      warnings: [expect.stringContaining('allocation remains unresolved despite empty inventory')],
    });
    expect(provider.listVMs.mock.calls[0]?.[0]).toMatchObject({
      role: 'deployment',
      incarnation: 'incarnation',
      node: 'node',
    });
    expect(provider.deleteVM).not.toHaveBeenCalled();
    expect(row().runtime_termination_confirmed_at).toBeNull();
    expect(row().status).toBe('destroying');
  });

  it('never treats an empty inventory during a fresh in-flight allocation as termination proof', async () => {
    await seedNode({ providerInstanceId: null, createdAt: new Date().toISOString() });
    await seedEnvironment();
    expect((await stop()).status).toBe(409);
    expect(environment()).toMatchObject({ status: 'error', node_id: 'node' });
    expect(row().runtime_termination_confirmed_at).toBeNull();
    expect(provider.listVMs).not.toHaveBeenCalled();
    expect(provider.deleteVM).not.toHaveBeenCalled();
  });

  it('applies the fresh-allocation fence to direct node stops too', async () => {
    await seedNode({ providerInstanceId: null, createdAt: new Date().toISOString() });
    await seedEnvironment();
    await expect(stopNodeResources('node', 'user', env)).rejects.toThrow('remains unconfirmed');
    expect(provider.listVMs).not.toHaveBeenCalled();
    expect(row().runtime_termination_confirmed_at).toBeNull();
    expect(environment()).toMatchObject({ status: 'error', node_id: 'node' });
  });

  it.each(['exact', 'foreign', 'duplicate'])(
    'revalidates discovered providerless deployment ownership: %s',
    async (kind) => {
      await seedNode({ status: 'destroying', providerInstanceId: null });
      const vm = {
        id: 'discovered',
        location: 'fsn1',
        serverType: 'cx23',
        createdAt: '2026-10-22T08:53:44.000Z',
        labels: {
          node: 'node',
          role: 'deployment',
          managed: 'simple-agent-manager',
          env: 'production',
          installation: '0123456789abcdef0123456789abcdef',
          incarnation: kind === 'foreign' ? 'foreign' : 'incarnation',
        },
      };
      provider.listVMs.mockResolvedValue(kind === 'duplicate' ? [vm, vm] : [vm]);
      provider.getVM.mockResolvedValue(vm);
      const cleanup = await cleanupDeploymentNode(env, 'node', 'user', options);
      expect(cleanup.nodeDeleted).toBe(kind === 'exact');
      if (kind === 'exact') {
        expect(provider.getVM).toHaveBeenCalledWith(
          'discovered',
          expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
        expect(provider.deleteVM).toHaveBeenCalledWith(
          'discovered',
          expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
      } else {
        expect(provider.deleteVM).not.toHaveBeenCalled();
        expect(row().runtime_termination_confirmed_at).toBeNull();
      }
    }
  );

  it('confirms externally deleted VMs through the real provider adapter 404 path', async () => {
    await seedNode({ status: 'destroying' });
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: { code: 'not_found', message: 'Server not found' } }),
          { status: 404 }
        )
    );
    vi.stubGlobal('fetch', fetch);
    const adapter = new HetznerProvider('fixture-token');
    provider.deleteVM.mockImplementationOnce((id, context) => adapter.deleteVM(id, context));
    expect(await cleanupDeploymentNode(env, 'node', 'user', options)).toEqual({
      nodeDeleted: true,
      warnings: [],
    });
    expect(fetch).toHaveBeenCalledWith(
      'https://api.hetzner.cloud/v1/servers/123',
      expect.objectContaining({ method: 'DELETE' })
    );
    expect(row().runtime_termination_confirmed_at).toEqual(expect.any(String));
    expect(row().status).toBe('deleted');
  });

  it('refuses missing legacy binding even if a guessed provider account would report absence', async () => {
    await seedNode({
      status: 'destroying',
      placementCredentialSource: null,
      placementCredentialReference: null,
      placementCredentialVersion: null,
      placementCredentialFingerprint: null,
    });
    expect((await cleanupDeploymentNode(env, 'node', 'user', options)).warnings).not.toHaveLength(
      0
    );
    expect(row().runtime_termination_confirmed_at).toBeNull();
    expect(provider.deleteVM).not.toHaveBeenCalled();
    expect(provider.listVMs).not.toHaveBeenCalled();
  });

  // Production node 01KXAR1T3XCQKKPBEJEERQ2PSZ (idea 01M6K6R2255R7414WSER4N3STJ): provisioned in
  // July with no placement credential binding, it sat `destroying` for 10 days. Strict deletion
  // refused it every hour, legacy binding recovery (#2472) refused it with a bare `false`, and the
  // claim cleared `cleanup_blocked_*` on every attempt, so nothing recorded why.
  describe('a legacy unbound deployment node that is already being torn down', () => {
    const LEGACY = {
      status: 'destroying',
      placementCredentialSource: null,
      placementCredentialReference: null,
      placementCredentialVersion: null,
      placementCredentialFingerprint: null,
      ipAddress: '203.0.113.8',
      agentReadyAt: '2026-10-22T08:58:00.000Z',
      credentialAttributionUserId: 'user',
      credentialAttributionSource: 'user',
    } as const;

    function decisions() {
      return sqlite
        .prepare(
          'SELECT source, decision, reason FROM node_lifecycle_decisions WHERE node_id = ? ORDER BY created_at'
        )
        .all('node') as Array<{ source: string; decision: string; reason: string | null }>;
    }

    it('recovers its binding from positive provider evidence, then deletes it', async () => {
      await seedNode(LEGACY);
      sqlite
        .prepare(
          `INSERT INTO credentials (id, user_id, provider, credential_type, is_active, encrypted_token, iv, created_at, updated_at)
           VALUES ('cloud-key', 'user', 'hetzner', 'cloud-provider', 1, 'ciphertext', 'fixture-iv', ?, ?)`
        )
        .run('2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
      // The exact credential the recovery binds resolves; any other generation is refused.
      const original = vi.mocked(createProviderForUser).getMockImplementation()!;
      onTestFinished(() => {
        vi.mocked(createProviderForUser).mockImplementation(original);
      });
      vi.mocked(createProviderForUser).mockImplementation(
        async (_db, _user, _key, _env, _provider, _project, binding) => {
          if (binding?.credentialReference !== 'credentials:cloud-key')
            throw new Error('Credential rotated');
          return { provider, providerName: 'hetzner' } as never;
        }
      );
      provider.getVM.mockResolvedValue({
        id: '123',
        ip: '203.0.113.8',
        location: 'fsn1',
        createdAt: '2026-10-22T08:55:00.000Z',
        labels: { node: 'node', managed: 'simple-agent-manager', role: 'deployment' },
      });

      expect(await runDeploymentNodeCleanup(env)).toEqual({ deleted: 1, failed: 0 });

      expect(provider.deleteVM).toHaveBeenCalledTimes(1);
      expect(provider.deleteVM.mock.calls[0]?.[0]).toBe('123');
      expect(row()).toMatchObject({
        status: 'deleted',
        placement_credential_reference: 'credentials:cloud-key',
        cleanup_blocked_since: null,
        cleanup_blocked_reason: null,
      });
      expect(decisions()).toEqual([
        {
          source: 'deployment_teardown',
          decision: 'destroyed',
          reason: 'strict_termination_proof',
        },
      ]);
    });

    it('records why it cannot be deleted and keeps the blocked clock across retries', async () => {
      // No provider evidence is possible (never reached agent-ready), so no binding is recovered.
      await seedNode({ ...LEGACY, agentReadyAt: null });
      // The legacy VM still runs, labelled before installation and incarnation labels existed.
      provider.getVM.mockResolvedValue({
        id: '123',
        ip: '203.0.113.8',
        location: 'fsn1',
        createdAt: '2026-10-22T08:55:00.000Z',
        labels: { node: 'node', managed: 'simple-agent-manager', role: 'deployment' },
      });
      vi.useFakeTimers({ now: Date.parse('2026-11-01T00:00:00.000Z'), toFake: ['Date'] });
      try {
        await cleanupDeploymentNode(env, 'node', 'user', options);
        const first = row();
        vi.setSystemTime(Date.parse('2026-11-01T01:05:00.000Z'));
        await cleanupDeploymentNode(env, 'node', 'user', options);

        expect(first.cleanup_blocked_since).toBe('2026-11-01T00:00:00.000Z');
        expect(row()).toMatchObject({
          status: 'destroying',
          cleanup_blocked_since: '2026-11-01T00:00:00.000Z',
          // With no exact binding, teardown falls back to the owner's current credential and
          // reads the VM. A legacy VM without SAM's installation and incarnation labels cannot
          // prove it is this node's, so it is preserved and the named reason is recorded.
          cleanup_blocked_reason: expect.stringContaining('teardown_instance_ownership_mismatch'),
        });
        expect(provider.deleteVM).not.toHaveBeenCalled();
        // Each attempt records the teardown failure and the ownership evidence that was missing.
        expect(
          decisions().map(({ source, decision, reason }) => ({ source, decision, reason }))
        ).toEqual([
          {
            source: 'cleanup_sweep',
            decision: 'legacy_binding_refused',
            reason: 'missing_agent_ready',
          },
          {
            source: 'deployment_teardown',
            decision: 'destroy_failed',
            reason: expect.stringContaining('teardown_instance_ownership_mismatch'),
          },
          {
            source: 'cleanup_sweep',
            decision: 'legacy_binding_refused',
            reason: 'missing_agent_ready',
          },
          {
            source: 'deployment_teardown',
            decision: 'destroy_failed',
            reason: expect.stringContaining('teardown_instance_ownership_mismatch'),
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('clears the recorded refusal once a later attempt deletes the node (control)', async () => {
      await seedNode({ status: 'destroying' });
      provider.deleteVM.mockRejectedValueOnce(new Error('provider unavailable'));
      await cleanupDeploymentNode(env, 'node', 'user', options);
      expect(row().cleanup_blocked_reason).toContain('provider unavailable');

      expect((await cleanupDeploymentNode(env, 'node', 'user', options)).nodeDeleted).toBe(true);
      expect(row()).toMatchObject({
        status: 'deleted',
        cleanup_blocked_since: null,
        cleanup_blocked_reason: null,
      });
    });
  });

  it('does not delete a shared node with another active environment', async () => {
    await seedNode();
    await seedEnvironment();
    await drizzle(env.DATABASE)
      .insert(schema.deploymentEnvironments)
      .values({
        id: 'other',
        projectId: 'project',
        name: 'other',
        nodeId: 'node',
        status: 'active',
      } as schema.NewDeploymentEnvironmentRow);
    expect((await stop()).status).toBe(200);
    expect(environment()).toMatchObject({ status: 'stopped', node_id: null });
    expect(row().status).toBe('running');
    expect(provider.deleteVM).not.toHaveBeenCalled();
    expect(teardownDeploymentEnvironmentOnNode).toHaveBeenCalledOnce();
    expect(recordDeploymentEnvironmentLifecycleEventBestEffort).toHaveBeenCalledExactlyOnceWith(
      env,
      expect.objectContaining({
        environmentId: 'environment',
        nodeId: 'node',
        lifecycle: 'stopped',
        source: 'deployment_environment.stop',
      })
    );
  });

  it('does not mutate another owner or user-owned hardware', async () => {
    await seedNode({ nodeClass: 'user-owned' });
    expect(await cleanupDeploymentNode(env, 'node', 'user', options)).toEqual({
      nodeDeleted: false,
      warnings: [],
    });
    expect(await cleanupDeploymentNode(env, 'node', 'foreign', options)).toEqual({
      nodeDeleted: false,
      warnings: [],
    });
    expect(row().status).toBe('running');
    expect(provider.deleteVM).not.toHaveBeenCalled();
  });

  it('refuses incomplete providerless placement and inventory failure without inventing proof', async () => {
    await seedNode({ status: 'destroying', providerInstanceId: null, capacityPoolId: null });
    expect((await cleanupDeploymentNode(env, 'node', 'user', options)).nodeDeleted).toBe(false);
    expect(provider.listVMs).not.toHaveBeenCalled();
    sqlite.prepare("UPDATE nodes SET capacity_pool_id = 'pool'").run();
    provider.listVMs.mockRejectedValue(new Error('partial inventory'));
    expect((await cleanupDeploymentNode(env, 'node', 'user', options)).nodeDeleted).toBe(false);
    expect(row().runtime_termination_confirmed_at).toBeNull();
  });
});
