import { resolveDurableExecutionConfig } from '@simple-agent-manager/project-data/internal/do/durable-execution-config';
import type { ProjectData } from '@simple-agent-manager/project-data/internal/do/index';
import { claimDuePromptDeliveries } from '@simple-agent-manager/project-data/internal/do/prompt-delivery';
import { runPromptDeliveryClaim } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-runner';
/** Runtime -> real callback route -> terminal cleanup -> exact container deletion.
 * The Go counterpart drives authenticated /start against an ACP peer that rejects
 * session/new; this suite consumes its pinned wire outcome without pre-writing
 * a failed task, stopped chat, error agent or deletion proof.
 */
import { sessionSleepRuntimeIsCurrent } from '@simple-agent-manager/project-data/internal/do/session-sleep-runtime-guard';
import { DEFAULT_WORKSPACE_DELETION_MAX_RESIDENCE_MS } from '@simple-agent-manager/shared';
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { NodeLifecycle } from '../../src/durable-objects/node-lifecycle';
import type { PendingWorkspaceDeletion } from '../../src/durable-objects/node-lifecycle-workspace-deletion-support';
import type { NotificationService } from '../../src/durable-objects/notification';
import {
  persistRuntimeRecovered,
  persistRuntimeRecovering,
} from '../../src/durable-objects/vm-agent-container-recovery';
import { STARTUP_SLEEP_STOP_KEY } from '../../src/durable-objects/vm-agent-container-startup-sleep';
import type { Env } from '../../src/env';
import { ulid } from '../../src/lib/ulid';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { requireApproved, requireAuth } from '../../src/middleware/auth';
import { chatRoutes } from '../../src/routes/chat';
import { agentActivityCallbackRoute } from '../../src/routes/projects/agent-activity-callback';
import { taskCallbackRoute } from '../../src/routes/tasks/callback';
import { agentSessionRoutes } from '../../src/routes/workspaces/agent-sessions';
import { lifecycleRoutes } from '../../src/routes/workspaces/lifecycle';
import { sessionSnapshotRoutes } from '../../src/routes/workspaces/session-snapshots';
import { runSessionSleepSweep } from '../../src/scheduled/session-sleep';
import { commitContainerWake } from '../../src/services/container-wake-commit';
import { fileTaskFailure } from '../../src/services/inbox/system-errors';
import { signCallbackToken } from '../../src/services/jwt';
import * as projectData from '../../src/services/project-data';
import {
  cancelScheduledSessionSleep,
  ensureSessionSnapshotForSleep,
  prepareSessionSnapshot,
  scheduleSessionSnapshotSleep,
} from '../../src/services/session-snapshots';
import { DefaultVmPromptDeliveryAdapter } from '../../src/services/vm-prompt-delivery-adapter';
import {
  seedAgentSession,
  seedInstallation,
  seedNode,
  seedProject,
  seedSignedInUser,
  seedTask,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';
import { probeStartupSleepPortProxy } from './support/startup-sleep-port-proxy';
import type { VmAgentContainerTestDouble } from './support/vm-agent-container-double';

const testEnv = {
  ...env,
  CF_CONTAINER_ENABLED: 'true',
  TASK_RUN_CLEANUP_DELAY_MS: '0',
  SESSION_SLEEP_AFTER_MS: '1',
} as unknown as Env;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function startFixture(olderSibling = false, delegatedCreator = false) {
  const suffix = crypto.randomUUID();
  const user = `user-${suffix}`;
  const project = `project-${suffix}`;
  const node = `node-${suffix}`;
  const workspace = ulid();
  const task = `task-${suffix}`;
  const agent = `agent-${suffix}`;
  await seedUser(user);
  const creator = delegatedCreator ? `creator-${suffix}` : user;
  if (delegatedCreator) await seedUser(creator);
  await seedInstallation(`install-${suffix}`, user);
  await seedProject(project, user, `install-${suffix}`);
  await seedNode(node, user, { status: 'running' });
  await env.DATABASE.prepare(
    "UPDATE nodes SET runtime='cf-container', runtime_incarnation_id=? WHERE id=?"
  )
    .bind(`incarnation-${suffix}`, node)
    .run();
  const chat = await projectData.createSession(
    testEnv,
    project,
    workspace,
    'Startup failure',
    task,
    user
  );
  await seedWorkspace(workspace, node, user, {
    projectId: project,
    chatSessionId: chat,
    status: 'running',
  });
  await seedTask(task, project, creator, {
    status: 'in_progress',
    taskMode: 'conversation',
    workspaceId: workspace,
  });
  await env.DATABASE.prepare('UPDATE tasks SET chat_session_id=? WHERE id=?')
    .bind(chat, task)
    .run();
  if (olderSibling)
    await seedAgentSession(`older-${agent}`, workspace, user, {
      status: 'running',
      createdAt: '2000-01-01T00:00:00.000Z',
    });
  await seedAgentSession(agent, workspace, user, {
    status: 'running',
    agentType: 'openai-codex',
  });
  await projectData.createAcpSession(
    testEnv,
    project,
    chat,
    'Hello',
    'openai-codex',
    null,
    0,
    agent
  );
  await projectData.transitionAcpSession(testEnv, project, agent, 'assigned', {
    actorType: 'system',
    workspaceId: workspace,
    nodeId: node,
  });
  await projectData.transitionAcpSession(testEnv, project, agent, 'running', {
    actorType: 'system',
    acpSdkSessionId: agent,
  });
  const token = await signCallbackToken(workspace, testEnv, { callbackGeneration: null });
  const app = new Hono<{ Bindings: Env }>();
  let routeError: Error | undefined;
  app.onError((error, c) => {
    routeError = error;
    return handleAppError(error, c);
  });
  app.route('/api/projects', agentActivityCallbackRoute);
  app.route('/api/projects', taskCallbackRoute);
  app.route('/api/workspaces', sessionSnapshotRoutes);
  const runtime = testEnv.VM_AGENT_CONTAINER!.get(
    testEnv.VM_AGENT_CONTAINER!.idFromName(node.toLowerCase())
  ) as unknown as DurableObjectStub<VmAgentContainerTestDouble>;
  // The substituted runtime really owns live compute before cleanup begins.
  await runtime.__seedLifecycle('running');
  await runtime.__seedSnapshotCallbackToken(token);
  const lifecycle = testEnv.NODE_LIFECYCLE.get(
    testEnv.NODE_LIFECYCLE.idFromName(node)
  ) as DurableObjectStub<NodeLifecycle>;
  await runInDurableObject(lifecycle, async (instance) => {
    // Match the route environment: the pool default leaves Containers disabled.
    (instance.env as unknown as Record<string, string>).CF_CONTAINER_ENABLED = 'true';
    (instance.env as unknown as Record<string, string>).SESSION_SLEEP_AFTER_MS = '1';
    (instance.env as unknown as Record<string, string>).TASK_RUN_CLEANUP_DELAY_MS = '0';
  });
  async function callback(
    kind: 'activity' | 'task',
    errorMessage = 'agent_start_failed',
    startupAgentSessionId = agent,
    bindings: Env = testEnv
  ) {
    const execution = createExecutionContext();
    const response = await app.request(
      kind === 'activity'
        ? `/api/projects/${project}/acp-sessions/${agent}/activity`
        : `/api/projects/${project}/tasks/${task}/status/callback`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(
          kind === 'activity'
            ? {
                activity: 'error',
                nodeId: node,
                agentType: 'openai-codex',
                statusError:
                  'ACP new session failed: {"code":-32000,"message":"Authentication required"}',
              }
            : {
                toStatus: 'failed',
                startupAgentSessionId,
                reason: 'Agent failed to start',
                errorMessage,
              }
        ),
      },
      bindings,
      execution
    );
    const body = await response.text();
    await waitOnExecutionContext(execution);
    return { status: response.status, diagnostic: `${routeError?.stack ?? ''} ${body}` };
  }
  async function queuedEntry() {
    return runInDurableObject(lifecycle, async (instance) =>
      instance.ctx.storage.get<PendingWorkspaceDeletion>(`ws-delete:${workspace}`)
    );
  }
  return {
    task,
    node,
    workspace,
    agent,
    runtime,
    lifecycle,
    callback,
    queuedEntry,
    app,
    token,
    user,
    project,
    chat,
  };
}

