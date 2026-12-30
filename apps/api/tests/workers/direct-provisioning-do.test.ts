// FILE SIZE EXCEPTION: Real HTTP/DO/SQL provisioning fixtures and lifecycle regression matrix.
/** Registered HTTP -> real NodeLifecycle RPC/alarm/storage -> provider HTTP -> migrated D1. */
import { makeSignature } from 'better-auth/crypto';
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { NodeLifecycle } from '../../src/durable-objects/node-lifecycle';
import {
  DEFAULT_NODE_PROVISIONING_MAX_ATTEMPTS,
  DIRECT_PROVISIONING_KEY,
  type DirectProvisioningIntent,
  NodeLifecycleProvisioning,
} from '../../src/durable-objects/node-lifecycle-provisioning';
import {
  attemptDeadlineMs,
  resolveNodeProvisioningAttemptDeadlineMs,
} from '../../src/durable-objects/node-lifecycle-provisioning-attempt';
import {
  UNASSIGNED_DELETION_KEY,
  type UnassignedDeletionRequest,
} from '../../src/durable-objects/node-lifecycle-unassigned-deletion';
import type { NotificationService } from '../../src/durable-objects/notification';
import type { Env } from '../../src/env';
import { nodesRoutes } from '../../src/routes/nodes';
import { crudRoutes } from '../../src/routes/workspaces/crud';
import { registerWorkspaceCreateRoute } from '../../src/routes/workspaces/workspace-create';
import { throttleKey } from '../../src/scheduled/failed-sweep-notifications';
import { updateAdminSettings } from '../../src/services/admin-settings';
import { findAdminSetting } from '../../src/services/admin-settings-registry';
import { clearCapacityCatalogCache } from '../../src/services/default-capacity-source-credentials';
import { encrypt } from '../../src/services/encryption';
import { signNodeCallbackToken } from '../../src/services/jwt';
import { getSession } from '../../src/services/project-data';
import {
  attemptWorkspaceDeletion,
  loadWorkspaceDeletionIdentity,
} from '../../src/services/workspace-deletion';
import { ensurePoolsWithStarterMachines } from '../helpers/capacity-pool-picks';
import { FakeCloudflare } from '../helpers/fake-cloudflare-tunnels';
import {
  seedAgentSession,
  seedInstallation,
  seedNode,
  seedProject,
  seedUser,
} from './helpers/seed-d1';

const fixtureCleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  // Pending retry alarms otherwise survive into the next test's global provider fake.
  try {
    const results = await Promise.allSettled(fixtureCleanups.splice(0).map((cleanup) => cleanup()));
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        'Fixture cleanup failed'
      );
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearCapacityCatalogCache();
  }
});

async function setup(
  interrupt: boolean,
  interruptDispatch = false,
  directNode = false,
  /** Tunnel transport: route every Cloudflare API call to this stateful fake. */
  tunnelCf?: FakeCloudflare,
  options: {
    /** Admin setting applied before the POST, so even an automatically delivered first alarm sees it. */
    attemptDeadlineMs?: number;
    requestTimeoutMs?: number;
    tunnelBudgetMs?: number;
    maxProvisioningAttempts?: number;
    /** Turn the `vmWorkspaces.rootlessDocker` switch on for this fixture's new machine. */
    rootlessDocker?: boolean;
  } = {}
) {
  const { attemptDeadlineMs } = options;
  const userId = 'durable-user-' + crypto.randomUUID();
  const projectId = 'durable-project-' + crypto.randomUUID();
  const installationId = 'durable-install-' + crypto.randomUUID();
  await seedUser(userId);
  await seedInstallation(installationId, userId);
  await seedProject(projectId, userId, installationId);
  await env.DATABASE.prepare(
    `UPDATE projects SET repo_provider='artifacts',default_provider='hetzner',default_location='fsn1',default_vm_size='small' WHERE id=?`
  )
    .bind(projectId)
    .run();
  await env.DATABASE.prepare("UPDATE users SET status='active' WHERE id=?").bind(userId).run();
  const token = crypto.randomUUID();
  await env.DATABASE.prepare(
    `INSERT INTO sessions(id,expires_at,token,created_at,updated_at,user_id) VALUES(?,?,?,?,?,?)`
  )
    .bind('session-' + userId, Date.now() + 3600000, token, Date.now(), Date.now(), userId)
    .run();
  const cookie = `__Secure-better-auth.session_token=${token}.${await makeSignature(
    token,
    (env as unknown as Env).BETTER_AUTH_SECRET || (env as unknown as Env).ENCRYPTION_KEY
  )}`;
  const secret = await encrypt('provider-test-token', (env as unknown as Env).ENCRYPTION_KEY);
  await env.DATABASE.prepare(
    `INSERT INTO credentials(id,user_id,provider,credential_type,credential_kind,is_active,encrypted_token,iv,created_at,updated_at)
    VALUES(?,?,'hetzner','cloud-provider','api-key',1,?,?,?,?)`
  )
    .bind(
      'credential-' + userId,
      userId,
      secret.ciphertext,
      secret.iv,
      new Date().toISOString(),
      new Date().toISOString()
    )
    .run();
  const overrides = {
    ENVIRONMENT: 'test',
    SAM_INSTALLATION_ID: '0123456789abcdef0123456789abcdef',
    CF_ZONE_ID: 'durable-zone',
    CF_API_TOKEN: 'durable-dns-test',
    NODE_PROVISIONING_REQUEST_TIMEOUT_MS: String(options.requestTimeoutMs ?? 3000),
    NODE_PROVISIONING_RETRY_INTERVAL_MS: '30000',
    NODE_PROVISIONING_MAX_ATTEMPTS: String(
      options.maxProvisioningAttempts ?? DEFAULT_NODE_PROVISIONING_MAX_ATTEMPTS
    ),
    COMPUTE_QUOTA_ENFORCEMENT_ENABLED: 'false',
    ...(tunnelCf
      ? {
          VM_AGENT_TRANSPORT: 'cloudflare-tunnel',
          CF_ACCOUNT_ID: tunnelCf.accountId,
          CF_ZONE_ID: tunnelCf.zoneId,
        }
      : // Unset now means Cloudflare Tunnel; without the tunnel fake, run the public-IP path.
        { VM_AGENT_TRANSPORT: 'vm-public-dns' }),
  };
  const attempts: Promise<unknown>[] = [];
  const scheduledAlarms: number[] = [];
  let stub!: DurableObjectStub<NodeLifecycle>;
  const testEnv = {
    ...env,
    ...overrides,
    NODE_LIFECYCLE: {
      idFromName: (name: string) => env.NODE_LIFECYCLE.idFromName(name),
      get: (id: DurableObjectId) => {
        stub = env.NODE_LIFECYCLE.get(id) as DurableObjectStub<NodeLifecycle>;
        const target = stub;
        return {
          confirmUnassignedWorkspaceDeletion: (
            identity: Parameters<NodeLifecycle['confirmUnassignedWorkspaceDeletion']>[0]
          ) => target.confirmUnassignedWorkspaceDeletion(identity),
          unassignedWorkspaceDeletionDiagnostic: () =>
            target.unassignedWorkspaceDeletionDiagnostic(),
          startProvisioning: async (input: Parameters<NodeLifecycle['startProvisioning']>[0]) => {
            await runInDurableObject(stub, async (instance, state) => {
              // Observe the actual DO owner before start can schedule its first alarm.
              const waitUntil = state.waitUntil.bind(state);
              vi.spyOn(state, 'waitUntil').mockImplementation((promise) => {
                attempts.push(promise);
                waitUntil(promise);
              });
              Object.assign((instance as unknown as { env: Env }).env, overrides);
              // Own delivery, not scheduling logic: persist each real alarm then
              // cancel automatic delivery under the input gate. tick() explicitly
              // invokes the real handler, including real deadline timers/network work.
              const setAlarm = state.storage.setAlarm.bind(state.storage);
              vi.spyOn(state.storage, 'setAlarm').mockImplementation(async (time) => {
                await state.blockConcurrencyWhile(async () => {
                  scheduledAlarms.push(time instanceof Date ? time.getTime() : time);
                  await setAlarm(time);
                  await state.storage.deleteAlarm();
                });
              });
            });
            await stub.startProvisioning(input);
          },
        };
      },
    },
  } as unknown as Env;
  const serverType = {
    id: 1,
    name: 'cx23',
    description: 'CX23',
    cores: 2,
    memory: 4,
    disk: 40,
    architecture: 'x86',
    cpu_type: 'shared',
    deprecated: false,
    prices: [
      {
        location: 'fsn1',
        price_hourly: { net: '0.0048', gross: '0.0048' },
        price_monthly: { net: '3.99', gross: '3.99' },
      },
    ],
  };
  const creates: Record<string, unknown>[] = [];
  const inventory: Record<string, unknown>[] = [];
  const dispatches: Record<string, unknown>[] = [];
  const logicalWorkspaces = new Set<string>();
  let release!: () => void;
  const providerResponse = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (tunnelCf && url.startsWith('https://api.cloudflare.com/'))
        return tunnelCf.fetch(input, init);
      if (url.includes('/server_types'))
        return Response.json({
          server_types: [serverType],
          meta: { pagination: { next_page: null } },
        });
      if (url.endsWith('/servers') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        creates.push(body);
        const server = {
          id: 9876,
          name: body.name,
          status: 'running',
          created: new Date().toISOString(),
          public_net: { ipv4: { ip: '203.0.113.50' } },
          server_type: serverType,
          location: { name: body.location },
          labels: body.labels,
        };
        inventory.push(server);
        if (interrupt) throw new TypeError('lost successful provider response');
        await providerResponse;
        return Response.json({ server });
      }
      if (url.includes('/servers?'))
        return Response.json({ servers: inventory, meta: { pagination: { next_page: null } } });
      if (url.includes('/dns_records?')) return Response.json({ success: true, result: [] });
      if (url.includes('/dns_records'))
        return Response.json({ success: true, result: { id: 'durable-dns' } });
      if (url.endsWith('/health')) return Response.json({ status: 'ok' });
      if (url.endsWith('/workspaces') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        dispatches.push(body);
        logicalWorkspaces.add(body.workspaceId);
        if (interruptDispatch && dispatches.length === 1)
          throw new TypeError('lost successful dispatch response');
        return Response.json({ workspaceId: body.workspaceId, status: 'creating' });
      }
      throw new Error(`Unexpected external boundary: ${init?.method ?? 'GET'} ${url}`);
    })
  );
  clearCapacityCatalogCache();
  // The request places onto the user's pool, built from the mocked catalog above; a new
  // pool picks nothing by itself.
  await ensurePoolsWithStarterMachines(drizzle(env.DATABASE, { schema }) as never, {
    userId,
    projectId,
    includeInstallation: false,
    env: testEnv,
    owner: { userId, projectId },
  });
  if (options.rootlessDocker) {
    await updateAdminSettings(testEnv, {
      actorUserId: userId,
      changes: [{ name: 'vmWorkspaces.rootlessDocker', value: true }],
    });
    fixtureCleanups.push(async () => {
      await updateAdminSettings(testEnv, {
        actorUserId: userId,
        changes: [{ name: 'vmWorkspaces.rootlessDocker', value: false }],
      });
    });
  }
  if (attemptDeadlineMs !== undefined || options.tunnelBudgetMs !== undefined) {
    await updateAdminSettings(testEnv, {
      actorUserId: userId,
      changes: [
        ...(attemptDeadlineMs === undefined
          ? []
          : [{ name: 'operations.nodeProvisioningAttemptDeadlineMs', value: attemptDeadlineMs }]),
        ...(options.tunnelBudgetMs === undefined
          ? []
          : [{ name: 'vmTunnels.provisioningBudgetMs', value: options.tunnelBudgetMs }]),
      ],
    });
  }
  const app = new Hono<{ Bindings: Env }>();
  app.onError((error, c) => c.json({ error: error.message }, 500));
  registerWorkspaceCreateRoute(app);
  app.route('/nodes', nodesRoutes);
  const requestBackground: Promise<unknown>[] = [];
  fixtureCleanups.push(async () => {
    release();
    if (!stub) return;
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAlarm();
      await Promise.all(attempts);
      await state.storage.deleteAlarm();
    });
  });
  const response = await app.request(
    directNode ? 'https://api.test.example.com/nodes' : 'https://api.test.example.com/',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Durable create',
        // Keep the durable-lifetime scenario on a fitting 2 GiB reservation:
        // the sole 4 GiB offering cannot fit the default medium plus host reserve.
        ...(directNode ? { vmSize: 'small' } : { projectId }),
        vmLocation: 'fsn1',
      }),
    },
    testEnv,
    {
      waitUntil: (promise: Promise<unknown>) => requestBackground.push(promise),
      passThroughOnException() {},
    } as unknown as ExecutionContext
  );
  const body = (await response.json()) as { id: string; error?: string };
  expect(response.status, body.error).toBe(201);
  await Promise.all(requestBackground);
  const initialIntent = await runInDurableObject(stub, (_instance, state) =>
    state.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY)
  );
  expect(scheduledAlarms).toEqual([initialIntent!.nextAttemptAt]);
  async function tick(onlyInitialAttempt = false) {
    await runInDurableObject(stub, async (instance, state) => {
      await state.blockConcurrencyWhile(async () => {
        const controller = (
          instance as unknown as { provisioningController?: { inFlight: boolean } }
        ).provisioningController;
        const intent = await state.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
        if (controller?.inFlight || (onlyInitialAttempt && intent?.attempts !== 0)) return;
        if (intent?.status === 'pending')
          await state.storage.put(DIRECT_PROVISIONING_KEY, { ...intent, nextAttemptAt: 0 });
        await instance.alarm();
        await state.storage.deleteAlarm();
      });
    });
  }
  async function drainAttempts() {
    // alarm() returns after dispatch, before lastError/nextAttemptAt are durable.
    // Join waitUntil's real owner promise, including the final persistence and cleanup.
    await tick(true);
    expect(attempts.length).toBeGreaterThan(0);
    const inFlight = await runInDurableObject(stub, async (instance) => {
      let joined = 0;
      while (joined < attempts.length) {
        const batch = attempts.slice(joined);
        joined = attempts.length;
        await Promise.all(batch);
      }
      const controller = (instance as unknown as { provisioningController?: { inFlight: boolean } })
        .provisioningController;
      return controller?.inFlight;
    });
    expect(inFlight).toBe(false);
  }
  async function intent() {
    return runInDurableObject(stub, (_instance, state) =>
      state.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY)
    );
  }
  return {
    userId,
    workspaceId: body.id,
    stub,
    creates,
    dispatches,
    logicalWorkspaces,
    release,
    drainAttempts,
    tick,
    intent,
    inventory,
    scheduledAlarms,
    testEnv,
    cookie,
  };
}

