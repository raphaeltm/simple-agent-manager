/**
 * Round-trip budget for a warm fresh start through the real TaskRunner (rule 60).
 *
 * A chat started on a running, ready VM node goes node_selection → workspace_creation →
 * workspace_dispatch → workspace_ready → agent_session → running. Every step is the real step
 * handler against real D1 and real Durable Objects; only the VM agent and GitHub are fetch
 * doubles. Each D1 statement or batch, Durable Object RPC and fetch is one round trip, and on
 * production D1 each costs ~150 ms regardless of the SQL. Every trip waits a simulated latency,
 * so the test measures the round trips a phase waits for in sequence: concurrent trips count
 * once. The start path had no budget; this test fails when a phase grows past its own.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  StartTaskInput,
  TaskRunner,
  TaskRunnerState,
} from '../../src/durable-objects/task-runner';
import { encrypt } from '../../src/services/encryption';
import { getNodeBackendBaseUrl } from '../../src/services/node-agent-readiness';
import { projectStub, testEnv } from './helpers/agent-message-channels';
import { type RoundTrip, RoundTripCounter } from './helpers/round-trip-counter';
import { seedInstallation, seedNode, seedProject, seedTask, seedUser } from './helpers/seed-d1';

const REQUIRED_VERSION = 'vm-agent-round-trip-build';
const passthroughFetch = globalThis.fetch.bind(globalThis);

afterEach(() => {
  if (vi.isMockFunction(globalThis.fetch)) vi.mocked(globalThis.fetch).mockRestore();
});

type Fixture = {
  taskId: string;
  nodeId: string;
  stub: DurableObjectStub<TaskRunner>;
};

/** A chat start on the user's running, agent-ready VM node, on a fresh output branch. */
async function warmFreshStart(): Promise<Fixture> {
  const suffix = crypto.randomUUID();
  const userId = `rt-user-${suffix}`;
  const projectId = `rt-project-${suffix}`;
  const installationId = `rt-installation-${suffix}`;
  const nodeId = `rt-node-${suffix}`;
  const taskId = `rt-task-${suffix}`;
  const branch = `sam/round-trips-${suffix.slice(0, 8)}`;
  await seedUser(userId);
  await env.DATABASE.prepare("UPDATE users SET status = 'active' WHERE id = ?").bind(userId).run();
  await seedInstallation(installationId, userId);
  await seedProject(projectId, userId, installationId);
  const token = await encrypt('round-trip-test-cloud-token', env.ENCRYPTION_KEY);
  await env.DATABASE.prepare(
    `INSERT INTO credentials
       (id, user_id, provider, credential_type, credential_kind, is_active, encrypted_token, iv, created_at, updated_at)
     VALUES (?, ?, 'hetzner', 'cloud-provider', 'api-key', 1, ?, ?, datetime('now'), datetime('now'))`
  )
    .bind(`rt-credential-${suffix}`, userId, token.ciphertext, token.iv)
    .run();
  const now = new Date().toISOString();
  await seedNode(nodeId, userId, { status: 'running', vmSize: 'small', lastHeartbeatAt: now });
  await env.DATABASE.prepare(
    `UPDATE nodes SET runtime = 'vm', node_role = 'workspace', cloud_provider = 'hetzner',
       provider_instance_id = ?, provider_instance_type = 'cx23',
       provider_instance_vcpu_count = 2, provider_instance_memory_mb = 4096,
       provider_instance_disk_gb = 40, observed_hardware_source = 'observed',
       observed_provider_instance_type = 'cx23', observed_provider_instance_vcpu_count = 2,
       observed_provider_instance_memory_mb = 4096, observed_provider_instance_disk_gb = 40,
       agent_version = ?, agent_ready_at = ?, last_metrics = ? WHERE id = ?`
  )
    .bind(
      `server-${suffix}`,
      REQUIRED_VERSION,
      now,
      JSON.stringify({ version: 1, cpuLoadAvg1: 0, memoryPercent: 15, diskPercent: 20 }),
      nodeId
    )
    .run();
  const project = projectStub(projectId);
  await project.ensureProjectId(projectId);
  const chatSessionId = await project.createSession(null, 'Round trips', taskId, userId);
  await seedTask(taskId, projectId, userId, { status: 'queued', chatSessionId, taskMode: 'task' });

  const input: StartTaskInput = {
    taskId,
    projectId,
    userId,
    config: {
      vmSize: 'small',
      vmLocation: 'nbg1',
      branch,
      defaultBranch: 'main',
      preferredNodeId: null,
      userName: 'Round trip test',
      userEmail: 'round-trips@test.com',
      githubId: null,
      taskTitle: 'Count the round trips',
      taskDescription: 'Count the round trips of a warm start',
      repository: `test-org/${projectId}`,
      installationId,
      outputBranch: branch,
      projectDefaultVmSize: null,
      chatSessionId,
      agentType: 'claude-code',
      workspaceProfile: 'lightweight',
      devcontainerConfigName: null,
      cloudProvider: null,
      credentialAttributionUserId: userId,
      credentialAttributionProjectId: null,
      credentialAttributionSource: 'user',
      taskMode: 'task',
      model: null,
      effort: null,
      permissionMode: null,
      opencodeProvider: null,
      opencodeBaseUrl: null,
      systemPromptAppend: null,
      attachments: null,
      resolvedReservation: {
        cpuMillis: 500,
        memoryMb: 512,
        diskMb: 1024,
        exclusiveNode: false,
        source: 'task',
        sourceId: taskId,
        version: 1,
      },
    },
  };
  const stub = env.TASK_RUNNER.get(
    env.TASK_RUNNER.idFromName(taskId)
  ) as DurableObjectStub<TaskRunner>;
  await runInDurableObject(stub, async (instance) => {
    instance.env = { ...instance.env, VM_AGENT_REQUIRED_VERSION: REQUIRED_VERSION };
    await instance.start(input);
    await instance.ctx.storage.deleteAlarm();
  });
  return { taskId, nodeId, stub };
}

