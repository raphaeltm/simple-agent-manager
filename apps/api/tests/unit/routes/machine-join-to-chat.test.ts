/**
 * From join code to placed chat, through the real route, pool resolution, node selection and final
 * reservation on a real SQLite engine. Only Cloudflare (the tunnel) and the machine are stand-ins.
 */
import { resolveWorkspaceAdmissionPolicy } from '@simple-agent-manager/scheduler-core';
import {
  classifyFailure,
  type RequiredOs,
  resolveResourceReservation,
} from '@simple-agent-manager/shared';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import machineHeartbeat from '../../../../../tests/fixtures/own-machine-heartbeat-v1.json';
import * as schema from '../../../src/db/schema';
import type {
  SleptIn,
  TaskRunnerContext,
  TaskRunnerState,
} from '../../../src/durable-objects/task-runner/types';
import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import {
  createAllSchemaTables,
  createSqliteD1,
  withNumberedD1Bindings,
} from '../../helpers/sqlite-d1';

vi.mock('../../../src/middleware/auth', () => ({
  requireAuth: () => (_c: unknown, next: () => Promise<void>) => next(),
  requireApproved: () => (_c: unknown, next: () => Promise<void>) => next(),
  rejectAgentSignInSession: () => (_c: unknown, next: () => Promise<void>) => next(),
  getAuth: () => ({ user: { id: 'user-1' } }),
  getUserId: () => 'user-1',
}));
vi.mock('../../../src/middleware/rate-limit', () => ({
  rateLimit: () => (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../../../src/services/node-tunnel-provisioning', () => ({
  ensureNodeTunnelForProvisioning: vi.fn(async () => ({
    hostname: 'h.vm.example.com',
    tunnelPort: '8444',
    connectorToken: 'connector',
  })),
}));
vi.mock('../../../src/services/jwt', async (original) => ({
  ...(await original<typeof import('../../../src/services/jwt')>()),
  signCurrentNodeCallbackToken: vi.fn(async (id: string) => id),
  // The stand-in token is the node's id: signatures are not what this file is about.
  verifyCallbackToken: vi.fn(async (token: string) => ({ workspace: token, scope: 'node' })),
  shouldRefreshCallbackToken: () => false,
}));

import { trySelectReusableNodeForProvisioning } from '../../../src/durable-objects/task-runner/node-provisioning-reuse';
import {
  handleNodeProvisioning,
  handleNodeSelection,
} from '../../../src/durable-objects/task-runner/node-steps';
import { machinesRoutes } from '../../../src/routes/machines';
import { nodeLifecycleRoutes } from '../../../src/routes/node-lifecycle';
import { toNodeResponse } from '../../../src/routes/nodes/response';
import {
  resolveTaskStartCapacityPoolSelection,
  resolveTaskStartPlacementCredentialAttribution,
  type TaskStartPlacement,
} from '../../../src/services/placement-resolver';
import { reserveWorkspacePlacement } from '../../../src/services/workspace-placement';
import { loadActiveWorkspaceReservationUsage } from '../../../src/services/workspace-reservation-usage';
import { resolveWorkspaceRuntime } from '../../../src/services/workspace-runtime';

const RELEASE = 'release-1';
let sqlite: Database.Database;
let env: Env;
let answers: boolean;

async function post(path: string, body: unknown, token?: string, method = 'POST') {
  const app = new Hono<{ Bindings: Env }>();
  app.onError(handleAppError);
  app.route('/api/machines', machinesRoutes);
  app.route('/api/nodes', nodeLifecycleRoutes);
  const res = await app.request(
    `/api${path}`,
    {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    },
    env,
    { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as never
  );
  expect(res.ok).toBe(true);
  return (await res.json()) as Record<string, string>;
}

const METRICS = {
  cpuLoadAvg1: 0,
  memoryPercent: 10,
  diskPercent: 10,
  keptChats: 2,
  keptBytes: 5e9,
};

/** Joins a machine and lets it report for the first time, all through the routes it calls. */
async function joinedMachine(pool: object, os: 'linux' | 'darwin' = 'linux'): Promise<string> {
  const { code } = await post('/machines', { name: 'Box', pool });
  const facts = {
    hostname: 'b',
    os,
    arch: os === 'darwin' ? 'arm64' : 'amd64',
    vcpu: 4,
    memoryMb: 16384,
    diskGb: 100,
  };
  const joined = await post('/machines/enroll', { code, installId: crypto.randomUUID(), facts });
  const nodeId = joined.nodeId!;
  await post(`/nodes/${nodeId}/ready`, { agentVersion: RELEASE }, joined.callbackToken);
  await post(
    `/nodes/${nodeId}/heartbeat`,
    { agentVersion: RELEASE, metrics: METRICS },
    joined.callbackToken
  );
  return nodeId;
}

/** What every way of starting a run asks first: where may it go, and who pays? */
function resolveStart(userId = 'user-1', workloadRole: 'workspace' | 'deployment' = 'workspace') {
  return resolveTaskStartPlacementCredentialAttribution(
    drizzle(env.DATABASE, { schema }),
    {
      entryPoint: 'task-submit',
      taskId: 'task-1',
      projectId: 'project-1',
      userId,
      project: {},
      explicit: {},
      credentialProjectPolicy: 'current-project',
      taskModeDefault: 'workspace-profile',
      workloadRole,
    } as never,
    { env, capacityPoolEnsure: false }
  );
}

/** An empty pool SAM's admin made for everyone. */
function installationPool() {
  sqlite.exec(`
    INSERT INTO capacity_pools (id, scope, name, is_default, revision, status, configuration_state,
      strategy, deployment_strategy, exhaustion_policy, migration_state, created_at, updated_at)
    VALUES ('pool-all', 'installation', 'All', 1, 1, 'active', 'configured-ready', 'balanced', 'balanced',
      'queue', 'complete', '', '')`);
}

/** A cloud VM the pool could rent. */
const RENTED = {
  id: 'offer-1',
  provider: 'hetzner',
  location: 'nbg1',
  workloadRole: 'workspace',
  providerInstanceType: 'cx33',
  providerInstanceVcpuCount: 4,
  providerInstanceMemoryMb: 8192,
  providerInstanceDiskGb: 80,
};

async function selectNode(
  projectId = 'project-1',
  preferredNodeId?: string,
  options: {
    requiredOs?: RequiredOs;
    rented?: boolean;
    /** The pool rents a new VM for each chat while it may. */
    spread?: boolean;
    sleptIn?: SleptIn;
    step?: (s: TaskRunnerState, rc: TaskRunnerContext) => Promise<unknown>;
    /** The same run again, as its alarm would start it. */
    again?: TaskRunnerState;
  } = {}
) {
  const db = drizzle(env.DATABASE, { schema });
  const resolvedReservation = resolveResourceReservation({
    task: { exclusiveNode: false },
    skill: options.requiredOs ? { requiredOs: options.requiredOs } : undefined,
  });
  const selection = await resolveTaskStartCapacityPoolSelection(
    db,
    {
      taskId: 'task-1',
      userId: 'user-1',
      projectId,
      workloadRole: 'workspace',
      runtime: { isInstantRuntime: false },
      resolvedReservation,
      vmSize: 'medium',
    } as unknown as TaskStartPlacement,
    { env, ensure: false, failOpen: false }
  );
  if (options.rented) {
    selection!.hasCloudAccount = true;
    selection!.candidates = [RENTED as never];
  }
  if (options.spread) Object.assign(selection!, { strategy: 'spread', maxNodes: 3 });
  const state = (options.again ?? {
    version: 1,
    taskId: 'task-1',
    projectId,
    userId: 'user-1',
    currentStep: 'node_selection',
    agentReadyStartedAt: null,
    stepResults: { nodeId: null, workspaceId: null },
    config: {
      vmSize: 'medium',
      vmLocation: 'nbg1',
      resolvedReservation,
      capacityPoolSelection: selection,
      preferredNodeId,
      sleptIn: options.sleptIn,
    },
  }) as unknown as TaskRunnerState;
  const setAlarm = vi.fn();
  let stored: TaskRunnerState | undefined;
  const advanceToStep = vi.fn().mockResolvedValue(undefined);
  const rc = {
    env,
    ctx: {
      storage: {
        put: async (_key: string, value: TaskRunnerState) => (stored = structuredClone(value)),
        setAlarm,
      },
    },
    getAgentPollIntervalMs: () => 5000,
    assertRecoveryAuthority: vi.fn().mockResolvedValue(undefined),
    updateD1ExecutionStep: vi.fn().mockResolvedValue(undefined),
    advanceToStep,
  } as unknown as TaskRunnerContext;
  const error = await (options.step ?? handleNodeSelection)(state, rc).then(
    () => null,
    (e: Error & { permanent?: boolean }) => e
  );
  return {
    state,
    /** What the next alarm finds. */
    stored,
    error,
    next: advanceToStep.mock.calls[0]?.[1] as string | undefined,
    alarm: setAlarm.mock.calls[0]?.[0] as number | undefined,
  };
}

/** The final reservation, which looks at the machine once more. */
function reserve(id: string, nodeId: string, state: TaskRunnerState) {
  return reserveWorkspacePlacement(
    env.DATABASE,
    {
      id,
      nodeId,
      projectId: 'project-1',
      userId: 'user-1',
      installationId: 'i',
      name: id,
      displayName: id,
      normalizedDisplayName: id,
      repository: 'o/r',
      branch: 'main',
      vmSize: 'medium',
      vmLocation: 'own-machine',
      workspaceProfile: 'full',
      devcontainerConfigName: null,
      agentProfileHint: null,
      resourceRequirementsJson: null,
      resolvedReservation: state.config.resolvedReservation,
      capacityPlacementSnapshot: state.stepResults.capacityPlacementSnapshot ?? null,
      createdAt: new Date().toISOString(),
    },
    resolveWorkspaceAdmissionPolicy({} as never)
  );
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  sqlite.exec(`
    INSERT INTO users (id, email, name, role, status, created_at, updated_at) VALUES
      ('user-1', 'a@example.com', 'A', 'user', 'active', 0, 0),
      ('user-2', 'b@example.com', 'B', 'user', 'active', 0, 0);
    INSERT INTO projects
      (id, user_id, name, normalized_name, installation_id, repository, created_by, created_at, updated_at)
      VALUES ('project-1', 'user-1', 'P', 'p', 'i', 'o/r', 'user-1', '', ''),
             ('project-2', 'user-1', 'Q', 'q', 'i', 'o/s', 'user-1', '', '');
    INSERT INTO project_members (project_id, user_id, role, status, created_at, updated_at) VALUES
      ('project-1', 'user-1', 'owner', 'active', '', ''),
      ('project-1', 'user-2', 'owner', 'active', '', ''),
      ('project-2', 'user-1', 'owner', 'active', '', '');`);
  env = {
    DATABASE: withNumberedD1Bindings(createSqliteD1(sqlite)),
    BASE_DOMAIN: 'example.com',
    VM_AGENT_REQUIRED_VERSION: RELEASE,
  } as unknown as Env;
  answers = true;
  vi.stubGlobal('fetch', async () =>
    answers
      ? new Response('{"status":"healthy"}')
      : new Response('error code: 1033', { status: 530 })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  sqlite.close();
});

describe('a chat in a pool that holds only a machine', () => {
  it.each([
    ['user', { scope: 'user' }],
    ['project', { scope: 'project', projectId: 'project-1' }],
  ])('runs on the machine that joined the %s pool', async (_scope, pool) => {
    const machine = await joinedMachine(pool);
    const { state, error, next } = await selectNode();
    expect(error).toBeNull();
    expect(next).toBe('workspace_creation');
    expect(state.stepResults.nodeId).toBe(machine);

    const reserved = await reserve('ws-1', machine, state);
    expect(reserved).toBe(true);
    expect(sqlite.prepare('SELECT node_id FROM workspaces').get()).toEqual({ node_id: machine });
  });

  it('fails at once, and says why, when the machine does not answer', async () => {
    await joinedMachine({ scope: 'user' });
    answers = false;
    const { error, next } = await selectNode();
    expect(next).toBeUndefined();
    expect(error).toMatchObject({ permanent: true });
    expect(error?.message).toContain('did not answer');
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM nodes').get()).toEqual({ n: 1 });
  });

  const health = (id: string) =>
    (sqlite.prepare('SELECT health_status AS h FROM nodes WHERE id = ?').get(id) as { h: string })
      .h;

  it('fails at once when the machine it was sent to does not answer', async () => {
    const machine = await joinedMachine({ scope: 'user' });
    answers = false;
    const { error, next } = await selectNode('project-1', machine);
    expect(next).toBeUndefined();
    expect(error).toMatchObject({ permanent: true, message: 'Specified node is not reachable' });
  });

  it('rents a cloud VM, if the pool has any, when the machine does not answer', async () => {
    const machine = await joinedMachine({ scope: 'user' });
    expect((await selectNode('project-1', undefined, { rented: true })).next).toBe(
      'workspace_creation'
    );
    answers = false;
    const { error, next } = await selectNode('project-1', undefined, { rented: true });
    expect(error).toBeNull();
    expect(next).toBe('node_provisioning');
    expect(health(machine)).toBe('unhealthy');
  });

  it('starts although the processor is fully busy, because it only gets slower', async () => {
    const machine = await joinedMachine({ scope: 'user' });
    const first = await selectNode();
    expect(await reserve('ws-1', machine, first.state)).toBe(true);
    const metrics = (value: object) =>
      sqlite
        .prepare('UPDATE nodes SET last_metrics = ? WHERE id = ?')
        .run(JSON.stringify({ ...METRICS, ...value }), machine);
    // Memory and disk do not get slower: they run out.
    metrics({ cpuLoadAvg1: 40, diskPercent: 90 });
    expect((await selectNode()).error?.message).toContain('nearly full');
    expect(await reserve('ws-2', machine, first.state)).toBe(false);
    metrics({ cpuLoadAvg1: 40, memoryPercent: 90 });
    expect((await selectNode()).error?.message).toContain('enough free memory');
    expect(await reserve('ws-2', machine, first.state)).toBe(false);
    metrics({ cpuLoadAvg1: 40 });
    const { state, error, next } = await selectNode();
    expect([error, next]).toEqual([null, 'workspace_creation']);
    expect(await reserve('ws-2', machine, state)).toBe(true);
  });

  describe('while the machine still updates itself after an update of SAM', () => {
    const agent = (version: string) =>
      sqlite.prepare('UPDATE nodes SET agent_version = ?').run(version);
    const minutesLater = (minutes: number) => {
      const now = Date.now() + minutes * 60_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      sqlite.prepare('UPDATE nodes SET last_heartbeat_at = ?').run(new Date(now).toISOString());
    };
    afterEach(() => vi.restoreAllMocks());

    it('waits, and starts as soon as the new version reports', async () => {
      const machine = await joinedMachine({ scope: 'user' });
      agent('release-0');
      const before = Date.now();
      const waiting = await selectNode();
      expect([waiting.error, waiting.next]).toEqual([null, undefined]);
      expect(waiting.alarm).toBeGreaterThanOrEqual(before + 5000);
      minutesLater(4);
      expect(await selectNode('project-1', undefined, { again: waiting.stored })).toMatchObject({
        error: null,
        next: undefined,
        alarm: Date.now() + 5000,
      });
      agent(RELEASE);
      const { state, next } = await selectNode('project-1', undefined, { again: waiting.stored });
      expect([next, state.stepResults.nodeId]).toEqual(['workspace_creation', machine]);
    });

    it('gives up after five minutes and says what it waited for', async () => {
      await joinedMachine({ scope: 'user' });
      agent('release-0');
      const { stored } = await selectNode();
      minutesLater(5.1);
      const { error, alarm } = await selectNode('project-1', undefined, { again: stored });
      expect(alarm).toBeUndefined();
      expect(error).toMatchObject({ permanent: true });
      expect(classifyFailure(error!.message, 'node_selection')).toMatchObject({
        code: 'own-machine',
        label: 'Your machine is updating',
      });
    });

    it('does not wait for a machine that serves another project, nor speak about it', async () => {
      const off = await joinedMachine({ scope: 'project', projectId: 'project-1' });
      await joinedMachine({ scope: 'project', projectId: 'project-2' });
      agent('release-0');
      sqlite
        .prepare(`UPDATE nodes SET last_heartbeat_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`)
        .run(off);
      const { error, alarm } = await selectNode();
      expect(alarm).toBeUndefined();
      expect(error?.message).toContain('did not answer');
      sqlite.prepare(`UPDATE nodes SET health_status = 'unhealthy' WHERE id = ?`).run(off);
      expect((await selectNode()).error?.message).toContain('is online');
    });

    it('keeps looking while the machine restarts, and names what it saw last', async () => {
      const machine = await joinedMachine({ scope: 'user' });
      agent('release-0');
      let run = await selectNode();
      const lookAgain = async () =>
        (run = await selectNode('project-1', undefined, { again: run.stored }));
      // The new version reports before the tunnel is up. The machine then counts as unhealthy.
      agent(RELEASE);
      answers = false;
      expect(await lookAgain()).toMatchObject({ error: null, alarm: expect.any(Number) });
      expect(health(machine)).toBe('unhealthy');
      expect(await lookAgain()).toMatchObject({ error: null, alarm: expect.any(Number) });
      const gone = structuredClone(run.stored);
      sqlite.exec(`UPDATE nodes SET health_status = 'healthy'`);
      answers = true;
      expect((await lookAgain()).next).toBe('workspace_creation');

      sqlite.exec(`UPDATE nodes SET health_status = 'unhealthy'`);
      minutesLater(5.1);
      const { error, alarm } = await selectNode('project-1', undefined, { again: gone });
      expect(alarm).toBeUndefined();
      expect(error?.message).toContain('is online');
    });

    it('waits when another machine of the pool is full, and speaks of the update', async () => {
      await joinedMachine({ scope: 'user' });
      agent('release-0');
      const full = await joinedMachine({ scope: 'user' });
      sqlite
        .prepare('UPDATE nodes SET last_metrics = ? WHERE id = ?')
        .run(JSON.stringify({ ...METRICS, diskPercent: 90 }), full);
      const { alarm, stored } = await selectNode();
      expect(alarm).toEqual(expect.any(Number));
      // It restarts: only the full one is left to see.
      sqlite.prepare(`UPDATE nodes SET health_status = 'unhealthy' WHERE id != ?`).run(full);
      const restarting = await selectNode('project-1', undefined, { again: stored });
      expect(restarting).toMatchObject({ error: null, alarm: expect.any(Number) });
      sqlite.exec(`UPDATE nodes SET health_status = 'healthy'`);
      minutesLater(5.1);
      const { error } = await selectNode('project-1', undefined, { again: stored });
      expect(error?.message).toContain('still updating itself');
    });

    it('does not wait for a machine that is off, or when the pool can rent a cloud VM', async () => {
      await joinedMachine({ scope: 'user' });
      agent('release-0');
      const rented = await selectNode('project-1', undefined, { rented: true });
      expect([rented.next, rented.alarm]).toEqual(['node_provisioning', undefined]);
      sqlite.exec(`UPDATE nodes SET last_heartbeat_at = '2020-01-01T00:00:00.000Z'`);
      const { error, alarm } = await selectNode();
      expect(alarm).toBeUndefined();
      expect(error?.message).toContain('did not answer');
    });
  });

  it('leaves the number of sleeping chats for the page of the machine', async () => {
    const nodeId = await joinedMachine({ scope: 'user' });
    const row = sqlite.prepare('SELECT last_metrics AS m FROM nodes WHERE id = ?').get(nodeId);
    expect(JSON.parse((row as { m: string }).m)).toMatchObject(METRICS);
  });

  it('goes back to the machine it slept on, although the pool would rent a cloud VM', async () => {
    const nodeId = await joinedMachine({ scope: 'user' });
    const pool = { rented: true, spread: true };
    expect((await selectNode('project-1', undefined, pool)).next).toBe('node_provisioning');
    const slept = { ...pool, sleptIn: { workspaceId: 'ws-1', nodeId } };
    const { state, next } = await selectNode('project-1', undefined, slept);
    expect([next, state.stepResults.nodeId]).toEqual(['workspace_creation', nodeId]);
    // It slept on a server SAM rented, which is gone.
    const elsewhere = { ...pool, sleptIn: { workspaceId: 'ws-1', nodeId: 'rented-1' } };
    expect((await selectNode('project-1', undefined, elsewhere)).next).toBe('node_provisioning');
    // Its backup is better than waiting for a machine that is off.
    answers = false;
    expect((await selectNode('project-1', undefined, slept)).next).toBe('node_provisioning');
  });

  it('is not given a silent machine by the last look before a cloud VM is rented', async () => {
    const machine = await joinedMachine({ scope: 'user' });
    const found: unknown[] = [];
    const look = async (s: TaskRunnerState, rc: TaskRunnerContext) =>
      found.push((await trySelectReusableNodeForProvisioning(s, rc))?.nodeId ?? null);
    await selectNode('project-1', undefined, { rented: true, step: look });
    answers = false;
    await selectNode('project-1', undefined, { rented: true, step: look });
    expect(found).toEqual([machine, null]);
  });

  it('blames the machine, not a cloud VM that was looked at too', async () => {
    const machine = await joinedMachine({ scope: 'user' });
    const rented = await joinedMachine({ scope: 'user' });
    sqlite.exec(`
      UPDATE nodes SET last_heartbeat_at = '2020-01-01T00:00:00.000Z' WHERE id = '${machine}';
      UPDATE nodes SET node_class = 'managed', vm_location = 'nbg1' WHERE id = '${rented}'`);
    expect((await selectNode()).error?.message).toContain('did not answer');
  });

  it("cannot be pointed at another person's machine", async () => {
    const machine = await joinedMachine({ scope: 'user' });
    const own = await selectNode('project-1', machine);
    expect(own.error).toBeNull();
    expect(own.state.stepResults.nodeId).toBe(machine);

    // The other person's machine even sits in the same pool as one of the caller's own.
    await joinedMachine({ scope: 'user' });
    sqlite.prepare(`UPDATE nodes SET user_id = 'user-2' WHERE id = ?`).run(machine);
    const { state, error } = await selectNode('project-1', machine);
    expect(error).toMatchObject({ permanent: true, message: 'Specified node is not available' });
    expect(state.stepResults.nodeId).toBeNull();
  });

  it("does not use a project's machine for another project", async () => {
    const machine = await joinedMachine({ scope: 'project', projectId: 'project-1' });
    expect((await selectNode('project-2')).state.stepResults.nodeId).not.toBe(machine);
    expect((await selectNode('project-1')).state.stepResults.nodeId).toBe(machine);
  });

  it('follows a machine to the pool its owner moves it to', async () => {
    const machine = await joinedMachine({ scope: 'project', projectId: 'project-1' });
    const pool = { scope: 'project', projectId: 'project-2' };
    await post(`/machines/${machine}`, { pool }, undefined, 'PATCH');
    expect((await selectNode('project-2')).state.stepResults.nodeId).toBe(machine);
    expect((await selectNode('project-1')).state.stepResults.nodeId).toBeNull();
  });
});

describe('an operating system required by a skill in a mixed pool', () => {
  const pool = { scope: 'user' };
  function queuedTask(claimedWarmNodeId: string | null = null) {
    sqlite
      .prepare(
        `INSERT INTO tasks (id, project_id, user_id, title, status, created_by, created_at, updated_at, claimed_warm_node_id)
      VALUES ('task-1', 'project-1', 'user-1', 'Task', 'queued', 'user-1', '', '', ?)`
      )
      .run(claimedWarmNodeId);
  }
  it.each(['macos', 'linux'] as const)(
    'uses only %s even if the chat slept elsewhere',
    async (requiredOs) => {
      const mac = await joinedMachine(pool, 'darwin');
      const linux = await joinedMachine(pool);
      const target = requiredOs === 'macos' ? mac : linux;
      const other = requiredOs === 'macos' ? linux : mac;
      const options = { requiredOs, sleptIn: { workspaceId: 'ws-old', nodeId: other } };
      const { state, next, error } = await selectNode('project-1', undefined, options);
      expect(error).toBeNull();
      expect(next).toBe('workspace_creation');
      expect(state.stepResults.nodeId).toBe(target);
      expect(await reserve('ws-1', target, state)).toBe(true);
      const pinned = await selectNode('project-1', other, options);
      expect(pinned.error).toMatchObject({ permanent: true });
      expect(pinned.error?.message.toLowerCase()).toContain(requiredOs);
      expect(pinned.state.stepResults.nodeId).toBeNull();
    }
  );

  it('keeps a Mac requirement on a spread plan that still offers a cloud VM', async () => {
    const mac = await joinedMachine(pool, 'darwin');
    await joinedMachine(pool);
    const options = { requiredOs: 'macos', rented: true, spread: true } as const;
    const start = await selectNode('project-1', undefined, options);
    expect(start.state.stepResults.nodeId).toBe(mac);
    expect(start.next).toBe('workspace_creation');
    sqlite.prepare("UPDATE nodes SET health_status = 'unhealthy' WHERE id = ?").run(mac);
    const unavailable = await selectNode('project-1', undefined, options);
    expect(unavailable.next).toBeUndefined();
    expect(unavailable.error).toMatchObject({ permanent: true });
    expect(unavailable.error?.message).toContain('macOS');
    expect(classifyFailure(unavailable.error?.message, 'node_selection').code).toBe('own-machine');
    expect((await selectNode('project-1', undefined, { ...options, requiredOs: 'any' })).next).toBe(
      'node_provisioning'
    );
  });

  it('explains why the only Mac cannot take the run instead of renting Linux', async () => {
    const mac = await joinedMachine(pool, 'darwin');
    await joinedMachine(pool);
    sqlite
      .prepare('UPDATE nodes SET last_metrics = ? WHERE id = ?')
      .run(JSON.stringify({ ...METRICS, memoryPercent: 99 }), mac);
    const { error, next } = await selectNode('project-1', undefined, {
      requiredOs: 'macos',
      rented: true,
    });
    expect(next).toBeUndefined();
    expect(error?.message).toContain('enough free memory');
    expect(error?.message).toContain('macOS');
  });

  it.each(['linux', 'macos'] as const)(
    'requires known registration facts for %s at selection, without breaking unrestricted work',
    async (requiredOs) => {
      const id = await joinedMachine(pool, requiredOs === 'macos' ? 'darwin' : 'linux');
      const { error, next } = await selectNode('project-1', undefined, {
        requiredOs,
        step: async (state, rc) => {
          sqlite
            .prepare("UPDATE machine_enrollments SET facts_json = 'bad' WHERE node_id = ?")
            .run(id);
          await handleNodeSelection(state, rc);
        },
      });
      expect(next).toBeUndefined();
      expect(error?.message.toLowerCase()).toContain(requiredOs);
      expect((await selectNode()).state.stepResults.nodeId).toBe(id);
    }
  );

  it('never rebuilds a damaged reservation without its inherited OS', async () => {
    await joinedMachine(pool, 'darwin');
    await joinedMachine(pool);
    const { error, next } = await selectNode('project-1', undefined, {
      requiredOs: 'macos',
      step: async (state, rc) => {
        state.config.resolvedReservation!.cpuMillis = -1;
        await handleNodeSelection(state, rc);
      },
    });
    expect(next).toBeUndefined();
    expect(error).toMatchObject({
      permanent: true,
      message: expect.stringContaining('reservation'),
    });
  });

  it('releases a stale Mac claim and skips the warm Mac for Linux work', async () => {
    const mac = await joinedMachine(pool, 'darwin');
    const linux = await joinedMachine(pool);
    queuedTask(mac);
    sqlite
      .prepare('UPDATE nodes SET warm_since = ? WHERE id = ?')
      .run(new Date().toISOString(), mac);
    sqlite.prepare("UPDATE nodes SET status = 'stopped' WHERE id = ?").run(linux);
    const tryClaim = vi.fn(async () => ({ claimed: true }));
    const releaseClaim = vi.fn(async () => ({ released: true }));
    env.NODE_LIFECYCLE = {
      idFromName: (id: string) => id,
      get: () => ({ tryClaim, releaseClaim }),
    } as never;
    const { error, next } = await selectNode('project-1', undefined, {
      requiredOs: 'linux',
      rented: true,
    });
    expect(error).toBeNull();
    expect(next).toBe('node_provisioning');
    expect(releaseClaim).toHaveBeenCalledWith('task-1');
    expect(tryClaim).not.toHaveBeenCalled();
    const unrestricted = await selectNode('project-1', undefined, { rented: true });
    expect(unrestricted.state.stepResults.nodeId).toBe(mac);
    expect(tryClaim).toHaveBeenCalledOnce();
  });

  it('refuses cloud provisioning even on direct replay of a stale step', async () => {
    await joinedMachine(pool, 'darwin');
    queuedTask();
    const { next, error } = await selectNode('project-1', undefined, {
      requiredOs: 'macos',
      rented: true,
      step: handleNodeProvisioning,
    });
    expect(next).toBeUndefined();
    expect(error).toMatchObject({ permanent: true, message: expect.stringContaining('macOS') });
  });
});

describe('a run on your own machine', () => {
  // The machine's own tests send this same document, and the web app draws its card from it.
  it('shows the memory each chat uses, as the machine reports it', async () => {
    const nodeId = await joinedMachine({ scope: 'user' });
    await post(`/nodes/${nodeId}/heartbeat`, { ...machineHeartbeat, nodeId }, nodeId);
    const [node] = await drizzle(env.DATABASE, { schema }).select().from(schema.nodes);
    expect(toNodeResponse(node!).lastMetrics).toMatchObject(machineHeartbeat.metrics);
  });

  it('does not count the memory a chat already uses twice when the next chat is placed', async () => {
    const nodeId = await joinedMachine({ scope: 'user' });
    expect(await reserve('WS1', nodeId, (await selectNode()).state)).toBe(true);
    sqlite.exec(
      `UPDATE workspaces SET status = 'running', updated_at = '2026-12-27T11:00:00.000Z'`
    );
    const credits = async () =>
      (await loadActiveWorkspaceReservationUsage(env.DATABASE, [nodeId]))
        .get(nodeId)
        ?.observedMemoryCredits?.map((credit) => credit.memoryMb);
    expect(await credits()).toBeUndefined();
    await post(`/nodes/${nodeId}/heartbeat`, { ...machineHeartbeat, nodeId }, nodeId);
    expect(await credits()).toEqual([1536]);
  });

  it('needs no cloud account and is charged to nobody', async () => {
    await joinedMachine({ scope: 'user' });
    expect(await resolveStart()).toMatchObject({
      credential: null,
      effectiveProvider: null,
      credentialAttributionSource: 'self-hosted',
      quotaCredentialSource: 'self-hosted',
    });
  });

  it('still needs one when no machine joined', async () => {
    expect(await resolveStart()).toMatchObject({ errorKind: 'credentials' });
  });
});

describe('a chat that names no runtime, where instant containers are on', () => {
  const runtime = (userId = 'user-1') =>
    resolveWorkspaceRuntime(
      drizzle(env.DATABASE, { schema }),
      { CF_CONTAINER_ENABLED: 'true' },
      { userId, projectId: 'project-1' }
    );

  it('uses the machine its person added, and an instant container for anyone else', async () => {
    expect((await runtime()).runtime).toBe('cf-container');
    await joinedMachine({ scope: 'user' });
    expect(await runtime()).toMatchObject({ runtime: 'vm', reason: 'registered-machine' });
    expect((await runtime('user-2')).runtime).toBe('cf-container');
  });
});

describe('a pool with only one person’s machine', () => {
  beforeEach(async () => {
    installationPool();
    await joinedMachine({ scope: 'project', projectId: 'project-1' });
  });
  const poolOf = async (userId: string, role?: 'deployment') => {
    const start = await resolveStart(userId, role);
    // An empty cloud pool refuses; its message names the pool that decided.
    return 'error' in start ? start.error : start.capacityPoolSelection?.scope;
  };

  it('decides for that person', async () => {
    expect(await poolOf('user-1')).toBe('project');
  });

  it('leaves the other members of the project on the pool they had', async () => {
    expect(await poolOf('user-2')).toContain('shared compute pool');
  });

  it('leaves app deployments on the pool they had', async () => {
    expect(await poolOf('user-1', 'deployment')).toContain('shared compute pool');
  });
});