async function orphanedDirectCreation() {
  const f = await setup(true);
  await f.tick(true);
  await f.drainAttempts();
  expect((await f.intent())?.lastError).toMatch(/unresolved/);
  const intent = (await f.intent())!;
  await runInDurableObject(f.stub, async (instance, state) => {
    await state.storage.put(DIRECT_PROVISIONING_KEY, {
      ...intent,
      createdAt: Date.now() - 60_000,
      status: 'unresolved',
      nextAttemptAt: null,
    });
    await state.storage.deleteAlarm();
    (instance as unknown as { provisioningController: unknown }).provisioningController = undefined;
  });
  await env.DATABASE.prepare('DELETE FROM nodes WHERE id=?').bind(intent.input.nodeId).run();
  await env.DATABASE.prepare("UPDATE workspaces SET status='stopping' WHERE id=?")
    .bind(f.workspaceId)
    .run();
  await env.DATABASE.prepare(
    `INSERT INTO node_health_events(id,node_id,episode_started_at,event,reason,created_at)
    VALUES(?,?,?,'deleted_by_owner','owner_requested_node_deletion',?)`
  )
    .bind(
      crypto.randomUUID(),
      intent.input.nodeId,
      new Date().toISOString(),
      new Date().toISOString()
    )
    .run();
  const survivingServer = f.inventory[0];
  f.inventory.splice(0);
  const identity = (await loadWorkspaceDeletionIdentity(env.DATABASE, f.workspaceId))!;
  return { ...f, identity, intentSnapshot: intent, survivingServer };
}

async function deleteThroughRoutes(f: Awaited<ReturnType<typeof setup>>, path: string) {
  const app = new Hono<{ Bindings: Env }>();
  app.route('/api/workspaces', crudRoutes);
  app.route('/api/nodes', nodesRoutes);
  const background: Promise<unknown>[] = [];
  const response = await app.request(
    `https://api.test.example.com/api/${path}`,
    {
      method: 'DELETE',
      headers: { Cookie: f.cookie },
    },
    { ...f.testEnv, NODE_LIFECYCLE: env.NODE_LIFECYCLE },
    {
      waitUntil: (promise: Promise<unknown>) => background.push(promise),
      passThroughOnException() {},
    } as unknown as ExecutionContext
  );
  await Promise.all(background);
  return response;
}

