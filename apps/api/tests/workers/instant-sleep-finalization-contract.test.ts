/** Real D1/ProjectData writers; only the physical Container boundary is substituted. */
import { env, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { describe, expect, it } from 'vitest';

import * as schema from '../../src/db/schema';
import { VmAgentContainer } from '../../src/durable-objects/vm-agent-container';
import {
  persistRuntimeRecovered,
  persistRuntimeRecovering,
} from '../../src/durable-objects/vm-agent-container-recovery';
import type { Env } from '../../src/env';
import { startComputeTracking } from '../../src/services/compute-usage';
import { commitContainerWake } from '../../src/services/container-wake-commit';
import * as projectData from '../../src/services/project-data';
import {
  completeSleepTeardown,
  finishAlreadySleeping,
  finishSleepCleanup,
  loadSleepWorkspace,
} from '../../src/services/session-sleep-teardown';
import { ensureSessionSnapshotForSleep } from '../../src/services/session-snapshots';
import {
  seedAgentSession,
  seedInstallation,
  seedNode,
  seedProject,
  seedTask,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';
import type { VmAgentContainerTestDouble } from './support/vm-agent-container-double';
const bindings = {
  ...env,
  CF_CONTAINER_ENABLED: 'true',
  TASK_RUN_CLEANUP_DELAY_MS: '0',
} as unknown as Env;
const db = drizzle(env.DATABASE, { schema });
async function fixture(startup = false) {
  const suffix = crypto.randomUUID();
  const user = `user-${suffix}`,
    project = `project-${suffix}`,
    node = `node-${suffix}`;
  const workspace = `workspace-${suffix}`,
    task = `task-${suffix}`,
    agent = `agent-${suffix}`;
  const incarnation = `incarnation-${suffix}`,
    claim = `claim-${suffix}`,
    generation = `generation-${suffix}`;
  await seedUser(user);
  await seedInstallation(`installation-${suffix}`, user);
  await seedProject(project, user, `installation-${suffix}`);
  await seedNode(node, user, { status: 'running' });
  await env.DATABASE.prepare(
    "UPDATE nodes SET runtime='cf-container', runtime_incarnation_id=? WHERE id=?"
  )
    .bind(incarnation, node)
    .run();
  const chat = await projectData.createSession(
    bindings,
    project,
    workspace,
    'Finalization contract',
    task,
    user
  );
  await seedWorkspace(workspace, node, user, {
    projectId: project,
    chatSessionId: chat,
    status: 'running',
  });
  await seedTask(task, project, user, {
    status: 'failed',
    taskMode: 'conversation',
    workspaceId: workspace,
  });
  await env.DATABASE.prepare('UPDATE tasks SET chat_session_id=? WHERE id=?')
    .bind(chat, task)
    .run();
  await seedAgentSession(agent, workspace, user, { status: 'running', agentType: 'openai-codex' });
  await ensureSessionSnapshotForSleep(db, bindings, {
    projectId: project,
    chatSessionId: chat,
    workspaceId: workspace,
    nodeId: node,
    userId: user,
    agentSessionId: agent,
    runtime: 'cf-container',
  });
  const intent = {
    version: 1,
    taskId: task,
    workspaceId: workspace,
    nodeId: node,
    userId: user,
    projectId: project,
    chatSessionId: chat,
    agentSessionId: agent,
    nodeRuntimeIncarnationId: incarnation,
    workspaceGeneration: '',
  };
  await db
    .update(schema.sessionSnapshots)
    .set({
      status: 'available',
      degradation: 'none',
      snapshotGeneration: generation,
      sleepStatus: 'stopping',
      sleepClaimId: claim,
      sleepAfter: null,
      manifestJson: JSON.stringify({ workspaceMutationFenceId: `fence-${suffix}` }),
      homeR2Key: `snapshot/${suffix}/home.tar`,
      homeSha256: 'a'.repeat(64),
      startupFailureIntentJson: startup ? JSON.stringify(intent) : null,
    })
    .where(eq(schema.sessionSnapshots.chatSessionId, chat));
  const snapshot = await db
    .select()
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.chatSessionId, chat))
    .get();
  expect(snapshot).toBeDefined();
  const capturedWorkspace = await loadSleepWorkspace(bindings, workspace, user);
  const recoveryTarget = {
    nodeId: node,
    workspaceId: workspace,
    userId: user,
    projectId: project,
    chatSessionId: chat,
    agentSessionId: agent,
    runtimeIncarnationId: incarnation,
  };
  return {
    user,
    project,
    node,
    workspace,
    task,
    agent,
    chat,
    claim,
    generation,
    incarnation,
    intent,
    snapshot: snapshot!,
    capturedWorkspace,
    recoveryTarget,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function mirrors(f: Fixture) {
  return {
    accounting: (
      await env.DATABASE.prepare('SELECT * FROM compute_usage WHERE workspace_id=?')
        .bind(f.workspace)
        .all()
    ).results,
    node: await env.DATABASE.prepare('SELECT * FROM nodes WHERE id=?').bind(f.node).first(),
    workspace: await env.DATABASE.prepare('SELECT * FROM workspaces WHERE id=?')
      .bind(f.workspace)
      .first(),
    agent: await env.DATABASE.prepare('SELECT * FROM agent_sessions WHERE id=?')
      .bind(f.agent)
      .first(),
    task: await env.DATABASE.prepare('SELECT * FROM tasks WHERE id=?').bind(f.task).first(),
    snapshot: await env.DATABASE.prepare('SELECT * FROM session_snapshots WHERE chat_session_id=?')
      .bind(f.chat)
      .first(),
  };
}
/** Hold the production teardown between its physical stop RPC and final D1 batch. */
async function stoppedBarrier(f: Fixture) {
  await startComputeTracking(db, {
    userId: f.user,
    workspaceId: f.workspace,
    nodeId: f.node,
    vmSize: 'cf-container',
    cloudProvider: 'cloudflare',
    providerInstanceVcpuCount: 1,
  });
  let signalStopped!: () => void, release!: () => void;
  const stopped = new Promise<void>((resolve) => {
    signalStopped = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let stopCalls = 0;
  const testBindings = {
    ...bindings,
    VM_AGENT_CONTAINER: {
      idFromName: bindings.VM_AGENT_CONTAINER!.idFromName.bind(bindings.VM_AGENT_CONTAINER),
      get: () => ({
        sleepForUser: async () => {
          stopCalls++;
          signalStopped();
          await barrier;
        },
      }),
    },
  } as unknown as Env;
  const result = completeSleepTeardown(
    testBindings,
    f.capturedWorkspace,
    { id: f.agent },
    f.claim,
    f.snapshot,
    { requirement: 'required' }
  );
  const outcome = result.then(
    () => null,
    (error: unknown) => error
  );
  return { stopped, release, outcome, stopCalls: () => stopCalls };
}
describe('Instant finalization writer contract', () => {
  it('closes source accounting in the successful finalization transaction', async () => {
    const f = await fixture();
    const barrier = await stoppedBarrier(f);
    await barrier.stopped;
    try {
      const live = await mirrors(f);
      expect(live.accounting).toMatchObject([{ ended_at: null }]);
      barrier.release();
      expect(await barrier.outcome).toBeNull();
      const final = await mirrors(f);
      // The same transaction retires the slept runtime's callback generations, on workerd D1.
      expect(final.node?.callback_generation).toEqual(expect.any(String));
      expect(final.node?.callback_generation).not.toBe(live.node?.callback_generation);
      expect(final.workspace?.callback_generation).toBe(final.node?.callback_generation);
      expect(final.workspace?.callback_generation).not.toBe(live.workspace?.callback_generation);
      expect(final.accounting).toMatchObject([{ ended_at: expect.any(String) }]);
      expect(final.workspace).toMatchObject({ status: 'sleeping' });
      expect(final.node).toMatchObject({ status: 'sleeping' });
      expect(final.snapshot).toMatchObject({
        sleep_status: 'sleeping',
        sleeping_at: expect.any(String),
      });
      expect(barrier.stopCalls()).toBe(1);
    } finally {
      barrier.release();
      await barrier.outcome;
    }
  });
  it('does not overwrite a successor rotated and committed by real recovery writers', async () => {
    const f = await fixture();
    const barrier = await stoppedBarrier(f);
    await barrier.stopped;
    try {
      const successor = await persistRuntimeRecovering(bindings, f.recoveryTarget);
      expect(successor).not.toBeNull();
      expect(successor?.runtimeIncarnationId).not.toBe(f.incarnation);
      expect(await persistRuntimeRecovered(bindings, successor!, 'none')).toBe(true);
      const before = await mirrors(f);
      barrier.release();
      expect(await barrier.outcome).toMatchObject({ name: 'SessionSleepRuntimeChangedError' });
      expect(await mirrors(f)).toEqual(before);
      expect(before.workspace).toMatchObject({ status: 'running' });
      expect(before.node).toMatchObject({ status: 'running' });
      expect(before.snapshot).toMatchObject({ snapshot_generation: f.generation });
      expect(barrier.stopCalls()).toBe(1);
    } finally {
      barrier.release();
      await barrier.outcome;
    }
  });
  it.each([
    ['claim', false],
    ['generation', false],
    ['claim', true],
    ['generation', true],
  ] as const)(
    'rejects %s takeover after stop, already sleeping=%s, without changing any mirror',
    async (change, alreadySleeping) => {
      const f = await fixture();
      const barrier = await stoppedBarrier(f);
      await barrier.stopped;
      try {
        await db
          .update(schema.sessionSnapshots)
          .set(
            change === 'claim'
              ? { sleepClaimId: `new-${f.claim}` }
              : { snapshotGeneration: `new-${f.generation}` }
          )
          .where(eq(schema.sessionSnapshots.chatSessionId, f.chat));
        if (alreadySleeping)
          await env.DATABASE.prepare("UPDATE workspaces SET status='sleeping' WHERE id=?")
            .bind(f.workspace)
            .run();
        const before = await mirrors(f);
        barrier.release();
        expect(await barrier.outcome).toMatchObject({ name: 'SessionSleepRuntimeChangedError' });
        expect(await mirrors(f)).toEqual(before);
        expect(barrier.stopCalls()).toBe(1);
      } finally {
        barrier.release();
        await barrier.outcome;
      }
    }
  );
  it('refuses exact startup stopping ownership atomically, without a retry deadline', async () => {
    const f = await fixture(true);
    const before = await mirrors(f);
    expect(await persistRuntimeRecovering(bindings, f.recoveryTarget)).toBeNull();
    expect(await mirrors(f)).toEqual(before);
  });
  it.each(['scheduled', 'preparing', 'sleeping'] as const)(
    'allows recovery outside stopping: %s',
    async (phase) => {
      const f = await fixture(true);
      await db
        .update(schema.sessionSnapshots)
        .set({ sleepStatus: phase })
        .where(eq(schema.sessionSnapshots.chatSessionId, f.chat));
      const successor = await persistRuntimeRecovering(bindings, f.recoveryTarget);
      expect(successor).not.toBeNull();
      expect(successor?.runtimeIncarnationId).not.toBe(f.incarnation);
      expect((await mirrors(f)).workspace).toMatchObject({ status: 'recovery' });
    }
  );
  it.each([
    'workspaceId',
    'nodeId',
    'userId',
    'projectId',
    'chatSessionId',
    'agentSessionId',
    'nodeRuntimeIncarnationId',
    'workspaceGeneration',
  ] as const)('does not block a live runtime with a foreign grant: %s', async (field) => {
    const f = await fixture(true);
    await db
      .update(schema.sessionSnapshots)
      .set({
        startupFailureIntentJson: JSON.stringify({ ...f.intent, [field]: `foreign-${field}` }),
      })
      .where(eq(schema.sessionSnapshots.chatSessionId, f.chat));
    const successor = await persistRuntimeRecovering(bindings, f.recoveryTarget);
    expect(successor).not.toBeNull();
    expect(successor?.runtimeIncarnationId).not.toBe(f.incarnation);
    expect((await mirrors(f)).workspace).toMatchObject({ status: 'recovery' });
  });
});

describe('Instant recovery method admission', () => {
  it.each(['resumeRuntime', 'markRequestInterrupted'] as const)(
    'does not rotate or launch through %s during startup finalization',
    async (entry) => {
      const f = await fixture(true);
      const before = await mirrors(f);
      const stub = bindings.VM_AGENT_CONTAINER!.get(
        bindings.VM_AGENT_CONTAINER!.idFromName(f.node.toLowerCase())
      ) as unknown as DurableObjectStub<VmAgentContainerTestDouble>;
      await runInDurableObject(stub, async (instance) => {
        let launches = 0;
        await instance.ctx.storage.put('lifecycleStatus', 'sleeping');
        await instance.ctx.storage.put('launchConfig', {
          nodeId: f.node,
          workspaceId: f.workspace,
          projectId: f.project,
          chatSessionId: f.chat,
          repository: '',
          branch: 'main',
          workspaceDir: '/workspace',
          controlPlaneUrl: `https://api.${bindings.BASE_DOMAIN}`,
          vmAgentPort: 8080,
        });
        // The real lifecycle methods own admission. The Workers pool has no physical Container service.
        const runtime = Object.assign(Object.create(VmAgentContainer.prototype), {
          env: bindings,
          ctx: instance.ctx,
          lifecycleChain: Promise.resolve(),
          wakeChain: Promise.resolve(),
          clearKeepaliveSchedule: async () => {},
          startRuntime: async () => {
            launches++;
            throw new Error('Unexpected physical launch');
          },
        }) as VmAgentContainer;
        const result =
          entry === 'resumeRuntime'
            ? await runtime.resumeRuntime(f.agent)
            : await runtime.markRequestInterrupted({
                method: 'GET',
                errorName: 'transport_interrupted',
              });
        expect(result.ok).toBe(false);
        expect(launches).toBe(0);
        expect(await instance.ctx.storage.get('runtimeRecovery')).toBeUndefined();
        expect(await instance.ctx.storage.get('lifecycleStatus')).toBe('sleeping');
      });
      expect(await mirrors(f)).toEqual(before);
    }
  );
});

describe('Instant delayed sleep cleanup', () => {
  it.each(['finishSleepCleanup', 'finishAlreadySleeping'] as const)(
    'preserves successor chat, ACP and accounting through delayed %s',
    async (entry) => {
      const f = await fixture();
      await projectData.createAcpSession(
        bindings,
        f.project,
        f.chat,
        'Initial task',
        'openai-codex',
        null,
        0,
        f.agent
      );
      await projectData.transitionAcpSession(bindings, f.project, f.agent, 'assigned', {
        actorType: 'system',
        workspaceId: f.workspace,
        nodeId: f.node,
      });
      await projectData.transitionAcpSession(bindings, f.project, f.agent, 'running', {
        actorType: 'system',
        acpSdkSessionId: f.agent,
      });
      await projectData.sleepSession(bindings, f.project, f.chat);
      await env.DATABASE.prepare("UPDATE workspaces SET status='sleeping' WHERE id=?")
        .bind(f.workspace)
        .run();
      await db
        .update(schema.sessionSnapshots)
        .set({ sleepStatus: 'sleeping', sleepingAt: new Date().toISOString(), sleepClaimId: null })
        .where(eq(schema.sessionSnapshots.chatSessionId, f.chat));
      const oldWorkspace = await loadSleepWorkspace(bindings, f.workspace, f.user);
      const oldSnapshot = await db
        .select()
        .from(schema.sessionSnapshots)
        .where(eq(schema.sessionSnapshots.chatSessionId, f.chat))
        .get();
      expect(oldSnapshot).toBeDefined();
      const successor = await persistRuntimeRecovering(bindings, f.recoveryTarget);
      expect(successor).not.toBeNull();
      expect(await persistRuntimeRecovered(bindings, successor!, 'none')).toBe(true);
      expect(
        await commitContainerWake(bindings, {
          projectId: f.project,
          chatSessionId: f.chat,
          workspaceId: f.workspace,
        })
      ).toBeNull();
      await startComputeTracking(db, {
        userId: f.user,
        workspaceId: f.workspace,
        nodeId: f.node,
        vmSize: 'cf-container',
        cloudProvider: 'cloudflare',
        providerInstanceVcpuCount: 1,
      });
      const before = await mirrors(f);
      const accountingBefore = await env.DATABASE.prepare(
        'SELECT * FROM compute_usage WHERE workspace_id=?'
      )
        .bind(f.workspace)
        .all();
      expect(accountingBefore.results).toHaveLength(1);
      expect(accountingBefore.results[0]).toMatchObject({ ended_at: null });
      const chatBefore = await projectData.getSession(bindings, f.project, f.chat);
      const acpBefore = await projectData.getAcpSession(bindings, f.project, f.agent);
      expect(chatBefore?.status).toBe('active');
      expect(acpBefore?.status).toBe('running');
      if (entry === 'finishSleepCleanup') {
        await finishSleepCleanup(
          db,
          bindings,
          oldWorkspace,
          { id: f.agent },
          oldSnapshot!,
          'Delayed old sleep'
        );
      } else {
        expect(await finishAlreadySleeping(db, bindings, oldWorkspace, oldSnapshot!)).toMatchObject(
          { status: 'sleeping' }
        );
      }
      expect(await mirrors(f)).toEqual(before);
      expect((await projectData.getSession(bindings, f.project, f.chat))?.status).toBe('active');
      expect((await projectData.getAcpSession(bindings, f.project, f.agent))?.status).toBe(
        'running'
      );
      expect(
        (
          await env.DATABASE.prepare('SELECT * FROM compute_usage WHERE workspace_id=?')
            .bind(f.workspace)
            .all()
        ).results
      ).toEqual(accountingBefore.results);
    }
  );
});
