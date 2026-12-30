/**
 * A task whose agent never started on a person's own machine ends its workspace.
 *
 * Real callback route, real D1, the real ProjectData and NodeLifecycle objects and the real
 * TaskRunner object (its state is what the launch step records). Only the machine is faked, at
 * the fetch boundary. The node class is the row's own `node_class`; the launch record is the
 * TaskRunner's, never a field of the callback.
 */
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import { ulid } from '../../src/lib/ulid';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { taskCallbackRoute } from '../../src/routes/tasks/callback';
import { signCallbackToken } from '../../src/services/jwt';
import * as projectData from '../../src/services/project-data';
import { cleanupTerminalTaskResources } from '../../src/services/task-terminal-cleanup';
import {
  seedAgentSession,
  seedInstallation,
  seedNode,
  seedProject,
  seedTask,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';

const testEnv = { ...env, TASK_RUN_CLEANUP_DELAY_MS: '0' } as unknown as Env;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

interface MachineRequest {
  method: string;
  path: string;
  body: string;
}

interface FixtureOptions {
  nodeClass?: 'managed' | 'user-owned';
  /** What the TaskRunner recorded at launch; `undefined` leaves no TaskRunner state at all. */
  launch?: { fresh: boolean; agentSessionId?: string } | null;
  agentOutput?: boolean;
}

async function fixture(options: FixtureOptions = {}) {
  const suffix = crypto.randomUUID();
  const user = `user-${suffix}`;
  const project = `project-${suffix}`;
  const node = `node-${suffix}`;
  const workspace = ulid();
  const task = `task-${suffix}`;
  const agent = `agent-${suffix}`;
  await seedUser(user);
  await seedInstallation(`install-${suffix}`, user);
  await seedProject(project, user, `install-${suffix}`);
  await seedNode(node, user, { status: 'running', nodeClass: options.nodeClass ?? 'user-owned' });
  await env.DATABASE.prepare('UPDATE nodes SET runtime_incarnation_id=? WHERE id=?')
    .bind(`incarnation-${suffix}`, node)
    .run();
  const chat = await projectData.createSession(
    testEnv,
    project,
    workspace,
    'Start failure',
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
    taskMode: 'task',
    workspaceId: workspace,
  });
  await env.DATABASE.prepare('UPDATE tasks SET chat_session_id=? WHERE id=?')
    .bind(chat, task)
    .run();
  // The machine marks the agent session failed when its selection fails (`MarkError`).
  await seedAgentSession(agent, workspace, user, { status: 'error', agentType: 'opencode' });
  // What a person and the machine write before any agent runs: the task's message and the notice.
  await projectData.persistMessage(
    testEnv,
    project,
    chat,
    'user',
    'Reply with the single word ok.',
    null
  );
  await projectData.persistMessage(
    testEnv,
    project,
    chat,
    'system',
    'Agent startup failed because its provider connection is missing.',
    null
  );
  if (options.agentOutput) {
    await projectData.persistMessage(testEnv, project, chat, 'assistant', 'ok', null);
  }
  const launch = options.launch === undefined ? { fresh: true } : options.launch;
  if (launch) {
    const runner = testEnv.TASK_RUNNER.get(testEnv.TASK_RUNNER.idFromName(task));
    await runInDurableObject(runner, async (_instance, state) => {
      await state.storage.put('state', {
        taskId: task,
        projectId: project,
        userId: user,
        config: {},
        stepResults: {
          nodeId: node,
          workspaceId: workspace,
          chatSessionId: chat,
          agentSessionId: launch.agentSessionId ?? agent,
          agentStarted: true,
          ownMachineFreshLaunch: launch.fresh,
          mcpToken: null,
        },
      });
    });
  }

  const requests: MachineRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      requests.push({ method: request.method, path, body: await request.clone().text() });
      if (request.method === 'DELETE' && path === `/workspaces/${workspace}/physical-deletion`) {
        // The machine confirms the exact incarnation it was asked to delete.
        const asked = (await request.json()) as Record<string, unknown>;
        return Response.json({ ...asked, success: true, physicalDeleted: true });
      }
      return Response.json({ success: true });
    })
  );

  const token = await signCallbackToken(workspace, testEnv, { callbackGeneration: null });
  const app = new Hono<{ Bindings: Env }>();
  app.onError((error, c) => handleAppError(error, c));
  app.route('/api/projects', taskCallbackRoute);

  async function failedCallback(
    errorMessage = 'agent_start_failed',
    startupAgentSessionId = agent
  ) {
    const execution = createExecutionContext();
    const response = await app.request(
      `/api/projects/${project}/tasks/${task}/status/callback`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toStatus: 'failed',
          reason: 'Agent failed to start',
          errorMessage,
          ...(errorMessage === 'agent_start_failed' ? { startupAgentSessionId } : {}),
        }),
      },
      testEnv,
      execution
    );
    const text = await response.text();
    await waitOnExecutionContext(execution);
    return { status: response.status, text };
  }

  async function workspaceRow() {
    return env.DATABASE.prepare('SELECT status, runtime_deletion_proof FROM workspaces WHERE id=?')
      .bind(workspace)
      .first<{ status: string; runtime_deletion_proof: string | null }>();
  }

  const deletions = () =>
    requests.filter(
      (r) => r.method === 'DELETE' && r.path === `/workspaces/${workspace}/physical-deletion`
    );
  const stops = () =>
    requests.filter((r) => r.method === 'POST' && r.path === `/workspaces/${workspace}/stop`);

  return { project, chat, task, agent, workspace, failedCallback, workspaceRow, deletions, stops };
}