describe('never-attached workspace deletion from the real HTTP entry point', () => {
  it.each([false, true])(
    'retires a failed-attach placeholder after its host is deleted (automatic: %s)',
    async (automatic) => {
      const f = await setup(false);
      const trigger = 'fail_attach_' + crypto.randomUUID().replaceAll('-', '');
      await env.DATABASE.prepare(
        `CREATE TRIGGER ${trigger} BEFORE UPDATE OF node_id ON workspaces
      WHEN NEW.id='${f.workspaceId}' AND NEW.node_id IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'fixture attach failure'); END`
      ).run();
      fixtureCleanups.push(() =>
        env.DATABASE.exec(`DROP TRIGGER IF EXISTS ${trigger}`).then(() => {})
      );
      f.release();
      await f.tick();
      await f.drainAttempts();
      const intent = (await f.intent())!;
      expect(intent).toMatchObject({
        status: 'pending',
        allocationComplete: true,
        lastError: expect.stringContaining('fixture attach failure'),
      });
      expect(f.dispatches).toHaveLength(0);
      const pending = await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`);
      expect(pending.status, await pending.clone().text()).toBe(202);

      const original = fetch;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
          if (String(url).endsWith('/servers/9876')) {
            if (init?.method === 'DELETE') {
              f.inventory.splice(0);
              return Response.json({ action: { status: 'success' } });
            }
            return f.inventory.length
              ? Response.json({ server: f.inventory[0] })
              : Response.json(
                  { error: { code: 'not_found', message: 'not found' } },
                  { status: 404 }
                );
          }
          return original(url, init);
        })
      );
      const removed = await deleteThroughRoutes(f, `nodes/${intent.input.nodeId}`);
      expect(removed.status, await removed.clone().text()).toBe(200);
      if (automatic) {
        for (let tick = 0; tick < 2; tick++) {
          const request = await runInDurableObject(f.stub, (_instance, state) =>
            state.storage.get(UNASSIGNED_DELETION_KEY)
          );
          if (request) await fireUnassignedDeletion(f);
        }
        expect(
          await env.DATABASE.prepare('SELECT status FROM workspaces WHERE id=?')
            .bind(f.workspaceId)
            .first()
        ).toEqual({ status: 'deleted' });
      } else {
        const retried = await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`);
        expect(retried.status, await retried.clone().text()).toBe(200);
        expect(
          await env.DATABASE.prepare('SELECT status FROM workspaces WHERE id=?')
            .bind(f.workspaceId)
            .first()
        ).toBeNull();
      }
      expect(f.creates).toHaveLength(1);
      expect(f.dispatches).toHaveLength(0);
    }
  );

  it('withholds confirmation while the provider create is actually suspended in flight', async () => {
    const f = await setup(false);
    await f.tick();
    await vi.waitFor(() => expect(f.creates).toHaveLength(1));
    const before = await f.intent();
    expect(before?.status).toBe('pending');
    const response = await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`);
    expect(response.status, await response.clone().text()).toBe(202);
    expect(
      await env.DATABASE.prepare(
        'SELECT status,runtime_deletion_confirmed_at FROM workspaces WHERE id=?'
      )
        .bind(f.workspaceId)
        .first()
    ).toEqual({ status: 'stopping', runtime_deletion_confirmed_at: null });
    expect(await f.stub.unassignedWorkspaceDeletionDiagnostic()).toContain('in_flight=true');
    f.release();
    await f.drainAttempts();
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(0);
  });
});

async function fireUnassignedDeletion(f: Awaited<ReturnType<typeof setup>>) {
  await runInDurableObject(f.stub, async (instance, state) => {
    const request = await state.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY);
    expect(request).toBeDefined();
    await state.storage.put(UNASSIGNED_DELETION_KEY, { ...request!, nextAttemptAt: 0 });
    await instance.alarm();
    await state.storage.deleteAlarm();
  });
  await f.drainAttempts();
}

describe('explicit unassigned workspace deletion after host owner deletion', () => {
  it.each(['owner', 'project_id', 'chat_session_id', 'provisioning_node'])(
    'names the saved provisioning identity refusal: %s',
    async (field) => {
      const f = await orphanedDirectCreation();
      await runInDurableObject(f.stub, async (_instance, state) => {
        const intent = await state.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
        if (field === 'owner') intent!.input.userId = 'different-owner';
        if (field === 'project_id')
          intent!.input.workspace!.placement.projectId = 'different-project';
        if (field === 'chat_session_id') intent!.input.workspace!.chatSessionId = 'different-chat';
        if (field === 'provisioning_node')
          intent!.input.workspace!.placement.nodeId = 'different-node';
        await state.storage.put(DIRECT_PROVISIONING_KEY, intent!);
      });
      expect((await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`)).status).toBe(202);
      expect(
        await env.DATABASE.prepare('SELECT error_message FROM workspaces WHERE id=?')
          .bind(f.workspaceId)
          .first()
      ).toEqual({
        error_message: expect.stringContaining(`provisioning_identity_mismatch:${field}`),
      });
    }
  );

  it.each(['allocated', 'complete', 'pending', 'reporting'] as const)(
    'uses strict host proof despite a %s provisioning marker, then seals replay',
    async (marker) => {
      const f = await orphanedDirectCreation();
      await runInDurableObject(f.stub, async (_instance, state) => {
        const intent =
          (await state.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY))!;
        await state.storage.put(DIRECT_PROVISIONING_KEY, {
          ...intent,
          allocationComplete: marker === 'allocated',
          status: marker === 'allocated' ? 'failed' : marker,
          nextAttemptAt: marker === 'pending' || marker === 'reporting' ? Date.now() : null,
        });
      });
      const response = await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`);
      expect(response.status, await response.clone().text()).toBe(200);
      const sealed = (await f.intent())!;
      expect(sealed.nextAttemptAt).toBeNull();
      expect(['failed', 'complete']).toContain(sealed.status);
      await f.stub.startProvisioning(sealed.input);
      await fireUnassignedDeletion(f);
      expect(
        await runInDurableObject(f.stub, (_instance, state) =>
          state.storage.get(UNASSIGNED_DELETION_KEY)
        )
      ).toBeUndefined();
      await runInDurableObject(f.stub, (instance) => instance.alarm());
      expect(f.creates).toHaveLength(1);
      expect(f.dispatches).toHaveLength(0);
    }
  );

  it.each(['terminal-write', 'mirror-write', 'quarantine-then-mirror'] as const)(
    'retains deletion across %s failure and finishes after controller restart',
    async (failure) => {
      const f = await orphanedDirectCreation();
      await seedAgentSession('agent-' + f.workspaceId, f.workspaceId, f.userId);
      if (failure === 'quarantine-then-mirror') {
        await env.DATABASE.prepare('DELETE FROM node_health_events WHERE node_id=?')
          .bind(f.intentSnapshot.input.nodeId)
          .run();
        expect((await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`)).status).toBe(202);
        await runInDurableObject(f.stub, async (_instance, state) => {
          const request =
            (await state.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY))!;
          await state.storage.put(UNASSIGNED_DELETION_KEY, {
            ...request,
            requestedAt: Date.now() - 25 * 60 * 60_000,
            nextAttemptAt: 0,
          });
        });
        await fireUnassignedDeletion(f);
        await env.DATABASE.prepare(
          `INSERT INTO node_health_events(id,node_id,episode_started_at,event,reason,created_at)
          VALUES(?,?,?,'deleted_by_owner','owner_requested_node_deletion',?)`
        )
          .bind(
            crypto.randomUUID(),
            f.intentSnapshot.input.nodeId,
            new Date().toISOString(),
            new Date().toISOString()
          )
          .run();
      }
      const trigger = 'fail_finalize_' + crypto.randomUUID().replaceAll('-', '');
      const target = failure === 'terminal-write' ? 'workspaces' : 'agent_sessions';
      const predicate =
        failure === 'terminal-write'
          ? `NEW.id='${f.workspaceId}' AND NEW.status='deleted'`
          : `NEW.workspace_id='${f.workspaceId}' AND NEW.status='completed'`;
      await env.DATABASE.prepare(
        `CREATE TRIGGER ${trigger} BEFORE UPDATE OF status ON ${target}
        WHEN ${predicate} BEGIN SELECT RAISE(ABORT, 'fixture finalization failure'); END`
      ).run();
      fixtureCleanups.push(() =>
        env.DATABASE.exec(`DROP TRIGGER IF EXISTS ${trigger}`).then(() => {})
      );
      const failed = await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`);
      expect(failed.status, await failed.clone().text()).toBe(500);
      const retained = await runInDurableObject(f.stub, (_instance, state) =>
        state.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY)
      );
      expect(retained).toMatchObject({
        quarantinedAt: null,
        finalizationStartedAt: expect.any(Number),
        nextAttemptAt: expect.any(Number),
      });
      if (failure !== 'terminal-write') {
        expect(
          await env.DATABASE.prepare(
            'SELECT status,runtime_deletion_proof FROM workspaces WHERE id=?'
          )
            .bind(f.workspaceId)
            .first()
        ).toEqual({ status: 'deleted', runtime_deletion_proof: 'node_runtime_terminated' });
      }
      await env.DATABASE.exec(`DROP TRIGGER ${trigger}`);
      await runInDurableObject(f.stub, (instance) => {
        (instance as unknown as { provisioningController: unknown }).provisioningController =
          undefined;
      });
      await fireUnassignedDeletion(f);
      expect(
        await env.DATABASE.prepare(
          'SELECT status,runtime_deletion_proof FROM workspaces WHERE id=?'
        )
          .bind(f.workspaceId)
          .first()
      ).toEqual({ status: 'deleted', runtime_deletion_proof: 'node_runtime_terminated' });
      expect(
        await env.DATABASE.prepare('SELECT status FROM agent_sessions WHERE id=?')
          .bind('agent-' + f.workspaceId)
          .first()
      ).toEqual({ status: 'completed' });
      expect(
        await getSession(f.testEnv, f.identity.projectId!, f.identity.chatSessionId!)
      ).toMatchObject({ status: 'stopped' });
      expect(
        await runInDurableObject(f.stub, (_instance, state) =>
          state.storage.get(UNASSIGNED_DELETION_KEY)
        )
      ).toBeUndefined();
      await runInDurableObject(f.stub, (instance) => instance.alarm());
      expect(f.creates).toHaveLength(1);
    }
  );

  it.each(['strict', 'attested', 'incarnation', 'owner', 'runtime', 'class', 'role', 'label-only'])(
    'accepts only exact strict retained-node proof: %s',
    async (proof) => {
      const f = await orphanedDirectCreation();
      await seedNode(f.intentSnapshot.input.nodeId, f.userId, { status: 'deleted' });
      const stamp = new Date().toISOString();
      await env.DATABASE.prepare(
        `UPDATE nodes SET runtime_incarnation_id=?,runtime_termination_confirmed_at=?,runtime_termination_attested_at=? WHERE id=?`
      )
        .bind(
          proof === 'incarnation' ? 'another-incarnation' : f.intentSnapshot.incarnationId,
          proof === 'label-only' ? null : stamp,
          proof === 'attested' ? stamp : null,
          f.intentSnapshot.input.nodeId
        )
        .run();
      if (proof === 'owner') {
        await seedUser('other-' + f.userId);
        await env.DATABASE.prepare('UPDATE nodes SET user_id=? WHERE id=?')
          .bind('other-' + f.userId, f.intentSnapshot.input.nodeId)
          .run();
      }
      if (proof === 'runtime')
        await env.DATABASE.prepare("UPDATE nodes SET runtime='cf-container' WHERE id=?")
          .bind(f.intentSnapshot.input.nodeId)
          .run();
      if (proof === 'class')
        await env.DATABASE.prepare("UPDATE nodes SET node_class='user-owned' WHERE id=?")
          .bind(f.intentSnapshot.input.nodeId)
          .run();
      if (proof === 'role')
        await env.DATABASE.prepare("UPDATE nodes SET node_role='deployment' WHERE id=?")
          .bind(f.intentSnapshot.input.nodeId)
          .run();
      const response = await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`);
      expect(response.status, await response.clone().text()).toBe(proof === 'strict' ? 200 : 202);
      expect(f.creates).toHaveLength(1);
      expect(f.dispatches).toHaveLength(0);
    }
  );

  it('arms the durable retry before a suspended inventory probe can lose its isolate', async () => {
    const f = await orphanedDirectCreation();
    const original = fetch;
    let entered = false;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixtureCleanups.push(async () => {
      release();
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).includes('/servers?')) {
          entered = true;
          await barrier;
        }
        return original(url, init);
      })
    );
    const before = f.scheduledAlarms.length;
    let scheduledDuringProbe = 0;
    let persistedDuringProbe: unknown;
    const deletion = deleteThroughRoutes(f, `workspaces/${f.workspaceId}`);
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      scheduledDuringProbe = f.scheduledAlarms.length;
      persistedDuringProbe = await runInDurableObject(f.stub, (_instance, state) =>
        state.storage.get(UNASSIGNED_DELETION_KEY)
      );
    } finally {
      release();
    }
    expect((await deletion).status).toBe(200);
    expect(scheduledDuringProbe).toBeGreaterThan(before);
    expect(persistedDuringProbe).toBeDefined();
  });

  it('does not adopt a newer generation loaded between the retry snapshot and full row', async () => {
    const f = await orphanedDirectCreation();
    // Queue while independent strict proof is absent, then change the generation at the
    // real D1 first() boundary. Both production reads and the competing write use SQLite.
    await env.DATABASE.prepare('DELETE FROM node_health_events WHERE node_id=?')
      .bind(f.intentSnapshot.input.nodeId)
      .run();
    expect((await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`)).status).toBe(202);
    let changed = false;
    await runInDurableObject(f.stub, (instance) => {
      const bindings = (instance as unknown as { env: Env }).env;
      const database = bindings.DATABASE;
      const prepare = database.prepare.bind(database);
      const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement =>
        new Proxy(statement, {
          get(target, property) {
            if (property === 'bind')
              return (...values: unknown[]) => wrap(target.bind(...values), sql);
            if (property === 'first')
              return async (...args: []) => {
                const row = await target.first(...args);
                if (!changed && sql.includes('w.id AS workspaceId')) {
                  changed = true;
                  await prepare(
                    "UPDATE workspaces SET eviction_generation='successor-generation',status='running' WHERE id=?"
                  )
                    .bind(f.workspaceId)
                    .run();
                }
                return row;
              };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      vi.spyOn(database, 'prepare').mockImplementation((sql) => wrap(prepare(sql), sql));
    });
    await fireUnassignedDeletion(f);
    expect(changed).toBe(true);
    expect(
      await env.DATABASE.prepare('SELECT status,eviction_generation FROM workspaces WHERE id=?')
        .bind(f.workspaceId)
        .first()
    ).toEqual({ status: 'running', eviction_generation: 'successor-generation' });
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(0);
  });

  it.each([
    ['diagnostic', false],
    ['diagnostic', true],
    ['observability', false],
    ['observability', true],
  ] as const)(
    'durably retries an isolated %s escalation failure (exhausted=%s)',
    async (sink, exhausted) => {
      const f = await orphanedDirectCreation();
      await env.KV.delete(throttleKey(f.testEnv, 'unassigned-workspace-deletion'));
      await env.DATABASE.prepare('DELETE FROM node_health_events WHERE node_id=?')
        .bind(f.intentSnapshot.input.nodeId)
        .run();
      await env.DATABASE.prepare("UPDATE users SET role='superadmin' WHERE id=?")
        .bind(f.userId)
        .run();
      expect((await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`)).status).toBe(202);
      const sinkDb = sink === 'diagnostic' ? env.DATABASE : env.OBSERVABILITY_DATABASE;
      await sinkDb
        .prepare(
          sink === 'diagnostic'
            ? `CREATE TRIGGER fail_unassigned_escalation BEFORE UPDATE ON workspaces WHEN NEW.error_message LIKE '%retry quarantined%' BEGIN SELECT RAISE(ABORT, 'diagnostic unavailable'); END`
            : `CREATE TRIGGER fail_unassigned_escalation BEFORE INSERT ON platform_errors BEGIN SELECT RAISE(ABORT, 'observability unavailable'); END`
        )
        .run();
      try {
        await runInDurableObject(f.stub, async (_instance, state) => {
          const request =
            await state.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY);
          await state.storage.put(UNASSIGNED_DELETION_KEY, {
            ...request!,
            requestedAt: Date.now() - 25 * 60 * 60_000,
            nextAttemptAt: 0,
          });
        });
        await fireUnassignedDeletion(f);
        const pending = await runInDurableObject(f.stub, (_instance, state) =>
          state.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY)
        );
        expect(pending).toMatchObject({
          escalationStatus: 'pending',
          escalationAttempts: 1,
          escalationNextAttemptAt: expect.any(Number),
          nextAttemptAt: null,
        });
        expect(pending!.escalationNextAttemptAt).toBeGreaterThan(Date.now());
        const errors = await env.OBSERVABILITY_DATABASE.prepare(
          'SELECT context FROM platform_errors WHERE workspace_id=?'
        )
          .bind(f.workspaceId)
          .all<{ context: string }>();
        expect(
          errors.results.some((row) => row.context.includes('strict_owner_deletion_audit_missing'))
        ).toBe(sink === 'diagnostic');
        const notifications = env.NOTIFICATION.get(
          env.NOTIFICATION.idFromName(f.userId)
        ) as DurableObjectStub<NotificationService>;
        expect(
          (await notifications.listNotifications(f.userId, { type: 'cron_failure' })).notifications
        ).toHaveLength(1);
        if (!exhausted) await sinkDb.prepare('DROP TRIGGER fail_unassigned_escalation').run();
        await runInDurableObject(f.stub, async (instance, state) => {
          await state.storage.put(UNASSIGNED_DELETION_KEY, {
            ...pending!,
            escalationNextAttemptAt: 0,
            quarantinedAt: exhausted ? Date.now() - 25 * 60 * 60_000 : pending!.quarantinedAt,
          });
          (instance as unknown as { provisioningController: unknown }).provisioningController =
            undefined;
          await instance.alarm();
          await state.storage.deleteAlarm();
        });
        await f.drainAttempts();
        const terminal = await runInDurableObject(f.stub, (_instance, state) =>
          state.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY)
        );
        expect(terminal).toMatchObject({
          escalationStatus: exhausted ? 'exhausted' : 'delivered',
          escalationNextAttemptAt: null,
        });
        if (!exhausted) {
          expect(
            await env.OBSERVABILITY_DATABASE.prepare(
              'SELECT COUNT(*) AS count FROM platform_errors WHERE id=?'
            )
              .bind(`unassigned-deletion:${f.workspaceId}:${pending!.quarantinedAt}`)
              .first()
          ).toEqual({ count: 1 });
        }
        await runInDurableObject(f.stub, (instance) => instance.alarm());
        await f.drainAttempts();
        expect(
          await runInDurableObject(f.stub, (_instance, state) =>
            state.storage.get(UNASSIGNED_DELETION_KEY)
          )
        ).toEqual(terminal);
        expect(
          (await notifications.listNotifications(f.userId, { type: 'cron_failure' })).notifications
        ).toHaveLength(1);
        expect(
          await env.DATABASE.prepare('SELECT status FROM workspaces WHERE id=?')
            .bind(f.workspaceId)
            .first()
        ).toEqual({ status: 'stopping' });
        expect(f.dispatches).toHaveLength(0);
      } finally {
        await sinkDb.prepare('DROP TRIGGER IF EXISTS fail_unassigned_escalation').run();
      }
    }
  );

  it('bounds permanent refusal without resetting its clock, records the reason and alerts an operator once', async () => {
    const f = await orphanedDirectCreation();
    await env.KV.delete(throttleKey(f.testEnv, 'unassigned-workspace-deletion'));
    await env.DATABASE.prepare('DELETE FROM node_health_events WHERE node_id=?')
      .bind(f.intentSnapshot.input.nodeId)
      .run();
    await env.DATABASE.prepare("UPDATE users SET role='superadmin' WHERE id=?")
      .bind(f.userId)
      .run();
    expect((await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`)).status).toBe(202);
    const before = await runInDurableObject(f.stub, (_instance, state) =>
      state.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY)
    );
    expect(before?.refusal).toBe('strict_owner_deletion_audit_missing');
    expect((await deleteThroughRoutes(f, `workspaces/${f.workspaceId}`)).status).toBe(202);
    expect(
      await runInDurableObject(f.stub, (_instance, state) =>
        state.storage.get(UNASSIGNED_DELETION_KEY)
      )
    ).toEqual(before);
    await runInDurableObject(f.stub, async (_instance, state) => {
      await state.storage.put(UNASSIGNED_DELETION_KEY, {
        ...before!,
        requestedAt: Date.now() - 25 * 60 * 60_000,
        nextAttemptAt: 0,
      });
    });
    await fireUnassignedDeletion(f);
    const quarantined = await runInDurableObject(f.stub, (_instance, state) =>
      state.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY)
    );
    expect(quarantined).toMatchObject({
      quarantinedAt: expect.any(Number),
      nextAttemptAt: null,
      refusal: 'strict_owner_deletion_audit_missing',
    });
    expect(
      await env.DATABASE.prepare('SELECT status,error_message FROM workspaces WHERE id=?')
        .bind(f.workspaceId)
        .first()
    ).toMatchObject({
      status: 'stopping',
      error_message: expect.stringContaining('strict_owner_deletion_audit_missing'),
    });
    const errors = await env.OBSERVABILITY_DATABASE.prepare(
      'SELECT context FROM platform_errors WHERE workspace_id=?'
    )
      .bind(f.workspaceId)
      .all<{ context: string }>();
    expect(
      errors.results.some((row) =>
        row.context.includes('unassigned_deletion:strict_owner_deletion_audit_missing')
      )
    ).toBe(true);
    const notifications = env.NOTIFICATION.get(
      env.NOTIFICATION.idFromName(f.userId)
    ) as DurableObjectStub<NotificationService>;
    expect(
      (await notifications.listNotifications(f.userId, { type: 'cron_failure' })).notifications
    ).toHaveLength(1);
    await runInDurableObject(f.stub, (instance) => instance.alarm());
    await f.drainAttempts();
    expect(
      await runInDurableObject(f.stub, (_instance, state) =>
        state.storage.get(UNASSIGNED_DELETION_KEY)
      )
    ).toEqual(quarantined);
    expect(
      (await notifications.listNotifications(f.userId, { type: 'cron_failure' })).notifications
    ).toHaveLength(1);
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(0);
  });

  it('keeps terminal intent sealed against start and alarm replay after confirmation and controller restart', async () => {
    const f = await orphanedDirectCreation();
    const sealed = await f.intent();
    expect(await f.stub.confirmUnassignedWorkspaceDeletion(f.identity)).toBe(true);
    for (const restart of [false, true]) {
      if (restart)
        await runInDurableObject(f.stub, async (instance) => {
          (instance as unknown as { provisioningController: unknown }).provisioningController =
            undefined;
        });
      await f.stub.startProvisioning(sealed!.input);
      await runInDurableObject(f.stub, (instance) => instance.alarm());
      expect(await f.intent()).toEqual(sealed);
      expect(
        await runInDurableObject(f.stub, (_instance, state) =>
          state.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY)
        )
      ).toMatchObject({ nextAttemptAt: expect.any(Number) });
    }
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(0);
  });

  it('rejects proof while the provisioning controller has live work in flight', async () => {
    const f = await orphanedDirectCreation();
    // Set only the live-work flag: this isolates the guard without inventing a
    // provider timeout or leaving an unresolved network promise in the test pool.
    await runInDurableObject(f.stub, async (instance) => {
      const controller = (
        instance as unknown as {
          provisioning(): { inFlight: boolean };
        }
      ).provisioning();
      controller.inFlight = true;
    });
    const before = vi.mocked(fetch).mock.calls.length;
    expect(await f.stub.confirmUnassignedWorkspaceDeletion(f.identity)).toBe(false);
    expect(vi.mocked(fetch).mock.calls).toHaveLength(before);
    await runInDurableObject(f.stub, async (instance) => {
      (instance as unknown as { provisioning(): { inFlight: boolean } }).provisioning().inFlight =
        false;
    });
    expect(await f.stub.confirmUnassignedWorkspaceDeletion(f.identity)).toBe(true);
  });

  it.each([false, true])(
    'uses the saved account, never a different empty account (saved missing: %s)',
    async (missing) => {
      const f = await orphanedDirectCreation();
      const second = await encrypt('different-account-token', f.testEnv.ENCRYPTION_KEY);
      await env.DATABASE.prepare(
        `INSERT INTO credentials(id,user_id,provider,credential_type,credential_kind,is_active,encrypted_token,iv,created_at,updated_at)
      VALUES(?,?,'hetzner','cloud-provider','api-key',1,?,?,?,?)`
      )
        .bind(
          'other-' + f.userId,
          f.userId,
          second.ciphertext,
          second.iv,
          new Date().toISOString(),
          new Date().toISOString()
        )
        .run();
      if (missing)
        await env.DATABASE.prepare('DELETE FROM credentials WHERE id=?')
          .bind('credential-' + f.userId)
          .run();
      const original = fetch;
      const inventoryAccounts: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
          if (!String(url).includes('/servers?')) return original(url, init);
          const account = new Headers(init?.headers).get('Authorization') ?? '';
          inventoryAccounts.push(account);
          const selector = new URL(String(url)).searchParams.get('label_selector');
          expect(selector).toBe(`node=${f.intentSnapshot.input.nodeId.toLowerCase()}`);
          return Response.json({
            servers: account === 'Bearer provider-test-token' ? [f.survivingServer] : [],
            meta: { pagination: { next_page: null } },
          });
        })
      );
      expect(await f.stub.confirmUnassignedWorkspaceDeletion(f.identity)).toBe(false);
      expect(inventoryAccounts).toEqual(missing ? [] : ['Bearer provider-test-token']);
      expect(f.creates).toHaveLength(1);
    }
  );

  it.each(
    ['environment', 'installation', 'missing-configuration'].flatMap((drift) =>
      [false, true].map((absent) => ({ drift, absent }))
    )
  )(
    'uses node-wide inventory despite current configuration drift: $drift / absent=$absent',
    async ({ drift, absent }) => {
      const f = await orphanedDirectCreation();
      await runInDurableObject(f.stub, async (instance) => {
        const current = (instance as unknown as { env: Env }).env;
        if (drift === 'environment') current.ENVIRONMENT = 'changed-environment';
        if (drift === 'installation')
          current.SAM_INSTALLATION_ID = 'fedcba9876543210fedcba9876543210';
        if (drift === 'missing-configuration') {
          delete current.ENVIRONMENT;
          delete current.SAM_INSTALLATION_ID;
        }
      });
      const original = fetch;
      const selectors: string[] = [];
      const accounts: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
          if (!String(url).includes('/servers?')) return original(url, init);
          const selector = new URL(String(url)).searchParams.get('label_selector') ?? '';
          selectors.push(selector);
          accounts.push(new Headers(init?.headers).get('Authorization') ?? '');
          // Model actual provider filtering: querying current deployment labels would
          // hide this original allocation and turn surviving inventory into false absence.
          const originalServer = f.survivingServer!;
          const labels = originalServer.labels as Record<string, string>;
          const matches = selector.split(',').every((term) => {
            const [key, value] = term.split('=');
            return labels[key!] === value;
          });
          return Response.json({
            servers: !absent && matches ? [originalServer] : [],
            meta: { pagination: { next_page: null } },
          });
        })
      );
      // Legacy saved intents have credential generation but no immutable deployment labels.
      expect(await f.stub.confirmUnassignedWorkspaceDeletion(f.identity)).toBe(absent);
      expect(selectors).toEqual([`node=${f.intentSnapshot.input.nodeId.toLowerCase()}`]);
      expect(accounts).toEqual(['Bearer provider-test-token']);
      expect(f.creates).toHaveLength(1);
      expect(f.dispatches).toHaveLength(0);
    }
  );

  it.each([true, false])(
    'authenticated HTTP DELETE confirms only absent inventory: %s',
    async (absent) => {
      const f = await orphanedDirectCreation();
      if (!absent) f.inventory.push(f.survivingServer!);
      const app = new Hono<{ Bindings: Env }>();
      app.route('/api/workspaces', crudRoutes);
      const background: Promise<unknown>[] = [];
      const response = await app.request(
        `https://api.test.example.com/api/workspaces/${f.workspaceId}`,
        {
          method: 'DELETE',
          headers: { Cookie: f.cookie },
        },
        { ...f.testEnv, NODE_LIFECYCLE: env.NODE_LIFECYCLE },
        {
          waitUntil: (promise: Promise<unknown>) => background.push(promise),
          passThroughOnException() {},
        } as unknown as ExecutionContext
      );
      expect(response.status, await response.clone().text()).toBe(absent ? 200 : 202);
      expect(await response.json()).toMatchObject({
        success: true,
        deletionStatus: absent ? 'confirmed' : 'pending',
      });
      await Promise.all(background);
      const row = await env.DATABASE.prepare(
        'SELECT status,runtime_deletion_confirmed_at FROM workspaces WHERE id=?'
      )
        .bind(f.workspaceId)
        .first();
      if (absent) {
        expect(row).toBeNull();
        expect(
          await getSession(f.testEnv, f.identity.projectId!, f.identity.chatSessionId!)
        ).toMatchObject({ status: 'stopped' });
      } else expect(row).toEqual({ status: 'stopping', runtime_deletion_confirmed_at: null });
      expect(f.creates).toHaveLength(1);
      expect(f.dispatches).toHaveLength(0);
      expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    }
  );

  it('probes the exact account after DO restart and finalizes through the normal deletion service without another create', async () => {
    const f = await orphanedDirectCreation();
    const result = await attemptWorkspaceDeletion({
      env: f.testEnv,
      expected: f.identity,
      attempt: 1,
      source: 'explicit',
      mode: 'explicit',
    });
    expect(result).toMatchObject({ status: 'confirmed', proof: 'node_runtime_terminated' });
    expect(
      await env.DATABASE.prepare('SELECT status,runtime_deletion_proof FROM workspaces WHERE id=?')
        .bind(f.workspaceId)
        .first()
    ).toEqual({ status: 'deleted', runtime_deletion_proof: 'node_runtime_terminated' });
    const replay = await attemptWorkspaceDeletion({
      env: f.testEnv,
      expected: f.identity,
      attempt: 2,
      source: 'explicit',
      mode: 'explicit',
    });
    expect(replay.status).toBe('confirmed');
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(0);
    const calls = vi.mocked(fetch).mock.calls;
    expect(calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    const inventoryCall = calls.find(([url]) => String(url).includes('/servers?'));
    expect(String(inventoryCall?.[0])).not.toContain('incarnation');
  });

  it.each([
    'runtime',
    'credential',
    'owner',
    'generation',
    'audit',
    'owner-attested-audit',
    'provider-failure',
    'malformed-inventory',
    'credential-during-inventory',
    'generation-during-inventory',
    'node-during-inventory',
    'owner-during-inventory',
    'project-during-inventory',
    'chat-during-inventory',
  ])('keeps deletion pending when proof changes: %s', async (failure) => {
    const f = await orphanedDirectCreation();
    if (failure === 'runtime') f.inventory.push(f.survivingServer!);
    if (failure === 'credential')
      await env.DATABASE.prepare(
        "UPDATE credentials SET updated_at='2099-01-01T00:00:00Z' WHERE user_id=?"
      )
        .bind(f.userId)
        .run();
    if (failure === 'owner') f.identity.userId = 'another-user';
    if (failure === 'generation') f.identity.workspaceGeneration = 'later-generation';
    if (failure === 'audit')
      await env.DATABASE.prepare('DELETE FROM node_health_events WHERE node_id=?')
        .bind(f.intentSnapshot.input.nodeId)
        .run();
    if (failure === 'owner-attested-audit')
      await env.DATABASE.prepare(
        "UPDATE node_health_events SET reason='owner_attested_manual_deletion' WHERE node_id=?"
      )
        .bind(f.intentSnapshot.input.nodeId)
        .run();
    if (failure.includes('inventory') || failure === 'provider-failure') {
      const original = fetch;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
          if (!String(url).includes('/servers?')) return original(url, init);
          if (failure === 'provider-failure')
            return Response.json({ error: 'unavailable' }, { status: 503 });
          if (failure === 'malformed-inventory') return Response.json({ servers: null });
          const response = await original(url, init);
          if (failure === 'credential-during-inventory')
            await env.DATABASE.prepare(
              "UPDATE credentials SET updated_at='2099-01-01T00:00:00Z' WHERE user_id=?"
            )
              .bind(f.userId)
              .run();
          if (failure === 'generation-during-inventory')
            await env.DATABASE.prepare(
              "UPDATE workspaces SET eviction_generation='changed' WHERE id=?"
            )
              .bind(f.workspaceId)
              .run();
          if (failure === 'node-during-inventory')
            await seedNode(f.intentSnapshot.input.nodeId, f.userId);
          if (failure === 'owner-during-inventory') {
            const otherOwner = 'new-owner-' + crypto.randomUUID();
            await seedUser(otherOwner);
            await env.DATABASE.prepare('UPDATE workspaces SET user_id=? WHERE id=?')
              .bind(otherOwner, f.workspaceId)
              .run();
          }
          if (failure === 'project-during-inventory')
            await env.DATABASE.prepare('UPDATE workspaces SET project_id=NULL WHERE id=?')
              .bind(f.workspaceId)
              .run();
          if (failure === 'chat-during-inventory')
            await env.DATABASE.prepare('UPDATE workspaces SET chat_session_id=NULL WHERE id=?')
              .bind(f.workspaceId)
              .run();
          return response;
        })
      );
    }
    await expect(f.stub.confirmUnassignedWorkspaceDeletion(f.identity)).resolves.toBe(false);
    expect(
      await env.DATABASE.prepare(
        'SELECT status,runtime_deletion_confirmed_at FROM workspaces WHERE id=?'
      )
        .bind(f.workspaceId)
        .first()
    ).toEqual({ status: 'stopping', runtime_deletion_confirmed_at: null });
    expect(f.creates).toHaveLength(1);
  });
});

