/**
 * From join code to placed chat, through the real route, pool resolution, node selection and final
 * reservation on a real SQLite engine. Only Cloudflare (the tunnel) and the machine are stand-ins.
 */
import { resolveWorkspaceAdmissionPolicy } from '@simple-agent-manager/scheduler-core';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type {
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
  signCurrentNodeCallbackToken: vi.fn(async () => 'token'),
}));

import { handleNodeSelection } from '../../../src/durable-objects/task-runner/node-steps';
import { machinesRoutes } from '../../../src/routes/machines';
import {
  resolveTaskStartCapacityPoolSelection,
  type TaskStartPlacement,
} from '../../../src/services/placement-resolver';
import { reserveWorkspacePlacement } from '../../../src/services/workspace-placement';

const RELEASE = 'release-1';
let sqlite: Database.Database;
let env: Env;
let answers: boolean;

async function post(path: string, body: unknown) {
  const app = new Hono<{ Bindings: Env }>();
  app.onError(handleAppError);
  app.route('/api/machines', machinesRoutes);
  const res = await app.request(
    `/api/machines${path}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    env
  );
  expect(res.status).toBe(201);
  return (await res.json()) as Record<string, string>;
}

/** Joins a machine and gives it the state its first heartbeat leaves behind. */
async function joinedMachine(pool: object): Promise<string> {
  const { code } = await post('', { name: 'Box', pool });
  const facts = {
    hostname: 'b',
    os: 'linux',
    arch: 'amd64',
    vcpu: 4,
    memoryMb: 16384,
    diskGb: 100,
  };
  const { nodeId } = await post('/enroll', { code, installId: crypto.randomUUID(), facts });
  const now = new Date().toISOString();
  sqlite
    .prepare(
      `UPDATE nodes SET status = 'running', health_status = 'healthy', agent_version = ?,
         agent_ready_at = ?, last_heartbeat_at = ?, last_metrics = ?, node_mode = 'shared'
       WHERE id = ?`
    )
    .run(RELEASE, now, now, '{"cpuLoadAvg1":0,"memoryPercent":10,"diskPercent":10}', nodeId!);
  return nodeId!;
}

async function selectNode(projectId = 'project-1', preferredNodeId?: string) {
  const db = drizzle(env.DATABASE, { schema });
  const selection = await resolveTaskStartCapacityPoolSelection(
    db,
    {
      taskId: 'task-1',
      userId: 'user-1',
      projectId,
      workloadRole: 'workspace',
      runtime: { isInstantRuntime: false },
      vmSize: 'medium',
    } as unknown as TaskStartPlacement,
    { env, ensure: false, failOpen: false }
  );
  const state = {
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
      capacityPoolSelection: selection,
      preferredNodeId,
    },
  } as unknown as TaskRunnerState;
  const advanceToStep = vi.fn().mockResolvedValue(undefined);
  const rc = {
    env,
    ctx: { storage: { put: vi.fn(), setAlarm: vi.fn() } },
    assertRecoveryAuthority: vi.fn().mockResolvedValue(undefined),
    updateD1ExecutionStep: vi.fn().mockResolvedValue(undefined),
    advanceToStep,
  } as unknown as TaskRunnerContext;
  const error = await handleNodeSelection(state, rc).then(
    () => null,
    (e: Error & { permanent?: boolean }) => e
  );
  return { state, error, next: advanceToStep.mock.calls[0]?.[1] as string | undefined };
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  sqlite.exec(`
    INSERT INTO users (id, email, name, created_at, updated_at) VALUES ('user-1', 'a@example.com', 'A', 0, 0);
    INSERT INTO projects
      (id, user_id, name, normalized_name, installation_id, repository, created_by, created_at, updated_at)
      VALUES ('project-1', 'user-1', 'P', 'p', 'i', 'o/r', 'user-1', '', ''),
             ('project-2', 'user-1', 'Q', 'q', 'i', 'o/s', 'user-1', '', '');
    INSERT INTO project_members (project_id, user_id, role, status, created_at, updated_at) VALUES
      ('project-1', 'user-1', 'owner', 'active', '', ''),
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

    const reserved = await reserveWorkspacePlacement(
      env.DATABASE,
      {
        id: 'ws-1',
        nodeId: machine,
        projectId: 'project-1',
        userId: 'user-1',
        installationId: 'i',
        name: 'w',
        displayName: 'w',
        normalizedDisplayName: 'w',
        repository: 'o/r',
        branch: 'main',
        vmSize: 'medium',
        vmLocation: 'own-machine',
        workspaceProfile: 'full',
        devcontainerConfigName: null,
        agentProfileHint: null,
        resourceRequirementsJson: null,
        capacityPlacementSnapshot: state.stepResults.capacityPlacementSnapshot ?? null,
        createdAt: new Date().toISOString(),
      },
      resolveWorkspaceAdmissionPolicy({} as never)
    );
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
});