/** Today's path: the old stop request, a stopped workspace, and no deletion yet. */
async function expectTodaysPath(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.stops()).toHaveLength(1);
  expect(f.deletions()).toHaveLength(0);
  expect(await f.workspaceRow()).toMatchObject({ status: 'stopped', runtime_deletion_proof: null });
}

describe('failed callback for an own-machine task whose agent never started', () => {
  it('ends the workspace with the deletion a person’s Delete requests', async () => {
    const f = await fixture();

    const response = await f.failedCallback();

    expect(response.status, response.text).toBe(200);
    const deletions = f.deletions();
    expect(deletions).toHaveLength(1);
    // Explicit: the machine keeps no files (`server.go`, kept only for an automatic deletion).
    expect(JSON.parse(deletions[0]!.body)).toMatchObject({ deletionMode: 'explicit' });
    expect(f.stops()).toHaveLength(0);
    // Confirmed: the row goes, as after a person's Delete (`cleanupWorkspaceForDeletion`).
    expect(await f.workspaceRow()).toBeNull();
    // The chat still says what happened.
    const session = await projectData.getSession(testEnv, f.project, f.chat);
    expect(session?.status).toBe('failed');
  });

  it('keeps today’s path on a rented VM with the same callback and launch record', async () => {
    const f = await fixture({ nodeClass: 'managed' });

    const response = await f.failedCallback();

    expect(response.status, response.text).toBe(200);
    await expectTodaysPath(f);
  });

  it('keeps today’s path when the API did not launch the agent as fresh', async () => {
    const f = await fixture({ launch: { fresh: false } });

    expect((await f.failedCallback()).status).toBe(200);
    await expectTodaysPath(f);
  });

  it('keeps today’s path when no launch was recorded at all', async () => {
    const f = await fixture({ launch: null });

    expect((await f.failedCallback()).status).toBe(200);
    await expectTodaysPath(f);
  });

  it('keeps today’s path when the start failure names an agent the API did not launch', async () => {
    const f = await fixture({ launch: { fresh: true, agentSessionId: 'another-agent' } });

    expect((await f.failedCallback()).status).toBe(200);
    await expectTodaysPath(f);
  });

  it('keeps today’s path when the chat holds agent output', async () => {
    const f = await fixture({ agentOutput: true });

    expect((await f.failedCallback()).status).toBe(200);
    await expectTodaysPath(f);
  });

  // Divergence (rule 74): no agent output has reached the chat yet, but the machine says a prompt
  // ran. Its messages may still be in the machine's outbox, so "no output" alone must not end it.
  it('keeps today’s path for a failed prompt even before any output arrived', async () => {
    const f = await fixture();

    expect((await f.failedCallback('agent_prompt_failed')).status).toBe(200);
    await expectTodaysPath(f);
  });

  // The task is already failed under another name, and its workspace still accepts callbacks (a
  // cleanup that was cut short). The repeated callback re-runs cleanup with the stored name, and a
  // start failure arriving then does not rename it.
  it('keeps today’s path when the task already failed for another reason', async () => {
    const f = await fixture();
    await env.DATABASE.prepare("UPDATE tasks SET status='failed', error_message=? WHERE id=?")
      .bind('agent_prompt_failed', f.task)
      .run();

    expect((await f.failedCallback('agent_start_failed')).status).toBe(200);
    await expectTodaysPath(f);
  });

  // Owner requests and sweeps reach the same cleanup without the signed callback: a stored error
  // text alone never ends a workspace.
  it('keeps today’s path for a stored start-failure name outside the signed callback', async () => {
    const f = await fixture();
    await env.DATABASE.prepare("UPDATE tasks SET status='failed', error_message=? WHERE id=?")
      .bind('agent_start_failed', f.task)
      .run();

    await cleanupTerminalTaskResources(testEnv, f.task, {
      status: 'failed',
      startupAgentSessionId: f.agent,
    });
    await expectTodaysPath(f);
  });
});