describe('durable direct workspace allocation', () => {
  it('finishes native attachment, priced usage and dispatch after the HTTP request background work has ended', async () => {
    const f = await setup(false);
    await f.tick();
    await vi.waitFor(() => expect(f.creates).toHaveLength(1));
    const inFlightIntent = (await f.intent())!;
    expect(inFlightIntent).toMatchObject({
      attempts: 1,
      nextAttemptAt: expect.any(Number),
      lastError: null,
    });
    await f.tick();
    expect(await f.intent()).toEqual(inFlightIntent);
    expect(
      await env.DATABASE.prepare('SELECT node_id FROM workspaces WHERE id=?')
        .bind(f.workspaceId)
        .first()
    ).toEqual({ node_id: null });
    f.release();
    await f.drainAttempts();
    expect((await f.intent())?.status).toBe('complete');
    expect(f.dispatches).toHaveLength(1);
    expect(
      await env.DATABASE.prepare(
        `SELECT n.provider_instance_id,u.provider_instance_type,u.vcpu_count,
      u.provider_instance_price_hourly_micros,u.ended_at FROM workspaces w JOIN nodes n ON n.id=w.node_id
      JOIN compute_usage u ON u.workspace_id=w.id WHERE w.id=?`
      )
        .bind(f.workspaceId)
        .first()
    ).toEqual({
      provider_instance_id: '9876',
      provider_instance_type: 'cx23',
      vcpu_count: 2,
      provider_instance_price_hourly_micros: 4800,
      ended_at: null,
    });
    await f.tick();
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(1);
  });

  it('hands direct node POST to the same durable allocation boundary after its HTTP background owner ends', async () => {
    const f = await setup(false, false, true);
    if ((await f.intent())?.attempts === 0) await f.tick();
    await vi.waitFor(() => expect(f.creates).toHaveLength(1));
    expect(
      await env.DATABASE.prepare('SELECT provider_instance_id FROM nodes WHERE id=?')
        .bind(f.workspaceId)
        .first()
    ).toEqual({ provider_instance_id: null });
    f.release();
    await f.drainAttempts();
    expect((await f.intent())?.status).toBe('complete');
    expect(
      await env.DATABASE.prepare('SELECT provider_instance_id,status FROM nodes WHERE id=?')
        .bind(f.workspaceId)
        .first()
    ).toEqual({ provider_instance_id: '9876', status: 'running' });
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(0);
  });

  it('resumes a persisted uncertain allocation by exact incarnation without issuing another paid create', async () => {
    const f = await setup(true);
    if ((await f.intent())?.attempts === 0) await f.tick();
    await f.drainAttempts();
    expect((await f.intent())?.lastError).toMatch(/unresolved/);
    await runInDurableObject(f.stub, async (instance) => {
      (instance as unknown as { provisioningController: unknown }).provisioningController =
        undefined;
    });
    await f.tick();
    await f.drainAttempts();
    expect((await f.intent())?.status).toBe('complete');
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(1);
    expect(
      await env.DATABASE.prepare('SELECT COUNT(*) AS count FROM compute_usage WHERE workspace_id=?')
        .bind(f.workspaceId)
        .first()
    ).toEqual({ count: 1 });
  });
  it('replays an accepted dispatch after losing its response and restarting the real DO controller', async () => {
    const f = await setup(false, true);
    f.release();
    if ((await f.intent())?.attempts === 0) await f.tick();
    await f.drainAttempts();
    expect(await f.intent()).toMatchObject({
      attempts: 1,
      status: 'pending',
      lastError: expect.stringMatching(/dispatch response/),
    });
    expect(
      await env.DATABASE.prepare('SELECT status,dispatched_at FROM workspaces WHERE id=?')
        .bind(f.workspaceId)
        .first()
    ).toEqual({ status: 'creating', dispatched_at: null });
    await runInDurableObject(f.stub, async (instance) => {
      (instance as unknown as { provisioningController: unknown }).provisioningController =
        undefined;
    });
    await f.tick();
    await f.drainAttempts();
    expect((await f.intent())?.status).toBe('complete');
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(2);
    expect(f.logicalWorkspaces.size).toBe(1);
    expect(
      await env.DATABASE.prepare('SELECT COUNT(*) AS count FROM compute_usage WHERE workspace_id=?')
        .bind(f.workspaceId)
        .first()
    ).toEqual({ count: 1 });
    expect(
      await env.DATABASE.prepare('SELECT dispatched_at FROM workspaces WHERE id=?')
        .bind(f.workspaceId)
        .first()
    ).toEqual({ dispatched_at: expect.any(String) });
  });
});

