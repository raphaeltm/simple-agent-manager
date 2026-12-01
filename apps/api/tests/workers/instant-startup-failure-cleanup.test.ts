/** Runtime -> real callback route -> terminal cleanup -> exact container deletion.
 * The Go counterpart drives authenticated /start against an ACP peer that rejects
 * session/new; this suite consumes its pinned wire outcome without pre-writing
 * a failed task, stopped chat, error agent or deletion proof.
 */
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NodeLifecycle } from '../../src/durable-objects/node-lifecycle';
import type { PendingWorkspaceDeletion } from '../../src/durable-objects/node-lifecycle-workspace-deletion-support';
import type { NotificationService } from '../../src/durable-objects/notification';
import type { Env } from '../../src/env';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { agentActivityCallbackRoute } from '../../src/routes/projects/agent-activity-callback';
import { taskCallbackRoute } from '../../src/routes/tasks/callback';
import { fileTaskFailure } from '../../src/services/inbox/system-errors';
import { signCallbackToken } from '../../src/services/jwt';
import * as projectData from '../../src/services/project-data';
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

const testEnv = {
  ...env,
  CF_CONTAINER_ENABLED: 'true',
  TASK_RUN_CLEANUP_DELAY_MS: '0',
} as unknown as Env;

afterEach(() => vi.restoreAllMocks());

async function startFixture() {
  const suffix = crypto.randomUUID();
  const user = `user-${suffix}`;
  const project = `project-${suffix}`;
  const node = `node-${suffix}`;
  const workspace = `workspace-${suffix}`;
  const task = `task-${suffix}`;
  const agent = `agent-${suffix}`;
  await seedUser(user);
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
  await seedTask(task, project, user, {
    status: 'in_progress',
    taskMode: 'conversation',
    workspaceId: workspace,
  });
  await env.DATABASE.prepare('UPDATE tasks SET chat_session_id=? WHERE id=?')
    .bind(chat, task)
    .run();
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
  const runtime = testEnv.VM_AGENT_CONTAINER!.get(
    testEnv.VM_AGENT_CONTAINER!.idFromName(node.toLowerCase())
  ) as unknown as DurableObjectStub<VmAgentContainerTestDouble>;
  // The substituted runtime really owns live compute before cleanup begins.
  await runtime.__seedLifecycle('running');
  const lifecycle = testEnv.NODE_LIFECYCLE.get(
    testEnv.NODE_LIFECYCLE.idFromName(node)
  ) as DurableObjectStub<NodeLifecycle>;
  await runInDurableObject(lifecycle, async (instance) => {
    // Match the route environment: the pool default leaves Containers disabled.
    (instance.env as unknown as Record<string, string>).CF_CONTAINER_ENABLED = 'true';
  });
  async function callback(kind: 'activity' | 'task', errorMessage = 'agent_start_failed') {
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
                reason: 'Agent failed to start',
                errorMessage,
              }
        ),
      },
      testEnv,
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

async function expectReleased(f: Awaited<ReturnType<typeof startFixture>>) {
  expect(
    await env.DATABASE.prepare('SELECT status, error_message FROM tasks WHERE id=?')
      .bind(f.task)
      .first()
  ).toMatchObject({ status: 'failed', error_message: 'agent_start_failed' });
  expect(
    await env.DATABASE.prepare(
      'SELECT status, runtime_termination_confirmed_at FROM nodes WHERE id=?'
    )
      .bind(f.node)
      .first()
  ).toMatchObject({
    status: 'deleted',
    runtime_termination_confirmed_at: expect.any(String),
  });
  expect(
    await env.DATABASE.prepare('SELECT status, runtime_deletion_proof FROM workspaces WHERE id=?')
      .bind(f.workspace)
      .first()
  ).toMatchObject({
    status: 'deleted',
    runtime_deletion_proof: 'node_runtime_terminated',
  });
  expect(['stopped', 'error', 'completed']).toContain(
    await env.DATABASE.prepare('SELECT status FROM agent_sessions WHERE id=?')
      .bind(f.agent)
      .first<string>('status')
  );
  expect(await f.runtime.inspectLifecycle()).toMatchObject({ status: 'stopped' });
  expect(await f.queuedEntry()).toBeUndefined();
}

describe('Instant fresh startup failure callback', () => {
  it('releases compute when activity reports the auth failure before the task callback', async () => {
    const f = await startFixture();
    const activity = await f.callback('activity');
    expect(activity.status, activity.diagnostic).toBe(204);
    expect(
      await env.DATABASE.prepare('SELECT status FROM agent_sessions WHERE id=?')
        .bind(f.agent)
        .first<string>('status')
    ).toBe('error');
    const task = await f.callback('task');
    expect(task.status, task.diagnostic).toBe(200);
    await expectReleased(f);
    await expectFailureNotification(f);
  });

  it('releases compute when the task callback arrives first and refuses late activity', async () => {
    const f = await startFixture();
    const task = await f.callback('task');
    expect(task.status, task.diagnostic).toBe(200);
    const lateActivity = await f.callback('activity');
    expect(lateActivity.status, lateActivity.diagnostic).toBe(410);
    await expectReleased(f);
    await expectFailureNotification(f);
  });

  it('does not discard an established workspace after activity-first generic startup failure', async () => {
    const f = await startFixture();
    const activity = await f.callback('activity');
    expect(activity.status, activity.diagnostic).toBe(204);
    // Merely removing fresh-workspace authority does not guarantee snapshot
    // sleep: error activity has already made the only agent non-resumable.
    const task = await f.callback('task', 'agent_prompt_failed');
    expect(task.status, task.diagnostic).toBe(500);
    expect(await f.runtime.__destroyAttempts()).toBe(0);
    expect(await f.runtime.inspectLifecycle()).toMatchObject({ status: 'running' });
    expect(
      await env.DATABASE.prepare('SELECT status FROM workspaces WHERE id=?')
        .bind(f.workspace)
        .first<string>('status')
    ).toBe('running');
  });

  it('retains exact deletion authority after a runtime failure and releases stopping via the real alarm', async () => {
    const f = await startFixture();
    await f.runtime.__failDestroyAttempts(1);
    const task = await f.callback('task');
    expect(task.status, task.diagnostic).toBe(500);
    await expectFailureNotification(f);
    expect(await f.runtime.__destroyAttempts()).toBe(1);
    expect(await f.runtime.inspectLifecycle()).toMatchObject({ status: 'running' });
    expect(
      await env.DATABASE.prepare('SELECT status FROM workspaces WHERE id=?')
        .bind(f.workspace)
        .first<string>('status')
    ).toBe('stopping');
    const pending = await f.queuedEntry();
    expect(pending).toMatchObject({
      mode: 'explicit',
      nodeId: f.node,
      workspaceId: f.workspace,
      nodeRuntimeIncarnationId: expect.any(String),
      attemptCount: 1,
      deadLetteredAt: null,
    });
    // Move only the clock: the route created this exact intent and due index.
    // No failed task, stopping workspace, proof or retry deadline is hand-fed.
    const due = pending!.deleteAt;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(due + 1);
    await runInDurableObject(f.lifecycle, async (instance) => instance.alarm());
    await vi.waitFor(
      async () => {
        expect(await f.runtime.__destroyAttempts()).toBe(2);
        expect(await f.queuedEntry()).toBeUndefined();
      },
      { timeout: 5000, interval: 25 }
    );
    clock.mockRestore();
    await expectReleased(f);
    await expectFailureNotification(f);
  });
});