async function expectFailureNotification(f: Awaited<ReturnType<typeof startFixture>>) {
  const notifications = testEnv.NOTIFICATION.get(
    testEnv.NOTIFICATION.idFromName(f.user)
  ) as DurableObjectStub<NotificationService>;
  const page = await notifications.listNotifications(f.user);
  expect(page.notifications.filter((n) => n.taskId === f.task)).toMatchObject([
    { type: 'error', sessionId: f.chat, projectId: f.project },
  ]);
  // Inline filing won; a sweep/repeated filer does not create another inbox item.
  expect((await fileTaskFailure(testEnv, f.project, f.task))?.created).toBe(false);
}

async function snapshotOf(f: Awaited<ReturnType<typeof startFixture>>) {
  return env.DATABASE.prepare('SELECT * FROM session_snapshots WHERE chat_session_id=?')
    .bind(f.chat)
    .first<Record<string, unknown>>();
}

async function sleepFromQueue(f: Awaited<ReturnType<typeof startFixture>>) {
  await new Promise((resolve) => setTimeout(resolve, 5));
  const stats = await runSessionSleepSweep(testEnv);
  expect(
    stats,
    JSON.stringify({
      snapshot: await snapshotOf(f),
      chat: await projectData.getSession(testEnv, f.project, f.chat),
      workspace: await env.DATABASE.prepare('SELECT * FROM workspaces WHERE id=?')
        .bind(f.workspace)
        .first(),
    })
  ).toMatchObject({ slept: 1, failed: 0 });
}

async function expectReleased(f: Awaited<ReturnType<typeof startFixture>>) {
  expect(
    await env.DATABASE.prepare('SELECT status, error_message FROM tasks WHERE id=?')
      .bind(f.task)
      .first()
  ).toMatchObject({ status: 'failed', error_message: 'agent_start_failed' });
  expect(
    await env.DATABASE.prepare('SELECT status FROM workspaces WHERE id=?').bind(f.workspace).first()
  ).toMatchObject({ status: 'sleeping' });
  expect(
    await env.DATABASE.prepare('SELECT status FROM agent_sessions WHERE id=?').bind(f.agent).first()
  ).toMatchObject({ status: 'sleeping' });
  expect(await f.runtime.inspectLifecycle()).toMatchObject({ status: 'sleeping' });
  expect(await f.runtime.__destroyAttempts()).toBe(0);
  const snapshot = await snapshotOf(f);
  expect(snapshot).toMatchObject({
    status: 'available',
    degradation: 'none',
    sleep_status: 'sleeping',
    snapshot_generation: expect.any(String),
    capture_generation: null,
  });
  expect(JSON.parse(String(snapshot?.manifest_json))).toMatchObject({
    harnessResumeMode: 'fresh',
    agentSessionId: f.agent,
  });
  expect(await (await env.R2.get(String(snapshot?.wip_r2_key)))?.text()).toContain(
    'PTY edits before ACP auth failure'
  );
  expect(await (await env.R2.get(String(snapshot?.home_r2_key)))?.text()).toContain(
    'PTY edits before ACP auth failure'
  );
  expect(await f.runtime.__snapshotRequest()).toMatchObject({ freshHarnessExpected: true });
}