describe('durable direct workspace allocation on a rootless Docker machine', () => {
  it('waits for the agent to report its Docker mode, then dispatches on the next attempt', async () => {
    const f = await setup(false, false, false, undefined, { rootlessDocker: true });
    f.release();
    if ((await f.intent())?.attempts === 0) await f.tick();
    await f.drainAttempts();
    const workspace = await env.DATABASE.prepare(
      'SELECT w.node_id AS nodeId, w.status, w.dispatched_at AS dispatchedAt, n.docker_mode AS dockerMode FROM workspaces w JOIN nodes n ON n.id = w.node_id WHERE w.id = ?'
    )
      .bind(f.workspaceId)
      .first<{ nodeId: string; status: string; dispatchedAt: string | null; dockerMode: string }>();
    // The agent answers /health before its first report: no dispatch, the attempt is retried.
    expect(workspace).toMatchObject({
      status: 'creating',
      dispatchedAt: null,
      dockerMode: 'rootless',
    });
    expect(await f.intent()).toMatchObject({
      status: 'pending',
      lastError: 'Node has not reported which Docker daemon it runs',
    });
    expect(f.dispatches).toHaveLength(0);

    // The real heartbeat route records the agent's report.
    const jwt = await signNodeCallbackToken(workspace!.nodeId, env as unknown as Env, {
      callbackGeneration: null,
    });
    const heartbeat = await SELF.fetch(
      `https://api.test.example.com/api/nodes/${workspace!.nodeId}/heartbeat`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          metrics: { cpuLoadAvg1: 0, memoryPercent: 15, diskPercent: 20 },
          dockerMode: 'rootless',
          dockerModeProblem: '',
        }),
      }
    );
    expect(heartbeat.status, await heartbeat.text()).toBe(200);

    await f.tick();
    await f.drainAttempts();
    expect((await f.intent())?.status).toBe('complete');
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(1);
    expect(
      await env.DATABASE.prepare('SELECT status, dispatched_at FROM workspaces WHERE id = ?')
        .bind(f.workspaceId)
        .first()
    ).toEqual({ status: 'creating', dispatched_at: expect.any(String) });
  });
});