/** The VM agent and GitHub. Every other fetch passes through. */
function installRemotes(counter: RoundTripCounter, nodeId: string): void {
  const vmBase = getNodeBackendBaseUrl(nodeId, testEnv);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    if (request.url.startsWith(vmBase)) {
      return counter.track('fetch', `vm ${request.method} ${url.pathname}`, () => {
        const text = typeof init?.body === 'string' ? init.body : '';
        const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        if (url.pathname === '/workspaces' && request.method === 'POST') {
          return Response.json(
            { workspaceId: body.workspaceId, status: 'creating' },
            { status: 202 }
          );
        }
        return Response.json({ ok: true, status: 'running' });
      });
    }
    if (url.hostname === 'api.github.com') {
      return counter.track('fetch', `github ${request.method} ${url.pathname}`, () => {
        if (url.pathname.endsWith('/access_tokens')) {
          return Response.json({ token: 'ghs_test', expires_at: '2099-01-01T00:00:00Z' });
        }
        if (/\/git\/ref\/heads\/main$/.test(url.pathname)) {
          return Response.json({ ref: 'refs/heads/main', object: { sha: 'a'.repeat(40) } });
        }
        if (/\/git\/ref\/heads\//.test(url.pathname)) {
          return Response.json({ message: 'Not Found' }, { status: 404 });
        }
        if (url.pathname.endsWith('/git/refs') && request.method === 'POST') {
          return Response.json({ ref: 'refs/heads/new' }, { status: 201 });
        }
        return Response.json({ default_branch: 'main' });
      });
    }
    return passthroughFetch(input, init);
  });
}

/** Simulated network latency per round trip; large enough to dwarf local Miniflare work. */
const LATENCY_MS = 40;

/**
 * Drive the start to `running` through the runtime's own alarms, which never run
 * concurrently for one object, signalling workspace readiness the way the callback route
 * does. Each alarm's critical-path trips are attributed to the step it started in.
 */
async function runWarmStart(
  f: Fixture
): Promise<{ counter: RoundTripCounter; phases: Map<string, RoundTrip[]> }> {
  const counter = new RoundTripCounter(LATENCY_MS);
  installRemotes(counter, f.nodeId);
  const phases = new Map<string, RoundTrip[]>();
  await runInDurableObject(f.stub, async (instance) => {
    instance.env = counter.wrapEnv(instance.env);
    const original = instance.alarm.bind(instance);
    instance.alarm = async (...args: Parameters<typeof original>) => {
      const before = await instance.ctx.storage.get<TaskRunnerState>('state');
      const from = counter.trips.length;
      try {
        await original(...args);
      } finally {
        const step = before?.currentStep ?? 'unknown';
        phases.set(step, [...(phases.get(step) ?? []), ...counter.criticalSince(from)]);
      }
    };
    await instance.ctx.storage.setAlarm(Date.now());
  });
  for (let i = 0; i < 40; i++) {
    await runDurableObjectAlarm(f.stub);
    const state = await runInDurableObject(f.stub, (instance) =>
      instance.ctx.storage.get<TaskRunnerState>('state')
    );
    if (!state) throw new Error('TaskRunner state missing');
    if (state.currentStep === 'running') return { counter, phases };
    if (state.completed) throw new Error(`Start failed: ${JSON.stringify(state)}`);
    if (state.currentStep === 'workspace_ready' && !state.workspaceReadyReceived) {
      await f.stub.advanceWorkspaceReady('running', null, state.stepResults.workspaceId!);
    }
  }
  throw new Error('Warm start never reached running');
}

function describeTrips(trips: RoundTrip[]): string {
  const origin = trips[0]?.startedAt ?? 0;
  return trips
    .map(
      (trip, index) =>
        `${index + 1}. +${trip.startedAt - origin}ms..${(trip.endedAt ?? trip.startedAt) - origin}ms [${trip.kind}] ${trip.detail}`
    )
    .join('\n');
}

/**
 * Serial round trips each phase may wait for on a warm fresh start (rule 60). Measured with
 * this harness on 2026-12-27: before the start-path work the phases waited for 14, 30, 11, 3
 * and 35 (93); the budget is the measured value after it, so any added serial round trip on
 * the start path fails here and must be justified. node_selection includes the one
 * `platform_settings` read the per-isolate settings cache makes on its first use.
 */
const SERIAL_BUDGET: Record<string, number> = {
  node_selection: 11,
  workspace_creation: 17,
  workspace_dispatch: 9,
  workspace_ready: 3,
  agent_session: 21,
};

describe('TaskRunner warm fresh start round trips', () => {
  it('stays inside the per-phase serial round-trip budget', async () => {
    const f = await warmFreshStart();
    const { counter, phases } = await runWarmStart(f);
    const measured = Object.fromEntries(
      [...phases.entries()].map(([step, trips]) => [step, counter.serialDepth(trips)])
    );
    const report = [...phases.entries()]
      .map(
        ([step, trips]) =>
          `## ${step}: ${trips.length} trips, serial ${measured[step]}\n${describeTrips(trips)}`
      )
      .join('\n\n');
    expect(Object.keys(measured).sort()).toEqual(Object.keys(SERIAL_BUDGET).sort());
    for (const [step, budget] of Object.entries(SERIAL_BUDGET)) {
      expect({ step, serial: measured[step] }, report).toEqual({
        step,
        serial: Math.min(measured[step] ?? Infinity, budget),
      });
    }
  });
});