describe('Instant fresh startup failure callback', () => {
  for (const activityFirst of [true, false]) {
    it(`snapshots before releasing compute when activity arrives ${activityFirst ? 'first' : 'last'}`, async () => {
      const f = await startFixture();
      if (activityFirst) expect((await f.callback('activity')).status).toBe(204);
      const task = await f.callback('task');
      expect(task.status, task.diagnostic).toBe(200);
      const queued = await snapshotOf(f);
      expect(queued).toMatchObject({
        sleep_status: 'scheduled',
        startup_failure_intent_json: expect.any(String),
      });
      expect(await f.runtime.inspectLifecycle()).toMatchObject({ status: 'running' });
      if (!activityFirst) expect((await f.callback('activity')).status).toBe(204);
      await sleepFromQueue(f);
      await expectReleased(f);
      await expectFailureNotification(f);
    });
  }

  it('refuses minting successor authority when real recovery lands after callback authentication', async () => {
    const f = await startFixture();
    expect((await f.callback('activity')).status).toBe(204);
    const incarnation = await env.DATABASE.prepare(
      'SELECT runtime_incarnation_id FROM nodes WHERE id=?'
    )
      .bind(f.node)
      .first<string>('runtime_incarnation_id');
    let recovered = false;
    const recoveryAtNodeRead = {
      ...testEnv,
      DATABASE: {
        prepare: (query: string) => {
          const statement = env.DATABASE.prepare(query);
          if (
            !query.startsWith('select "id", "user_id", "name"') ||
            !query.includes('from "nodes"')
          )
            return statement;
          const wrap = (prepared: D1PreparedStatement): D1PreparedStatement =>
            new Proxy(prepared, {
              get(target, property) {
                if (property === 'bind')
                  return (...values: unknown[]) => wrap(target.bind(...values));
                if (property === 'all' || property === 'raw')
                  return async () => {
                    if (!recovered) {
                      const target = await persistRuntimeRecovering(testEnv, {
                        nodeId: f.node,
                        workspaceId: f.workspace,
                        userId: f.user,
                        projectId: f.project,
                        chatSessionId: f.chat,
                        agentSessionId: f.agent,
                        runtimeIncarnationId: incarnation,
                      });
                      if (!target) throw new Error('Recovery barrier did not rotate runtime');
                      recovered = true;
                    }
                    return property === 'raw' ? target.raw() : target.all();
                  };
                const value = Reflect.get(target, property);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            });
          return wrap(statement);
        },
        batch: env.DATABASE.batch.bind(env.DATABASE),
      },
    } as unknown as Env;
    const callback = await f.callback('task', 'agent_start_failed', f.agent, recoveryAtNodeRead);
    expect(recovered).toBe(true);
    expect(callback.status).toBe(500);
    expect(await snapshotOf(f)).toMatchObject({ startup_failure_intent_json: null });
    expect(await f.runtime.__sleepAttempts()).toBe(0);
    expect(await f.runtime.__destroyAttempts()).toBe(0);
  });

  for (const stopping of [false, true]) {
    it(`${stopping ? 'holds a stopping' : 'revokes a queued'} startup episode through the actual unexpected recovery writer`, async () => {
      const f = await startFixture();
      expect((await f.callback('activity')).status).toBe(204);
      expect((await f.callback('task')).status).toBe(200);
      if (stopping) {
        await f.runtime.__failSleepAttempts(1);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const outageEnv = {
          ...testEnv,
          NODE_LIFECYCLE: {
            idFromName: testEnv.NODE_LIFECYCLE.idFromName.bind(testEnv.NODE_LIFECYCLE),
            get: () => ({
              scheduleStartupSleepRetry: async () => {
                throw new Error('RPC unavailable');
              },
            }),
          },
        } as unknown as Env;
        await runSessionSleepSweep(outageEnv);
        const pending = await snapshotOf(f);
        expect(pending?.sleep_episode_failures).toBe(1);
        await runSessionSleepSweep(testEnv, new Date(Date.parse(String(pending!.sleep_after)) + 1));
      }
      const before = await snapshotOf(f);
      const incarnation = await env.DATABASE.prepare(
        'SELECT runtime_incarnation_id FROM nodes WHERE id=?'
      )
        .bind(f.node)
        .first<string>('runtime_incarnation_id');
      const target = {
        nodeId: f.node,
        workspaceId: f.workspace,
        userId: f.user,
        projectId: f.project,
        chatSessionId: f.chat,
        agentSessionId: f.agent,
        runtimeIncarnationId: incarnation,
      };
      expect(
        await persistRuntimeRecovering(testEnv, { ...target, workspaceId: 'unrelated-workspace' })
      ).toBeNull();
      expect((await snapshotOf(f))?.startup_failure_intent_json).toBe(
        before!.startup_failure_intent_json
      );
      const attemptsBeforeRecovery = await f.runtime.__sleepAttempts();
      const stopSignalsBeforeRecovery = await f.runtime.__containerStopSignals();
      const lifecycleBeforeRecovery = await f.runtime.inspectLifecycle();
      const recovering = await persistRuntimeRecovering(testEnv, target);
      if (stopping) {
        expect(before!.sleep_status).toBe('stopping');
        expect(recovering).toBeNull();
        // A refused recovery must leave the exact owner, artifacts and episode
        // budget unchanged; the durable stop owner remains able to finish.
        expect(await snapshotOf(f)).toEqual(before);
        expect(
          await env.DATABASE.prepare('SELECT runtime_incarnation_id FROM nodes WHERE id=?')
            .bind(f.node)
            .first<string>('runtime_incarnation_id')
        ).toBe(incarnation);
        expect(await f.runtime.inspectLifecycle()).toEqual(lifecycleBeforeRecovery);
        expect(await f.runtime.__sleepAttempts()).toBe(attemptsBeforeRecovery);
        expect(await f.runtime.__containerStopSignals()).toBe(stopSignalsBeforeRecovery);
        expect(await f.runtime.__destroyAttempts()).toBe(0);
        return;
      }
      expect(recovering?.runtimeIncarnationId).not.toBe(incarnation);
      expect(await snapshotOf(f)).toMatchObject({
        startup_failure_intent_json: null,
        sleep_status: null,
        sleep_after: null,
        sleep_claim_id: null,
        capture_generation: null,
        sleep_fallback_json: null,
        snapshot_generation: before!.snapshot_generation,
        home_r2_key: before!.home_r2_key,
        wip_r2_key: before!.wip_r2_key,
        sleep_episode_failures: before!.sleep_episode_failures,
        sleep_episode_started_at: before!.sleep_episode_started_at,
      });
      if (!recovering) throw new Error('Expected actual recovery transition');
      expect(await persistRuntimeRecovered(testEnv, recovering, 'manual_retry')).toBe(true);
      const newToken = await signCallbackToken(f.workspace, testEnv, {
        callbackGeneration: recovering.runtimeIncarnationId,
      });
      await f.runtime.__seedSnapshotCallbackToken(newToken);
      const ctx = createExecutionContext();
      const activity = await f.app.request(
        `/api/projects/${f.project}/acp-sessions/${f.agent}/activity`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${newToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ activity: 'idle', nodeId: f.node, agentType: 'openai-codex' }),
        },
        testEnv,
        ctx
      );
      await waitOnExecutionContext(ctx);
      expect(activity.status).toBe(204);
      const attemptsBefore = await f.runtime.__sleepAttempts();
      // An old durable retry must not stop the successor incarnation.
      const oldEntry = await f.queuedEntry();
      if (oldEntry) {
        vi.spyOn(Date, 'now').mockReturnValue(oldEntry.deleteAt + 1);
        await runInDurableObject(f.lifecycle, async (instance) => instance.alarm());
        await vi.waitFor(async () => expect(await f.queuedEntry()).toBeUndefined());
        expect(await f.runtime.__sleepAttempts()).toBe(attemptsBefore);
        vi.restoreAllMocks();
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      const due = await snapshotOf(f);
      const sweep = await runSessionSleepSweep(
        testEnv,
        new Date(Date.parse(String(due!.sleep_after)) + 1)
      );
      expect(await f.runtime.__snapshotRequest()).not.toHaveProperty('freshHarnessExpected', true);
      const after = await snapshotOf(f);
      if (stopping) {
        expect(
          await env.DATABASE.prepare('SELECT status FROM workspaces WHERE id=?')
            .bind(f.workspace)
            .first()
        ).toMatchObject({ status: 'sleeping' });
        expect(after).toMatchObject({
          sleep_status: 'sleeping',
          startup_failure_intent_json: null,
        });
      } else {
        // Unexpected recovery ended the original incarnation. The existing
        // normal guard refuses a failed chat; do not broaden it to stop its
        // successor under the old startup grant. The attempt ends visibly.
        expect(sweep.failed).toBeGreaterThanOrEqual(1);
        expect(after).toMatchObject({
          sleep_status: 'terminal_failed',
          sleep_after: null,
          startup_failure_intent_json: null,
        });
        expect(JSON.parse(String(after!.sleep_fallback_json))).toMatchObject({
          outcome: 'blocked',
          blockedReason: 'runtime_changed',
        });
        expect(await f.runtime.__sleepAttempts()).toBe(attemptsBefore);
      }
      expect(after!.snapshot_generation).not.toBe(before!.snapshot_generation);
      expect(JSON.parse(String(after!.manifest_json))).toMatchObject({
        acpSessionId: `recovered-${f.agent}`,
      });
      expect(await f.runtime.__destroyAttempts()).toBe(0);
    });
  }

  for (const corruption of ['none', 'malformed', 'stale'] as const) {
    it(`cancellation preserves only exact startup authority (${corruption})`, async () => {
      const f = await startFixture();
      expect((await f.callback('activity')).status).toBe(204);
      expect((await f.callback('task')).status).toBe(200);
      const before = await snapshotOf(f);
      if (corruption !== 'none') {
        const value =
          corruption === 'malformed'
            ? '{broken'
            : JSON.stringify({
                ...JSON.parse(String(before!.startup_failure_intent_json)),
                nodeRuntimeIncarnationId: 'obsolete-incarnation',
              });
        await env.DATABASE.prepare(
          'UPDATE session_snapshots SET startup_failure_intent_json=? WHERE chat_session_id=?'
        )
          .bind(value, f.chat)
          .run();
      }
      await cancelScheduledSessionSleep(drizzle(env.DATABASE, { schema }), f.chat);
      expect(await snapshotOf(f)).toMatchObject(
        corruption === 'none'
          ? {
              sleep_status: before!.sleep_status,
              startup_failure_intent_json: before!.startup_failure_intent_json,
              sleep_after: before!.sleep_after,
              sleep_episode_failures: before!.sleep_episode_failures,
            }
          : { sleep_status: null, startup_failure_intent_json: null, sleep_after: null }
      );
      if (corruption === 'none') {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await runSessionSleepSweep(testEnv);
        await expectReleased(f);
      }
    });
  }

  it('atomically refuses direct agent admission during startup preservation without leaving a phantom sibling', async () => {
    const f = await startFixture();
    await env.DATABASE.prepare("UPDATE projects SET repo_provider='artifacts' WHERE id=?")
      .bind(f.project)
      .run();
    const cookie = await seedSignedInUser(f.user);
    const app = new Hono<{ Bindings: Env }>();
    app.onError(handleAppError);
    app.route('/api/workspaces', agentSessionRoutes);
    let runtimeCreates = 0;
    const bindings = {
      ...testEnv,
      VM_AGENT_CONTAINER: {
        idFromName: testEnv.VM_AGENT_CONTAINER!.idFromName.bind(testEnv.VM_AGENT_CONTAINER),
        get: () =>
          new Proxy(f.runtime, {
            get(target, property) {
              if (property === 'proxyHttp')
                return async (request: Request) => {
                  if (
                    request.method === 'POST' &&
                    new URL(request.url).pathname === `/workspaces/${f.workspace}/agent-sessions`
                  ) {
                    runtimeCreates++;
                    return Response.json({ status: 'created' }, { status: 201 });
                  }
                  return target.proxyHttp(request);
                };
              // This runtime has no SAM tools record, like an object from before that feature; its
              // agent answers the capability question without the internal address.
              if (property === 'proxyHttpNoWake') return async () => Response.json({});
              const value = Reflect.get(target, property);
              return typeof value === 'function'
                ? (...args: unknown[]) => Reflect.apply(value, target, args)
                : value;
            },
          }),
      },
    } as unknown as Env;
    const create = (routeEnv: Env) =>
      app.request(
        `/api/workspaces/${f.workspace}/agent-sessions`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: 'Manual agent', agentType: 'openai-codex' }),
        },
        routeEnv
      );
    const accepted = await create(bindings);
    expect(accepted.status, await accepted.clone().text()).toBe(201);
    const created = (await accepted.json()) as { id: string };
    expect(runtimeCreates).toBe(1);
    // End the successful control session before the startup preservation episode.
    await env.DATABASE.prepare("UPDATE agent_sessions SET status='stopped' WHERE id=?")
      .bind(created.id)
      .run();
    const rows = () =>
      env.DATABASE.prepare('SELECT * FROM agent_sessions WHERE workspace_id=? ORDER BY id')
        .bind(f.workspace)
        .all();
    const before = await rows();
    let entered!: () => void;
    let release!: () => void;
    const atInsert = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const insertBarrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const raceEnv = {
      ...bindings,
      DATABASE: new Proxy(env.DATABASE, {
        get(target, property) {
          if (property === 'prepare')
            return (query: string) => {
              const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
                new Proxy(statement, {
                  get(prepared, operation) {
                    if (operation === 'bind')
                      return (...values: unknown[]) => wrap(prepared.bind(...values));
                    const method = Reflect.get(prepared, operation);
                    if (typeof method !== 'function') return method;
                    return async (...args: unknown[]) => {
                      if (/insert\s+into\s+["`]?agent_sessions/i.test(query)) {
                        entered();
                        await insertBarrier;
                      }
                      return Reflect.apply(method, prepared, args);
                    };
                  },
                });
              return wrap(target.prepare(query));
            };
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    } as Env;
    const racingCreate = create(raceEnv);
    let sleeping: ReturnType<typeof runSessionSleepSweep> | undefined;
    try {
      await atInsert;
      expect((await f.callback('activity')).status).toBe(204);
      expect((await f.callback('task')).status).toBe(200);
      await f.runtime.__holdSnapshotCompletion();
      await new Promise((resolve) => setTimeout(resolve, 5));
      sleeping = runSessionSleepSweep(testEnv);
      await vi.waitFor(async () =>
        expect(await f.runtime.__snapshotCompletionBlocked()).toBe(true)
      );
      const held = await snapshotOf(f);
      expect(held?.sleep_status).toBe('preparing');
      const rejected = await create(bindings);
      expect(rejected.status, await rejected.clone().text()).toBe(409);
      release();
      const raced = await racingCreate;
      expect(raced.status, await raced.clone().text()).toBe(409);
      expect((await rows()).results).toEqual(
        before.results.map((row) =>
          row.id === f.agent ? expect.objectContaining({ id: f.agent, status: 'error' }) : row
        )
      );
      expect(runtimeCreates).toBe(1);
      expect(await snapshotOf(f)).toMatchObject({
        startup_failure_intent_json: held!.startup_failure_intent_json,
        sleep_claim_id: held!.sleep_claim_id,
        sleep_episode_failures: held!.sleep_episode_failures,
      });
      await f.runtime.__releaseSnapshotCompletion();
      expect(await sleeping).toMatchObject({ slept: 1 });
      await expectReleased(f);
    } finally {
      release();
      await f.runtime.__releaseSnapshotCompletion();
      await racingCreate;
      await sleeping;
    }
  });

  it('holds authenticated port-proxy wake and an accepted follow-up through capture and stopped-runtime finalization', async () => {
    const f = await startFixture();
    const stub = env.PROJECT_DATA.get(
      env.PROJECT_DATA.idFromName(f.project)
    ) as DurableObjectStub<ProjectData>;
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAlarm();
      vi.spyOn(state.storage, 'setAlarm').mockResolvedValue();
    });
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    await f.runtime.__holdSnapshotCompletion();
    await new Promise((resolve) => setTimeout(resolve, 5));
    let releaseFinalization!: () => void;
    let stopped!: () => void;
    const finalizationBarrier = new Promise<void>((resolve) => {
      releaseFinalization = resolve;
    });
    const physicallyStopped = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    const barrierEnv = {
      ...testEnv,
      VM_AGENT_CONTAINER: {
        idFromName: testEnv.VM_AGENT_CONTAINER!.idFromName.bind(testEnv.VM_AGENT_CONTAINER),
        get: () =>
          new Proxy(f.runtime, {
            get(target, property) {
              if (property === 'sleepForUser')
                return async (...args: Parameters<VmAgentContainerTestDouble['sleepForUser']>) => {
                  await target.sleepForUser(...args);
                  stopped();
                  await finalizationBarrier;
                };
              const value = Reflect.get(target, property);
              return typeof value === 'function'
                ? (...args: unknown[]) => Reflect.apply(value, target, args)
                : value;
            },
          }),
      },
    } as unknown as Env;
    const sleeping = runSessionSleepSweep(barrierEnv);
    try {
      await vi.waitFor(async () =>
        expect(await f.runtime.__snapshotCompletionBlocked()).toBe(true)
      );
      const held = await snapshotOf(f);
      expect(held?.sleep_status).toBe('preparing');
      const db = drizzle(env.DATABASE, { schema });
      const wrongTarget = {
        projectId: f.project,
        chatSessionId: f.chat,
        workspaceId: f.workspace,
        nodeId: f.node,
        userId: f.user,
        agentSessionId: 'unrelated-agent',
        runtime: 'cf-container',
      };
      await expect(ensureSessionSnapshotForSleep(db, testEnv, wrongTarget)).rejects.toThrow(
        'ownership conflict'
      );
      await expect(prepareSessionSnapshot(db, testEnv, wrongTarget)).rejects.toThrow();
      expect(
        await scheduleSessionSnapshotSleep(db, testEnv, f.chat, new Date(), {
          allowIncomplete: true,
          startNewEpisode: true,
          resetAttempts: true,
        })
      ).toBe(false);

      // A capabilities probe resolved before the callback but commits only now.
      // It must not revive the source task/chat or revoke the in-flight capture.
      expect(
        await commitContainerWake(testEnv, {
          projectId: f.project,
          chatSessionId: f.chat,
          workspaceId: f.workspace,
        })
      ).toMatchObject({ kind: 'retry', reason: 'not_ready' });
      const cookie = await seedSignedInUser(f.user);
      const app = new Hono<{ Bindings: Env }>();
      app.onError(handleAppError);
      app.use('/api/projects/*', requireAuth(), requireApproved());
      app.route('/api/projects/:projectId/sessions', chatRoutes);
      const execution = createExecutionContext();
      const response = await app.request(
        `/api/projects/${f.project}/sessions/${f.chat}/prompt`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'Please continue after preserving my terminal edits' }),
        },
        testEnv,
        execution
      );
      await waitOnExecutionContext(execution);
      const accepted = (await response.json()) as { deliveryId: string };
      expect(response.status, JSON.stringify(accepted)).toBe(202);
      expect(accepted.deliveryId).toEqual(expect.any(String));
      expect(await snapshotOf(f)).toMatchObject({
        startup_failure_intent_json: held!.startup_failure_intent_json,
        sleep_claim_id: held!.sleep_claim_id,
        capture_generation: held!.capture_generation,
        sleep_episode_failures: held!.sleep_episode_failures,
        sleep_episode_started_at: held!.sleep_episode_started_at,
        sleep_status: 'preparing',
      });
      expect(
        await env.DATABASE.prepare('SELECT status FROM tasks WHERE id=?')
          .bind(f.task)
          .first('status')
      ).toBe('failed');
      const tick = async (now = Date.now()) =>
        runInDurableObject(stub, async (_instance, state) => {
          const config = resolveDurableExecutionConfig(testEnv);
          const claims = claimDuePromptDeliveries(state.storage.sql, config, now);
          expect(claims).toHaveLength(1);
          expect(claims[0]!.message.id).toBe(accepted.deliveryId);
          const result = await runPromptDeliveryClaim(
            state.storage.sql,
            testEnv,
            config,
            claims[0]!,
            new DefaultVmPromptDeliveryAdapter(testEnv),
            {
              projectId: f.project,
              recalculateAlarm: async () => {},
              broadcastEvent: () => {},
              armIdleCleanup: () => {},
              nudgeDeliveries: () => 0,
              scheduleSummarySync: () => {},
            }
          );
          return {
            result,
            row: state.storage.sql
              .exec(
                'SELECT delivery_state,delivery_attempts FROM session_inbox WHERE id=?',
                accepted.deliveryId
              )
              .toArray()[0],
          };
        });
      expect(await tick()).toMatchObject({
        result: { kind: 'retry', reason: 'not_ready' },
        row: { delivery_state: 'retry_wait', delivery_attempts: 1 },
      });
      expect(await f.runtime.__promptSubmissions()).toEqual([]);
      await f.runtime.__releaseSnapshotCompletion();
      await physicallyStopped;
      const stopping = await snapshotOf(f);
      expect(stopping).toMatchObject({ sleep_status: 'stopping', sleeping_at: null });
      expect(await f.runtime.inspectLifecycle()).toMatchObject({ status: 'sleeping' });
      expect(await f.runtime.__containerStopSignals()).toBe(1);
      expect(
        await runInDurableObject(f.runtime, async (instance) =>
          instance.ctx.storage.get(STARTUP_SLEEP_STOP_KEY)
        )
      ).toBeUndefined();
      const incarnation = await env.DATABASE.prepare(
        'SELECT runtime_incarnation_id FROM nodes WHERE id=?'
      )
        .bind(f.node)
        .first<string>('runtime_incarnation_id');
      const proxy = await probeStartupSleepPortProxy(testEnv, f);
      expect(proxy.launches, 'No successor compute may launch before the old sleep commits').toBe(
        0
      );
      expect(
        await env.DATABASE.prepare('SELECT runtime_incarnation_id FROM nodes WHERE id=?')
          .bind(f.node)
          .first<string>('runtime_incarnation_id')
      ).toBe(incarnation);
      expect(proxy.status, proxy.body).toBe(409);
      expect(JSON.parse(proxy.body)).toMatchObject({ error: 'RUNTIME_RECOVERY_DEGRADED' });
      expect(await f.runtime.inspectLifecycle()).toMatchObject({ status: 'sleeping' });
      expect(await snapshotOf(f)).toMatchObject({
        sleep_claim_id: stopping!.sleep_claim_id,
        startup_failure_intent_json: stopping!.startup_failure_intent_json,
        snapshot_generation: stopping!.snapshot_generation,
        home_r2_key: stopping!.home_r2_key,
        wip_r2_key: stopping!.wip_r2_key,
      });
      expect(await tick(Date.now() + 60_000)).toMatchObject({
        result: { kind: 'retry', reason: 'not_ready' },
      });
      expect(await f.runtime.__promptSubmissions()).toEqual([]);
      releaseFinalization();
      await sleeping;
      await expectReleased(f);
      expect(await tick(Date.now() + 120_000)).toMatchObject({
        result: { kind: 'accepted' },
        row: { delivery_state: 'acked' },
      });
      expect(await f.runtime.__promptSubmissions()).toEqual([accepted.deliveryId]);
      expect(await snapshotOf(f)).toMatchObject({
        startup_failure_intent_json: null,
        sleeping_at: null,
        snapshot_generation: stopping!.snapshot_generation,
        home_r2_key: stopping!.home_r2_key,
        wip_r2_key: stopping!.wip_r2_key,
      });
      for (const artifact of ['home', 'wip']) {
        expect(await (await env.R2.get(String(stopping![`${artifact}_r2_key`])))?.text()).toBe(
          `saved ${artifact}: PTY edits before ACP auth failure`
        );
      }
    } finally {
      releaseFinalization();
      await f.runtime.__releaseSnapshotCompletion();
      await sleeping;
    }
  });

  it('quarantines startup capture without held-fence proof instead of using lossy fallback', async () => {
    const f = await startFixture();
    await f.runtime.__snapshotFenceFault('omit');
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    const budgetEnv = { ...testEnv, SESSION_SLEEP_FAILURE_MAX_ATTEMPTS: '1' };
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runSessionSleepSweep(budgetEnv);
    const failed = await snapshotOf(f);
    expect(failed).toMatchObject({ sleep_episode_failures: 1 });
    expect(String(failed!.sleep_error)).toContain('fence');
    await runSessionSleepSweep(budgetEnv, new Date(Date.parse(String(failed!.sleep_after)) + 1));
    const blocked = await snapshotOf(f);
    expect(blocked).toMatchObject({
      sleep_status: 'terminal_failed',
      sleep_after: null,
      sleeping_at: null,
      startup_failure_intent_json: expect.any(String),
    });
    expect(JSON.parse(String(blocked!.sleep_fallback_json))).toMatchObject({
      outcome: 'blocked',
      blockedReason: 'retry_ceiling',
    });
    expect(await f.runtime.__sleepAttempts()).toBe(0);
    expect(await f.runtime.__containerStopSignals()).toBe(0);
    expect(await f.runtime.__destroyAttempts()).toBe(0);
    await cancelScheduledSessionSleep(drizzle(env.DATABASE, { schema }), f.chat);
    expect(await snapshotOf(f)).toMatchObject({
      sleep_status: 'terminal_failed',
      startup_failure_intent_json: blocked!.startup_failure_intent_json,
      sleep_episode_failures: blocked!.sleep_episode_failures,
      sleep_fallback_json: blocked!.sleep_fallback_json,
    });
    await runSessionSleepSweep(budgetEnv, new Date(Date.now() + 24 * 60 * 60 * 1000));
    expect(await snapshotOf(f)).toMatchObject({
      sleep_episode_failures: blocked!.sleep_episode_failures,
      sleep_status: 'terminal_failed',
      sleep_after: null,
    });
    // The operator resolves the runtime-side blocker, then a human uses the
    // actual public route. Automatic sweeps above could not reset this budget.
    await f.runtime.__snapshotFenceFault('none');
    const cookie = await seedSignedInUser(f.user);
    const app = new Hono<{ Bindings: Env }>();
    app.onError(handleAppError);
    app.route('/api/workspaces', lifecycleRoutes);
    const execution = createExecutionContext();
    const response = await app.request(
      `/api/workspaces/${f.workspace}/sleep`,
      {
        method: 'POST',
        headers: { Cookie: cookie },
      },
      budgetEnv,
      execution
    );
    await waitOnExecutionContext(execution);
    const body = await response.text();
    expect(response.status, body).toBe(200);
    expect(JSON.parse(body)).toMatchObject({
      status: 'sleeping',
      workspaceId: f.workspace,
      chatSessionId: f.chat,
    });
    expect((await snapshotOf(f))?.startup_failure_intent_json).toBe(
      blocked!.startup_failure_intent_json
    );
    expect(await f.runtime.__snapshotRequest()).toMatchObject({ freshHarnessExpected: true });
    expect(await f.runtime.__cancelAttempts()).toBe(1);
    expect(await f.runtime.__containerStopSignals()).toBe(1);
    await expectReleased(f);
  });

  it('retains the complete checkpoint when runtime loses its held mutation fence before stop', async () => {
    const f = await startFixture();
    await f.runtime.__snapshotFenceFault('drop');
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runSessionSleepSweep(testEnv);
    const stopping = await snapshotOf(f);
    expect(stopping).toMatchObject({
      status: 'available',
      degradation: 'none',
      sleep_status: 'stopping',
      sleeping_at: null,
    });
    expect(await f.runtime.__containerStopSignals()).toBe(0);
    const entry = await f.queuedEntry();
    expect(entry).toMatchObject({ operation: 'startup_sleep' });
    vi.spyOn(Date, 'now').mockReturnValue(entry!.deleteAt + 1);
    await runInDurableObject(f.lifecycle, async (instance) => instance.alarm());
    await vi.waitFor(async () => expect((await f.queuedEntry())?.attemptCount).toBe(1));
    await vi.waitFor(async () => expect((await f.queuedEntry())?.lastError).toContain('fence'));
    expect(await f.runtime.__containerStopSignals()).toBe(0);
    expect(await f.runtime.__destroyAttempts()).toBe(0);
    expect(await snapshotOf(f)).toMatchObject({
      snapshot_generation: stopping!.snapshot_generation,
      home_r2_key: stopping!.home_r2_key,
      wip_r2_key: stopping!.wip_r2_key,
      sleep_fallback_json: null,
    });
  });

  it('joins concurrent signed callbacks without resetting a spent startup episode', async () => {
    const f = await startFixture();
    expect((await f.callback('activity')).status).toBe(204);
    const callbacks = await Promise.all([f.callback('task'), f.callback('task')]);
    expect(callbacks.some((result) => result.status === 200)).toBe(true);
    expect(callbacks.every((result) => [200, 410].includes(result.status))).toBe(true);
    await f.runtime.__failSleepAttempts(100);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runSessionSleepSweep(testEnv);
    const spent = await snapshotOf(f);
    expect(spent).toMatchObject({ sleep_status: 'stopping' });
    expect((await f.callback('task')).status).toBe(200);
    const joined = await snapshotOf(f);
    expect(joined).toMatchObject({
      sleep_episode_failures: spent!.sleep_episode_failures,
      sleep_episode_started_at: spent!.sleep_episode_started_at,
      sleep_claim_id: spent!.sleep_claim_id,
      snapshot_generation: spent!.snapshot_generation,
      startup_failure_intent_json: spent!.startup_failure_intent_json,
    });
    expect((await f.queuedEntry())?.firstScheduledAt).toBeDefined();
  });

  it('retains the exact stopping claim after an ambiguous completed stop, and retries forward', async () => {
    const f = await startFixture();
    await f.runtime.__failSleepAttempts(1, true);
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await runSessionSleepSweep(testEnv)).toMatchObject({ failed: 1, slept: 0 });
    const stopping = await snapshotOf(f);
    expect(stopping).toMatchObject({
      sleep_status: 'stopping',
      sleeping_at: null,
      snapshot_generation: expect.any(String),
      startup_failure_intent_json: expect.any(String),
    });
    expect(await f.runtime.inspectLifecycle()).toMatchObject({ status: 'sleeping' });
    const scope = JSON.parse(String(stopping!.startup_failure_intent_json));
    // Corrupt the intent produced by the real callback; malformed JSON must be
    // rejected as false by actual D1 rather than throwing during JOIN evaluation.
    await env.DATABASE.prepare(
      'UPDATE session_snapshots SET startup_failure_intent_json=? WHERE chat_session_id=?'
    )
      .bind('{invalid', f.chat)
      .run();
    expect(
      await sessionSleepRuntimeIsCurrent(env.DATABASE, f.chat, {
        projectId: f.project,
        userId: f.user,
        workspaceId: f.workspace,
        nodeId: f.node,
        evictionGeneration: null,
        claimId: String(stopping!.sleep_claim_id),
        allowFailedStartup: true,
      })
    ).toBe(false);
    await env.DATABASE.prepare(
      'UPDATE session_snapshots SET startup_failure_intent_json=? WHERE chat_session_id=?'
    )
      .bind(JSON.stringify(scope), f.chat)
      .run();
    const pending = await f.queuedEntry();
    expect(pending).toMatchObject({
      operation: 'startup_sleep',
      attemptCount: 0,
      startupSleepRetry: {
        snapshotGeneration: stopping!.snapshot_generation,
        sleepClaimId: stopping!.sleep_claim_id,
      },
    });
    expect(
      JSON.parse(String((await snapshotOf(f))?.startup_failure_intent_json)).sleepRetry.owner
    ).toBe('node_lifecycle');
    // The ordinary sweep has handed off ownership and cannot issue another stop.
    const before = await f.runtime.__sleepAttempts();
    await runSessionSleepSweep(testEnv);
    expect(await f.runtime.__sleepAttempts()).toBe(before);
    vi.spyOn(Date, 'now').mockReturnValue(pending!.deleteAt + 1);
    await runInDurableObject(f.lifecycle, async (instance) => instance.alarm());
    await vi.waitFor(async () => expect(await f.queuedEntry()).toBeUndefined(), { timeout: 5000 });
    expect((await snapshotOf(f))?.snapshot_generation).toBe(stopping?.snapshot_generation);
    await expectReleased(f);
    await commitContainerWake(testEnv, {
      projectId: f.project,
      chatSessionId: f.chat,
      workspaceId: f.workspace,
    });
    expect(await snapshotOf(f)).toMatchObject({
      startup_failure_intent_json: null,
      sleeping_at: null,
      snapshot_generation: stopping!.snapshot_generation,
      workspace_id: f.workspace,
      node_id: f.node,
    });
    expect((await projectData.getSession(testEnv, f.project, f.chat))?.status).toBe('active');
    expect(
      await env.DATABASE.prepare('SELECT runtime_deletion_proof FROM workspaces WHERE id=?')
        .bind(f.workspace)
        .first()
    ).toMatchObject({ runtime_deletion_proof: null });
  });

  it('removes a queued retry without touching a replacement container incarnation', async () => {
    const f = await startFixture();
    await f.runtime.__failSleepAttempts(1, true);
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runSessionSleepSweep(testEnv);
    const pending = await f.queuedEntry();
    expect(pending).toMatchObject({ operation: 'startup_sleep' });
    await env.DATABASE.prepare('UPDATE nodes SET runtime_incarnation_id=? WHERE id=?')
      .bind('replacement-after-handoff', f.node)
      .run();
    vi.spyOn(Date, 'now').mockReturnValue(pending!.deleteAt + 1);
    await runInDurableObject(f.lifecycle, async (instance) => instance.alarm());
    await vi.waitFor(async () => expect(await f.queuedEntry()).toBeUndefined(), { timeout: 5000 });
    expect(await f.runtime.__sleepAttempts()).toBe(1);
    expect(await f.runtime.__destroyAttempts()).toBe(0);
  });

  it('bounds permanent startup stop uncertainty with the existing queue residence limit', async () => {
    const f = await startFixture();
    await f.runtime.__failSleepAttempts(100);
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runSessionSleepSweep(testEnv);
    const pending = await f.queuedEntry();
    expect(pending).toMatchObject({
      operation: 'startup_sleep',
      firstScheduledAt: expect.any(Number),
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(pending!.deleteAt + 1);
    await runInDurableObject(f.lifecycle, async (instance) => instance.alarm());
    await vi.waitFor(async () => expect(await f.runtime.__sleepAttempts()).toBe(2), {
      timeout: 5000,
    });
    await vi.waitFor(async () => expect((await f.queuedEntry())?.attemptCount).toBe(1), {
      timeout: 5000,
    });
    expect((await f.queuedEntry())?.firstScheduledAt).toBe(pending!.firstScheduledAt);
    clock.mockReturnValue(
      pending!.firstScheduledAt! + DEFAULT_WORKSPACE_DELETION_MAX_RESIDENCE_MS + 1
    );
    await runInDurableObject(f.lifecycle, async (instance) => instance.alarm());
    await vi.waitFor(
      async () =>
        expect(await f.queuedEntry()).toMatchObject({
          deadLetteredAt: expect.any(Number),
          deadLetterReason: 'maximum startup sleep retry residence exceeded',
        }),
      { timeout: 5000 }
    );
    expect(await f.runtime.__sleepAttempts()).toBe(2);
    expect(await f.runtime.inspectLifecycle()).toMatchObject({ status: 'sleep-preparing' });
    expect(await f.runtime.__destroyAttempts()).toBe(0);
    expect(await snapshotOf(f)).toMatchObject({
      sleep_status: 'stopping',
      sleeping_at: null,
      snapshot_generation: expect.any(String),
      status: 'available',
    });
  });

  it('retains a verified queued checkpoint when later R2 failure meets an exhausted episode budget', async () => {
    const f = await startFixture();
    await f.runtime.__failSleepAttempts(100);
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    // One external enqueue outage spends the real episode budget after the
    // producer has completed and verified the filesystem checkpoint.
    const outageEnv = {
      ...testEnv,
      NODE_LIFECYCLE: {
        idFromName: testEnv.NODE_LIFECYCLE.idFromName.bind(testEnv.NODE_LIFECYCLE),
        get: () => ({
          scheduleStartupSleepRetry: async () => {
            throw new Error('RPC unavailable');
          },
        }),
      },
    } as unknown as Env;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runSessionSleepSweep(outageEnv);
    const pending = await snapshotOf(f);
    expect(pending).toMatchObject({ status: 'available', sleep_episode_failures: 1 });
    // Recover the real queue transport; the same completed claim is handed off.
    await runSessionSleepSweep(testEnv, new Date(Date.parse(String(pending!.sleep_after)) + 1));
    const entry = await f.queuedEntry();
    expect(entry).toMatchObject({ operation: 'startup_sleep' });
    await runInDurableObject(f.lifecycle, async (instance) => {
      (instance.env as unknown as Record<string, string>).SESSION_SLEEP_FAILURE_MAX_ATTEMPTS = '1';
    });
    // Lose access to one actual object after verification. An exhausted budget
    // must not turn a saved startup checkpoint into transcript-only authority.
    await env.R2.delete(String(pending!.wip_r2_key));
    vi.spyOn(Date, 'now').mockReturnValue(entry!.deleteAt + 1);
    await runInDurableObject(f.lifecycle, async (instance) => instance.alarm());
    await vi.waitFor(async () => expect((await f.queuedEntry())?.attemptCount).toBe(1), {
      timeout: 5000,
    });
    await vi.waitFor(async () => expect((await f.queuedEntry())?.lastError).toContain('snapshot'), {
      timeout: 5000,
    });
    expect(await snapshotOf(f)).toMatchObject({
      sleep_status: 'stopping',
      sleeping_at: null,
      sleep_fallback_json: null,
      snapshot_generation: pending!.snapshot_generation,
      home_r2_key: pending!.home_r2_key,
      wip_r2_key: pending!.wip_r2_key,
    });
    expect(await f.runtime.__sleepAttempts()).toBe(1);
    expect(await f.runtime.__destroyAttempts()).toBe(0);
    expect(await env.R2.head(String(pending!.home_r2_key))).not.toBeNull();
  });

  it('quarantines unavailable durable handoff within the original episode budget without blocking other work', async () => {
    const failed = await startFixture();
    const healthy = await startFixture();
    await failed.runtime.__failSleepAttempts(100);
    for (const f of [failed, healthy]) {
      expect((await f.callback('activity')).status).toBe(204);
      expect((await f.callback('task')).status).toBe(200);
    }
    let enqueueAttempts = 0;
    let deliverLate: (() => Promise<boolean>) | undefined;
    const failedId = testEnv.NODE_LIFECYCLE.idFromName(failed.node).toString();
    // Fail only the external DO RPC transport. The callback, capture, producer,
    // episode writer, candidate selection and healthy queue remain real.
    const outageEnv = {
      ...testEnv,
      NODE_LIFECYCLE: {
        idFromName: testEnv.NODE_LIFECYCLE.idFromName.bind(testEnv.NODE_LIFECYCLE),
        get: (id: DurableObjectId) => {
          const stub = testEnv.NODE_LIFECYCLE.get(id);
          if (id.toString() !== failedId) return stub;
          return {
            scheduleStartupSleepRetry: async (
              ...args: Parameters<NodeLifecycle['scheduleStartupSleepRetry']>
            ) => {
              enqueueAttempts++;
              if (enqueueAttempts === 2) {
                deliverLate = () =>
                  (stub as DurableObjectStub<NodeLifecycle>).scheduleStartupSleepRetry(...args);
                return new Promise<boolean>(() => {});
              }
              throw new Error('RPC transport unavailable');
            },
          };
        },
      },
    } as unknown as Env;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await runSessionSleepSweep(outageEnv)).toMatchObject({ failed: 1, slept: 1 });
    await expectReleased(healthy);
    const initial = await snapshotOf(failed);
    expect(initial).toMatchObject({ sleep_status: 'stopping', sleep_episode_failures: 1 });
    expect(JSON.parse(String(initial!.startup_failure_intent_json)).sleepRetry.owner).toBe(
      'handoff_pending'
    );
    for (let attempt = 2; attempt <= 3; attempt++) {
      const current = await snapshotOf(failed);
      await runSessionSleepSweep(
        { ...outageEnv, NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS: '100' },
        new Date(Date.parse(String(current!.sleep_after)) + 1)
      );
      expect((await snapshotOf(failed))?.sleep_episode_failures).toBe(attempt);
    }
    const quarantined = await snapshotOf(failed);
    expect(JSON.parse(String(quarantined!.startup_failure_intent_json)).sleepRetry.owner).toBe(
      'handoff_quarantined'
    );
    expect(quarantined).toMatchObject({
      sleep_after: null,
      sleeping_at: null,
      status: 'available',
      snapshot_generation: initial!.snapshot_generation,
      sleep_episode_started_at: initial!.sleep_episode_started_at,
    });
    expect(enqueueAttempts).toBe(3);
    expect(deliverLate).toBeDefined();
    expect(await deliverLate!()).toBe(false);
    expect(await failed.runtime.__sleepAttempts()).toBe(1);
    await runSessionSleepSweep(outageEnv, new Date(Date.now() + 24 * 60 * 60 * 1000));
    expect(enqueueAttempts).toBe(3);
    expect(await failed.runtime.__sleepAttempts()).toBe(1);
    expect(await failed.runtime.__destroyAttempts()).toBe(0);
    expect(await failed.queuedEntry()).toBeUndefined();
    expect(await env.R2.head(String(quarantined!.home_r2_key))).not.toBeNull();
  });

  it('preserves a delegated task whose creator differs from its runtime owner', async () => {
    const f = await startFixture(false, true);
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    await sleepFromQueue(f);
    await expectReleased(f);
  });

  it('revokes startup preservation when the real in-place wake committer ends sleep', async () => {
    const f = await startFixture();
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    await sleepFromQueue(f);
    await commitContainerWake(testEnv, {
      projectId: f.project,
      chatSessionId: f.chat,
      workspaceId: f.workspace,
    });
    expect(await snapshotOf(f)).toMatchObject({
      startup_failure_intent_json: null,
      sleeping_at: null,
      sleep_status: null,
    });
  });

  it('refuses an agent belonging to another workspace instead of choosing an older row', async () => {
    const f = await startFixture();
    const other = await startFixture();
    expect((await f.callback('activity')).status).toBe(204);
    const task = await f.callback('task', 'agent_start_failed', other.agent);
    expect(task.status, task.diagnostic).toBe(500);
    expect((await snapshotOf(f))?.startup_failure_intent_json ?? null).toBeNull();
    expect(await f.runtime.__destroyAttempts()).toBe(0);
  });

  it('binds the signed failed agent even when a sibling was created before it', async () => {
    const f = await startFixture(true);
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    const intent = JSON.parse(String((await snapshotOf(f))?.startup_failure_intent_json));
    expect(intent.agentSessionId).toBe(f.agent);
    expect(await runSessionSleepSweep(testEnv)).toMatchObject({ slept: 0 });
    expect(await f.runtime.__snapshotRequest()).toBeUndefined();
  });

  it('requires runtime replacement before ordinary episode or agent rebinding can revoke startup authority', async () => {
    const f = await startFixture();
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    const db = drizzle(testEnv.DATABASE, { schema });
    expect(
      await scheduleSessionSnapshotSleep(db, testEnv, f.chat, new Date(), {
        sleepAfterMs: 0,
        allowIncomplete: true,
        startNewEpisode: true,
      })
    ).toBe(false);
    expect((await snapshotOf(f))?.startup_failure_intent_json).toEqual(expect.any(String));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runSessionSleepSweep(testEnv);
    await expectReleased(f);
    const next = await startFixture();
    expect((await next.callback('activity')).status).toBe(204);
    expect((await next.callback('task')).status).toBe(200);
    const replacement = `replacement-${next.agent}`;
    await seedAgentSession(replacement, next.workspace, next.user, { status: 'running' });
    const target = {
      workspaceId: next.workspace,
      nodeId: next.node,
      userId: next.user,
      projectId: next.project,
      chatSessionId: next.chat,
      agentSessionId: replacement,
      runtime: 'cf-container',
    };
    await expect(ensureSessionSnapshotForSleep(db, testEnv, target)).rejects.toThrow(
      'ownership conflict'
    );
    const incarnation = await env.DATABASE.prepare(
      'SELECT runtime_incarnation_id FROM nodes WHERE id=?'
    )
      .bind(next.node)
      .first<string>('runtime_incarnation_id');
    const recovering = await persistRuntimeRecovering(testEnv, {
      ...target,
      agentSessionId: next.agent,
      runtimeIncarnationId: incarnation,
    });
    expect(recovering).not.toBeNull();
    await ensureSessionSnapshotForSleep(db, testEnv, {
      workspaceId: next.workspace,
      nodeId: next.node,
      projectId: next.project,
      userId: next.user,
      chatSessionId: next.chat,
      agentSessionId: replacement,
      runtime: 'cf-container',
    });
    expect(await snapshotOf(next)).toMatchObject({
      startup_failure_intent_json: null,
      agent_session_id: replacement,
    });
  });

  it('does not grant fresh-harness preservation from generic failure error text', async () => {
    const f = await startFixture();
    expect((await f.callback('activity')).status).toBe(204);
    const task = await f.callback('task', 'agent_prompt_failed');
    expect(task.status, task.diagnostic).toBe(500);
    expect((await snapshotOf(f))?.startup_failure_intent_json ?? null).toBeNull();
    expect(await f.runtime.__destroyAttempts()).toBe(0);
  });

  it('defers a full page of retained siblings so the next sweep releases later compute', async () => {
    const held = [];
    for (let index = 0; index < 2; index++) {
      const f = await startFixture();
      expect((await f.callback('activity')).status).toBe(204);
      expect((await f.callback('task')).status).toBe(200);
      await seedAgentSession(`sibling-${f.agent}`, f.workspace, f.user, {
        status: 'running',
        agentType: 'openai-codex',
      });
      held.push({ fixture: f, before: await snapshotOf(f) });
    }
    const later = await startFixture();
    expect((await later.callback('activity')).status).toBe(204);
    expect((await later.callback('task')).status).toBe(200);
    const laterBefore = await snapshotOf(later);
    for (const { before } of held)
      expect(String(before!.sleep_after) < String(laterBefore!.sleep_after)).toBe(true);
    const sweepEnv = { ...testEnv, SESSION_SLEEP_SWEEP_BATCH_SIZE: '2' };
    await new Promise((resolve) => setTimeout(resolve, 5));
    const started = Date.now();
    expect(await runSessionSleepSweep(sweepEnv)).toMatchObject({
      selected: 2,
      deferred: 2,
      slept: 0,
      claimed: 0,
    });
    for (const { fixture: f, before } of held) {
      const after = await snapshotOf(f);
      expect(Date.parse(String(after!.sleep_after))).toBeGreaterThan(started);
      expect(after).toMatchObject({
        sleep_status: 'scheduled',
        sleep_attempts: before!.sleep_attempts,
        sleep_episode_failures: before!.sleep_episode_failures,
        startup_failure_intent_json: before!.startup_failure_intent_json,
        sleep_error: 'startup_preservation_runtime_or_sibling_changed',
      });
      expect(await f.runtime.inspectLifecycle()).toMatchObject({ status: 'running' });
      expect(await f.runtime.__snapshotRequest()).toBeUndefined();
      expect(await f.runtime.__destroyAttempts()).toBe(0);
    }
    const deferred = await Promise.all(held.map(({ fixture }) => snapshotOf(fixture)));
    // Other tests may leave unrelated candidates in this shared D1 fixture.
    expect(await runSessionSleepSweep(sweepEnv)).toMatchObject({ slept: 1 });
    await expectReleased(later);
    for (const [index, { fixture }] of held.entries())
      expect(await snapshotOf(fixture)).toEqual(deferred[index]);
  });

  it('refuses a stale incarnation grant without transferring startup authority', async () => {
    const f = await startFixture();
    expect((await f.callback('activity')).status).toBe(204);
    expect((await f.callback('task')).status).toBe(200);
    await env.DATABASE.prepare('UPDATE nodes SET runtime_incarnation_id=? WHERE id=?')
      .bind('replacement', f.node)
      .run();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await runSessionSleepSweep(testEnv)).toMatchObject({ slept: 0 });
    expect(await f.runtime.inspectLifecycle()).toMatchObject({ status: 'running' });
    expect(await f.runtime.__snapshotRequest()).toBeUndefined();
  });
});