describe('the durable attempt deadline (operations.nodeProvisioningAttemptDeadlineMs)', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  // A GCP create (insert plus operation poll) takes 9-12 s against the 5 s per-request timeout.
  // Here the per-request timeout is 3 s. The fake provider holds the create on a deferred
  // promise (`release`), so the test owns the midpoint: it releases the create only after the
  // per-request timeout (or the configured attempt budget) has certainly elapsed. Path: real
  // POST -> NodeLifecycle alarm -> provisionNode -> provider HTTP -> migrated D1.
  async function holdCreateFor(f: Awaited<ReturnType<typeof setup>>, holdMs: number) {
    if ((await f.intent())?.attempts === 0) await f.tick();
    await vi.waitFor(() => expect(f.creates).toHaveLength(1));
    // The attempt deadline is armed before provisionNode starts, so once the create is seen,
    // holding it `holdMs` past that point outlasts any deadline shorter than `holdMs`.
    await sleep(holdMs);
    f.release();
  }
  async function nodeRow(f: Awaited<ReturnType<typeof setup>>) {
    const nodeId = (await f.intent())?.input.nodeId;
    return env.DATABASE.prepare(
      'SELECT provider_instance_id,status,backend_dns_record_id FROM nodes WHERE id=?'
    )
      .bind(nodeId)
      .first();
  }
  function attemptLogs(warn: ReturnType<typeof vi.spyOn>) {
    return warn.mock.calls
      .map(([line]) => (typeof line === 'string' ? line : ''))
      .filter((line) => line.includes('node_provisioning.durable_attempt_failed'))
      .map((line) => JSON.parse(line) as Record<string, any>);
  }

  it('registers a 60 s default bounded to 5 s - 180 s, and never resolves below the request timeout', async () => {
    const def = findAdminSetting('operations.nodeProvisioningAttemptDeadlineMs')!;
    expect(def).toMatchObject({ type: 'integer', defaultValue: 60_000, category: 'Operations' });
    expect([4_999, 5_000, 180_000, 180_001, 60_000.5].map((value) => def.validate(value))).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
    // Unset: the default, through the real resolver and settings store.
    const testEnv = env as unknown as Env;
    expect(await resolveNodeProvisioningAttemptDeadlineMs(testEnv, 3_000)).toBe(60_000);
    // An install that raised NODE_PROVISIONING_REQUEST_TIMEOUT_MS keeps at least that.
    expect(await resolveNodeProvisioningAttemptDeadlineMs(testEnv, 90_000)).toBe(90_000);
  });

  it('adds the tunnel-setup budget only for an incarnation on Cloudflare Tunnel transport', async () => {
    const testEnv = env as unknown as Env;
    const incarnation = { incarnationId: 'incarnation-a' };
    const node = (transport: string | null) =>
      ({
        runtimeIncarnationId: 'incarnation-a', // resuming: the node row's transport decides
        transport,
        runtime: 'vm',
        nodeClass: 'managed',
      }) as Parameters<typeof attemptDeadlineMs>[1];
    // 60 s attempt budget + the 20 s default `vmTunnels.provisioningBudgetMs`.
    expect(await attemptDeadlineMs(testEnv, node('cloudflare-tunnel'), incarnation, 3_000)).toBe(
      80_000
    );
    expect(await attemptDeadlineMs(testEnv, node(null), incarnation, 3_000)).toBe(60_000);
  });

  it('completes a create slower than the request timeout in its first attempt at the default', async () => {
    // The default budget is what decides: nothing earlier in this file left a setting behind.
    expect(await resolveNodeProvisioningAttemptDeadlineMs(env as unknown as Env, 3_000)).toBe(
      60_000
    );
    const f = await setup(false);
    await holdCreateFor(f, 3500);
    await f.drainAttempts();
    expect((await f.intent())?.status).toBe('complete');
    const intent = (await f.intent())!;
    expect(intent.attempts).toBe(1);
    expect(intent.lastError).toBeNull();
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(1);
    expect(await nodeRow(f)).toEqual({
      provider_instance_id: '9876',
      status: 'running',
      backend_dns_record_id: 'durable-dns',
    });
  }, 20_000);

  it('at the setting minimum, cuts the attempt after the create, records the VM, and adopts it next attempt with one create', async () => {
    const warn = vi.spyOn(console, 'warn');
    const f = await setup(false, false, false, undefined, { attemptDeadlineMs: 5000 });
    await holdCreateFor(f, 5500);
    await f.drainAttempts();
    expect((await f.intent())?.lastError).toMatch(/deadline elapsed/);
    // The started create was not cut: its VM identity is on the row, the node is still
    // `creating` (not `error`, not deleted), and the cut DNS step left no record id.
    expect(await nodeRow(f)).toEqual({
      provider_instance_id: '9876',
      status: 'creating',
      backend_dns_record_id: null,
    });
    expect(
      await env.DATABASE.prepare('SELECT status,node_id FROM workspaces WHERE id=?')
        .bind(f.workspaceId)
        .first()
    ).toMatchObject({ status: 'creating' });
    // The next attempt is scheduled one retry interval (30 s) after the cut attempt started.
    const remaining = (await f.intent())!.nextAttemptAt! - Date.now();
    expect(remaining).toBeGreaterThan(15_000);
    expect(remaining).toBeLessThanOrEqual(30_000);
    // The settings writer refuses values outside 5 s - 180 s and keeps the stored one.
    for (const value of [4_999, 180_001]) {
      await expect(
        updateAdminSettings(f.testEnv, {
          actorUserId: f.userId,
          changes: [{ name: 'operations.nodeProvisioningAttemptDeadlineMs', value }],
        })
      ).rejects.toThrow();
    }
    expect(await resolveNodeProvisioningAttemptDeadlineMs(f.testEnv, 3_000)).toBe(5_000);
    const nodeId = (await f.intent())!.input.nodeId;
    expect(attemptLogs(warn)).toContainEqual(
      expect.objectContaining({
        nodeId,
        attempt: 1,
        error: {
          name: 'NodeAllocationUncertainError',
          message: 'Provisioning request deadline elapsed',
        },
      })
    );

    await runInDurableObject(f.stub, async (instance) => {
      (instance as unknown as { provisioningController: unknown }).provisioningController =
        undefined;
    });
    await f.tick();
    await f.drainAttempts();
    expect((await f.intent())?.status).toBe('complete');
    expect((await f.intent())!.attempts).toBe(2);
    expect(f.creates).toHaveLength(1);
    expect(f.dispatches).toHaveLength(1);
    expect(await nodeRow(f)).toEqual({
      provider_instance_id: '9876',
      status: 'running',
      backend_dns_record_id: 'durable-dns',
    });
  }, 30_000);

  it('logs each failed attempt with the wrapped provider cause and keeps raw provider text out of lastError', async () => {
    const warn = vi.spyOn(console, 'warn');
    const f = await setup(true);
    if ((await f.intent())?.attempts === 0) await f.tick();
    await f.drainAttempts();
    const intent = (await f.intent())!;
    expect({
      attempts: intent.attempts,
      status: intent.status,
      lastError: intent.lastError,
      creates: f.creates.length,
      dispatches: f.dispatches.length,
    }).toMatchObject({
      attempts: 1,
      status: 'pending',
      lastError: expect.any(String),
      creates: 1,
      dispatches: 0,
    });
    expect(intent.lastError).toMatch(/unresolved/);
    // The fake's create throws a TypeError whose text providerFetch embeds in its message.
    expect(intent.lastError).toBe(
      'Provider allocation is unresolved; exact resource reconciliation is required (ProviderError (hetzner, no HTTP response))'
    );
    expect(intent.lastError).not.toContain('lost successful provider response');
    expect(attemptLogs(warn)).toContainEqual(
      expect.objectContaining({
        nodeId: intent.input.nodeId,
        error: expect.objectContaining({ name: 'NodeAllocationUncertainError' }),
        cause: {
          name: 'ProviderError',
          providerName: 'hetzner',
          category: 'unknown',
        },
      })
    );
  });
});

