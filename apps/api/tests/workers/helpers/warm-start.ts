/**
 * A warm fresh TaskRunner start, driven through the real step handlers on real D1 and real
 * Durable Objects. Only the VM agent and GitHub are fetch doubles. Shared by the start-path
 * round-trip budget and the start-path ordering tests.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { vi } from 'vitest';

import type {
  StartTaskInput,
  TaskRunner,
  TaskRunnerState,
} from '../../../src/durable-objects/task-runner';
import { encrypt } from '../../../src/services/encryption';
import { getNodeBackendBaseUrl } from '../../../src/services/node-agent-readiness';
import { projectStub, testEnv } from './agent-message-channels';
import { type RoundTrip, RoundTripCounter } from './round-trip-counter';
import { seedInstallation, seedNode, seedProject, seedTask, seedUser } from './seed-d1';

const REQUIRED_VERSION = 'vm-agent-round-trip-build';
export const passthroughFetch = globalThis.fetch.bind(globalThis);

export type Fixture = {
  taskId: string;
  nodeId: string;
  projectId: string;
  chatSessionId: string;
  branch: string;
  stub: DurableObjectStub<TaskRunner>;
};

/** A chat start on the user's running, agent-ready VM node, on a fresh output branch. */
export async function warmFreshStart(): Promise<Fixture> {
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
    instance.env = {
      ...instance.env,
      VM_AGENT_REQUIRED_VERSION: REQUIRED_VERSION,
      // A configured GitHub App, as production has, so the output-branch ensure reaches its
      // GitHub write. Any RSA key signs the app JWT; GitHub itself is a fetch double.
      GITHUB_APP_ID: '424242',
      GITHUB_APP_PRIVATE_KEY: instance.env.JWT_PRIVATE_KEY,
    };
    await instance.start(input);
    await instance.ctx.storage.deleteAlarm();
  });
  return { taskId, nodeId, projectId, chatSessionId, branch, stub };
}

/**
 * The VM agent and GitHub. Every other fetch passes through, unless `offline`: then every other
 * host is refused with a 403, so a start that falls back to provisioning a new node makes no
 * real network call (cloud provider, Cloudflare API).
 */
export function installRemotes(
  counter: RoundTripCounter,
  nodeId: string,
  options: { offline?: boolean } = {}
): void {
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
        // The task's output branch is new, so its lookup (`/branches/<name>`) and any
        // other non-base ref report absent and the ensure creates it.
        if (/\/git\/ref\/heads\//.test(url.pathname) || /\/branches\/.+/.test(url.pathname)) {
          return Response.json({ message: 'Not Found' }, { status: 404 });
        }
        if (url.pathname.endsWith('/git/refs') && request.method === 'POST') {
          return Response.json({ ref: 'refs/heads/new' }, { status: 201 });
        }
        return Response.json({ default_branch: 'main' });
      });
    }
    if (options.offline) {
      return Response.json({ error: 'offline test: no real network' }, { status: 403 });
    }
    return passthroughFetch(input, init);
  });
}

/** Simulated network latency per round trip; large enough to dwarf local Miniflare work. */
export const LATENCY_MS = 40;

/**
 * Drive the start to `running` through the runtime's own alarms, which never run
 * concurrently for one object, signalling workspace readiness the way the callback route
 * does. Each alarm's critical-path trips are attributed to the step it started in.
 */
export async function runWarmStart(
  f: Fixture,
  options: { offline?: boolean } = {}
): Promise<{ counter: RoundTripCounter; phases: Map<string, RoundTrip[]> }> {
  const counter = new RoundTripCounter(LATENCY_MS);
  installRemotes(counter, f.nodeId, options);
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

export function describeTrips(trips: RoundTrip[]): string {
  const origin = trips[0]?.startedAt ?? 0;
  return trips
    .map(
      (trip, index) =>
        `${index + 1}. +${trip.startedAt - origin}ms..${(trip.endedAt ?? trip.startedAt) - origin}ms [${trip.kind}] ${trip.detail}`
    )
    .join('\n');
}

/**
 * Run `action` immediately before the first D1 statement (or batch) whose SQL matches
 * `pattern`, inside the runner's own environment. Lets a test land a competing write at the
 * exact point a compare-and-set or check reads it, through the real step handler.
 */
export async function interceptBeforeStatement(
  f: Fixture,
  pattern: RegExp,
  action: () => Promise<unknown>
): Promise<{ fired: () => boolean }> {
  let fired = false;
  const sqlOf = new WeakMap<object, string>();
  const rawOf = new WeakMap<object, D1PreparedStatement>();
  const maybeFire = async (sql: string) => {
    if (fired || !pattern.test(sql)) return;
    fired = true;
    await action();
  };
  await runInDurableObject(f.stub, (instance) => {
    const db = instance.env.DATABASE;
    const wrapStatement = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
      const proxy = new Proxy(statement, {
        get: (target, property) => {
          const value = Reflect.get(target, property, target);
          if (property === 'bind') {
            return (...args: unknown[]) => wrapStatement(target.bind(...args), sql);
          }
          if (
            property === 'first' ||
            property === 'run' ||
            property === 'all' ||
            property === 'raw'
          ) {
            return async (...args: unknown[]) => {
              await maybeFire(sql);
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      sqlOf.set(proxy, sql);
      rawOf.set(proxy, statement);
      return proxy;
    };
    const wrapped = new Proxy(db, {
      get: (target, property) => {
        if (property === 'prepare') {
          return (sql: string) => wrapStatement(target.prepare(sql), sql);
        }
        if (property === 'batch') {
          return async (statements: D1PreparedStatement[]) => {
            await maybeFire(statements.map((s) => sqlOf.get(s) ?? '').join(' ; '));
            return target.batch(statements.map((s) => rawOf.get(s) ?? s));
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    instance.env = { ...instance.env, DATABASE: wrapped };
  });
  return { fired: () => fired };
}