describe('durable direct allocation on Cloudflare Tunnel transport', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it.each([false, true])(
    'confirms ordinary deletion after tunnel setup exhausts before a workspace runtime exists (delete requested before exhaustion: %s)',
    async (deleteBeforeExhaustion) => {
      const cf = new FakeCloudflare('durable-account', 'durable-zone');
      cf.inject('tunnel.token', { kind: 'status', status: 503 }, 3);
      const f = await setup(false, false, false, cf, { maxProvisioningAttempts: 1 });
      f.release();
      await f.tick();
      await f.drainAttempts();
      expect(await f.intent()).toMatchObject({
        attempts: 1,
        providerCreateRequested: false,
        tunnelFailureBeforeVm: true,
        lastError: expect.stringContaining('HTTP 503'),
      });
      // Continue through the user's normal action. A missing node by itself is not proof,
      // and no synthetic owner-deletion audit or runtime proof is seeded by this test.
      const app = new Hono<{ Bindings: Env }>();
      app.route('/api/workspaces', crudRoutes);
      const background: Promise<unknown>[] = [];
      const requestDeletion = () =>
        app.request(
          `https://api.test.example.com/api/workspaces/${f.workspaceId}`,
          { method: 'DELETE', headers: { Cookie: f.cookie } },
          { ...f.testEnv, NODE_LIFECYCLE: env.NODE_LIFECYCLE },
          {
            waitUntil: (promise: Promise<unknown>) => background.push(promise),
            passThroughOnException() {},
          } as unknown as ExecutionContext
        );
      if (deleteBeforeExhaustion) {
        const pending = await requestDeletion();
        expect(pending.status, await pending.clone().text()).toBe(202);
        expect(await pending.json()).toMatchObject({ deletionStatus: 'pending' });
        await Promise.all(background.splice(0));
      }
      await f.tick();
      await f.drainAttempts();
      expect(await f.intent()).toMatchObject({ status: 'unresolved', nextAttemptAt: null });
      expect(
        await env.DATABASE.prepare('SELECT status,node_id FROM workspaces WHERE id=?')
          .bind(f.workspaceId)
          .first()
      ).toEqual({ status: deleteBeforeExhaustion ? 'stopping' : 'error', node_id: null });
      expect(f.creates).toHaveLength(0);
      expect(f.dispatches).toHaveLength(0);

      const response = await requestDeletion();
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ success: true, deletionStatus: 'confirmed' });
      await Promise.all(background);
      expect(
        await env.DATABASE.prepare('SELECT id FROM workspaces WHERE id=?')
          .bind(f.workspaceId)
          .first()
      ).toBeNull();

      await runInDurableObject(f.stub, async (instance) => {
        (instance as unknown as { provisioningController: unknown }).provisioningController =
          undefined;
      });
      await f.tick();
      await f.drainAttempts();
      expect(f.creates).toHaveLength(0);
      expect(f.dispatches).toHaveLength(0);
      expect(
        vi
          .mocked(fetch)
          .mock.calls.some(
            ([url, init]) => String(url).includes('api.hetzner.cloud') && init?.method === 'DELETE'
          )
      ).toBe(false);
    }
  );

  it('resumes the same incarnation after its first attempt is cut mid tunnel setup by the real deadline', async () => {
    const cf = new FakeCloudflare('durable-account', 'durable-zone');
    // Real POST /nodes -> NodeLifecycle start -> alarm -> provisionNode. The first attempt's
    // deadline is the 5 s attempt budget (the setting's minimum, above the 4.5 s per-call timeout
    // used here) plus a 1 ms tunnel budget. The first tunnel list takes 2.5 s and the create
    // 2.8 s (each well under the per-call timeout), so the real AbortController fires inside the
    // create POST (between ~2.5 s and 5.3 s): a lost response that commits later.
    cf.inject('tunnel.list', { kind: 'hook', run: () => sleep(2500) });
    cf.inject('tunnel.create', { kind: 'hook', run: () => sleep(2800) });
    const f = await setup(false, false, true, cf, {
      attemptDeadlineMs: 5000,
      requestTimeoutMs: 4500,
      tunnelBudgetMs: 1,
    });
    f.release();
    if ((await f.intent())?.attempts === 0) await f.tick();
    await f.drainAttempts();
    expect((await f.intent())?.lastError).toMatch(/deadline elapsed/);
    const nodeId = f.workspaceId;
    const afterFirst = await env.DATABASE.prepare(
      `SELECT status, tunnel_id, pending_create_count, last_error FROM node_cloudflare_tunnels
        WHERE node_id = ?`
    )
      .bind(nodeId)
      .first<{ status: string; last_error: string; pending_create_count: number }>();
    // Not released: the durable allocation will resume this incarnation (pre-fix this row was
    // cleanup_pending and every later attempt failed "already being cleaned up").
    expect(afterFirst).toMatchObject({ status: 'provisioning', pending_create_count: 1 });
    expect(afterFirst?.last_error).toMatch(/^aborted during tunnel: NodeAllocationUncertainError/);
    expect((await f.intent())?.providerCreateRequested).toBe(false);
    expect(f.creates).toHaveLength(0);
    // Observe the premise instead of assuming it: the cut create commits after the abort.
    await vi.waitFor(() => expect(cf.liveTunnels()).toHaveLength(1), { timeout: 5000 });

    await runInDurableObject(f.stub, async (instance) => {
      (instance as unknown as { provisioningController: unknown }).provisioningController =
        undefined;
    });
    await f.tick();
    await f.drainAttempts();
    expect((await f.intent())?.status).toBe('complete');
    // One paid create (no "second create is forbidden" deadlock), one tunnel (adopted by name).
    expect(f.creates).toHaveLength(1);
    expect(cf.callCount('tunnel.create')).toBe(1);
    expect(cf.liveTunnels()).toHaveLength(1);
    expect(String(f.creates[0]?.user_data)).toContain('sam-cloudflared');
    const node = await env.DATABASE.prepare(
      'SELECT status, transport, tunnel_id, backend_dns_record_id FROM nodes WHERE id = ?'
    )
      .bind(nodeId)
      .first<{ tunnel_id: string }>();
    expect(node).toMatchObject({
      status: 'running',
      transport: 'cloudflare-tunnel',
      tunnel_id: cf.liveTunnels()[0]!.id,
      backend_dns_record_id: null,
    });
    expect(
      await env.DATABASE.prepare(
        'SELECT status, tunnel_id FROM node_cloudflare_tunnels WHERE node_id = ?'
      )
        .bind(nodeId)
        .first()
    ).toEqual({ status: 'active', tunnel_id: node!.tunnel_id });
    expect(cf.records()).toMatchObject([
      { type: 'CNAME', content: `${node!.tunnel_id}.cfargotunnel.com`, proxied: true },
    ]);
  });
});

describe('the durable create record is written only by its own attempt', () => {
  it('marks and withdraws the record for the current attempt and refuses a superseded one', async () => {
    const stub = env.NODE_LIFECYCLE.get(
      env.NODE_LIFECYCLE.idFromName('record-' + crypto.randomUUID())
    );
    await runInDurableObject(stub, async (_instance, state) => {
      const intent = {
        attempts: 3,
        status: 'pending',
        providerCreateRequested: false,
      } as unknown as DirectProvisioningIntent;
      await state.storage.put(DIRECT_PROVISIONING_KEY, intent);
      const controller = new NodeLifecycleProvisioning(state, env as unknown as Env) as unknown as {
        recordCreateRequested(i: DirectProvisioningIntent, requested: boolean): Promise<void>;
      };
      const stored = async () =>
        (await state.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY))
          ?.providerCreateRequested;

      await controller.recordCreateRequested(intent, true);
      expect(await stored()).toBe(true);
      await controller.recordCreateRequested(intent, false);
      expect(await stored()).toBe(false);

      // A superseded attempt (a later one has started) can neither mark nor withdraw.
      await state.storage.put(DIRECT_PROVISIONING_KEY, {
        ...intent,
        attempts: 4,
        providerCreateRequested: true,
      });
      await expect(controller.recordCreateRequested(intent, false)).rejects.toThrow(/superseded/);
      expect(await stored()).toBe(true);
    });
  });
});
