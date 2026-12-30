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
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { ulid } from '../../src/lib/ulid';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { agentActivityCallbackRoute } from '../../src/routes/projects/agent-activity-callback';
import { taskCallbackRoute } from '../../src/routes/tasks/callback';
import { signCallbackToken } from '../../src/services/jwt';
import {
  endOwnMachineStartFailure,
  ownMachineFreshLaunch,
} from '../../src/services/own-machine-start-failure';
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
  nodeStatus?: string;
  /** The machine belongs to someone other than the workspace's owner. */
  foreignMachine?: boolean;
  /** What the TaskRunner recorded at launch; `null` leaves no TaskRunner state at all. */
  launch?: {
    fresh: boolean;
    agentSessionId?: string;
    workspaceId?: string;
    nodeId?: string;
  } | null;
  /** A message only a running agent writes (`AGENT_OUTPUT_ROLES`), in this role. */
  agentOutput?: 'assistant' | 'tool' | 'thinking' | 'plan';
  /** The agent session's D1 status when the callback lands; the machine's activity report sets `error`. */
  agentStatus?: string;
  /**
   * A save exists: the chat slept with its files kept on the machine, and this is a wake.
   * `this_workspace`: saved from this workspace under this chat. `earlier_workspace`: this chat was
   * saved from an earlier, since-deleted workspace. `other_chat`: this workspace was saved under
   * another chat.
   */
  savedBefore?: 'this_workspace' | 'earlier_workspace' | 'other_chat';
  /**
   * What the machine reported for this chat's ACP session through the real activity callback
   * before the start failure: `prompt` a turn running (`promptStartedAt`), `idle` only idle.
   */
  activityReported?: 'prompt' | 'idle';
  /** Another agent session was opened in this workspace before (or beside) the one that failed. */
  earlierAgent?: boolean;
  /** The workspace names a different chat than the task does. */
  workspaceChat?: string;
  /** Reading the launch record fails. */
  launchReadFails?: boolean;
  /** How the machine answers the deletion request. */
  deletionAnswer?: 'confirmed' | 'error';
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
  const machineOwner = options.foreignMachine ? `owner-${suffix}` : user;
  if (options.foreignMachine) await seedUser(machineOwner);
  await seedNode(node, machineOwner, {
    status: options.nodeStatus ?? 'running',
    nodeClass: options.nodeClass ?? 'user-owned',
  });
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
    chatSessionId: options.workspaceChat ?? chat,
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
  await seedAgentSession(agent, workspace, user, {
    status: options.agentStatus ?? 'error',
    agentType: 'opencode',
  });
  if (options.earlierAgent) {
    await seedAgentSession(`earlier-${suffix}`, workspace, user, {
      status: 'stopped',
      agentType: 'claude-code',
    });
  }
  if (options.savedBefore) {
    let savedWorkspace = workspace;
    let savedChat = chat;
    if (options.savedBefore === 'earlier_workspace') {
      savedWorkspace = ulid();
      // A chat names one workspace at a time (unique), so the deleted one no longer names it.
      await seedWorkspace(savedWorkspace, node, user, { projectId: project, status: 'deleted' });
    }
    if (options.savedBefore === 'other_chat') savedChat = `other-chat-${suffix}`;
    // What a sleep records (`session_snapshots`), on an own machine with the files kept there.
    await env.DATABASE.prepare(
      `INSERT INTO session_snapshots (id, project_id, workspace_id, node_id, user_id, chat_session_id,
         runtime, status, manifest_r2_key, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'node', 'ready', ?, ?)`
    )
      .bind(
        `snapshot-${suffix}`,
        project,
        savedWorkspace,
        node,
        user,
        savedChat,
        `snapshots/${suffix}/manifest.json`,
        new Date(Date.now() + 86_400_000).toISOString()
      )
      .run();
  }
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
    await projectData.persistMessage(testEnv, project, chat, options.agentOutput, 'ok', null);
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
          nodeId: launch.nodeId ?? node,
          workspaceId: launch.workspaceId ?? workspace,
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
        if (options.deletionAnswer === 'error') {
          return Response.json({ error: 'busy' }, { status: 503 });
        }
        const asked = (await request.json()) as Record<string, unknown>;
        return Response.json({ ...asked, success: true, physicalDeleted: true });
      }
      return Response.json({ success: true });
    })
  );

  const routeEnv: Env = options.launchReadFails
    ? ({
        ...testEnv,
        TASK_RUNNER: {
          idFromName: (name: string) => testEnv.TASK_RUNNER.idFromName(name),
          get: () => ({
            getStatus: async () => {
              throw new Error('launch record read failed');
            },
          }),
        },
      } as unknown as Env)
    : testEnv;
  const token = await signCallbackToken(workspace, testEnv, { callbackGeneration: null });
  const app = new Hono<{ Bindings: Env }>();
  app.onError((error, c) => handleAppError(error, c));
  app.route('/api/projects', agentActivityCallbackRoute);
  app.route('/api/projects', taskCallbackRoute);

  if (options.activityReported) {
    // An earlier run of this agent in this chat, reported the way the machine reports it
    // (`reportActivity`, the activity callback), and ended before this start failure.
    const acpSession = `acp-${suffix}`;
    await projectData.createAcpSession(
      testEnv,
      project,
      chat,
      'Earlier turn',
      'opencode',
      null,
      0,
      acpSession
    );
    await projectData.transitionAcpSession(testEnv, project, acpSession, 'assigned', {
      actorType: 'system',
      workspaceId: workspace,
      nodeId: node,
    });
    await projectData.transitionAcpSession(testEnv, project, acpSession, 'running', {
      actorType: 'vm-agent',
      actorId: node,
    });
    const startedAt = Date.now() - 60_000;
    const reports =
      options.activityReported === 'prompt'
        ? [
            { activity: 'prompting', nodeId: node, promptStartedAt: startedAt },
            { activity: 'idle', nodeId: node },
          ]
        : [{ activity: 'idle', nodeId: node }];
    for (const report of reports) {
      const execution = createExecutionContext();
      const response = await app.request(
        `/api/projects/${project}/acp-sessions/${acpSession}/activity`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(report),
        },
        routeEnv,
        execution
      );
      await waitOnExecutionContext(execution);
      expect(response.status, await response.text()).toBeLessThan(300);
    }
    requests.length = 0;
  }

  /** `priorPrompt` is what the machine says beside a start failure; `{}` is an older machine program. */
  async function failedCallback(
    errorMessage = 'agent_start_failed',
    startupAgentSessionId: string | null = agent,
    priorPrompt: { priorPromptAccepted?: unknown } = { priorPromptAccepted: false }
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
          ...(errorMessage === 'agent_start_failed' && startupAgentSessionId
            ? { startupAgentSessionId }
            : {}),
          ...(errorMessage === 'agent_start_failed' ? priorPrompt : {}),
        }),
      },
      routeEnv,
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

  async function taskRow() {
    return env.DATABASE.prepare('SELECT status, error_message FROM tasks WHERE id=?')
      .bind(task)
      .first<{ status: string; error_message: string | null }>();
  }

  /** Workspace rows left on the machine. */
  async function machineWorkspaces() {
    const row = await env.DATABASE.prepare(
      "SELECT count(*) AS n FROM workspaces WHERE node_id=? AND status NOT IN ('deleted')"
    )
      .bind(node)
      .first<{ n: number }>();
    return row?.n ?? -1;
  }

  return {
    project,
    chat,
    task,
    agent,
    node,
    workspace,
    failedCallback,
    workspaceRow,
    taskRow,
    machineWorkspaces,
    deletions,
    stops,
  };
}

/** Today's path: the old stop request, a stopped workspace, and no deletion yet. */
async function expectTodaysPath(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.stops()).toHaveLength(1);
  expect(f.deletions()).toHaveLength(0);
  expect(await f.workspaceRow()).toMatchObject({ status: 'stopped', runtime_deletion_proof: null });
}

/** Kept: no deletion was asked of the machine, so its files stay, and the row stays. */
async function expectKept(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.deletions()).toHaveLength(0);
  expect(await f.workspaceRow()).not.toBeNull();
}

/** Why SAM kept a workspace after a start failure (`own_machine_start_failure.kept`). */
function recordKeptReasons(): () => string[] {
  const written = vi.spyOn(console, 'log');
  return () =>
    written.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('own_machine_start_failure.kept'))
      .map((line) => (JSON.parse(line) as { reason: string }).reason);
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
    // The slot is free: no workspace row is left on the machine.
    expect(await f.machineWorkspaces()).toBe(0);
    // The task is failed, with the machine's reason.
    expect(await f.taskRow()).toMatchObject({
      status: 'failed',
      error_message: 'agent_start_failed',
    });
    // The chat is failed and still readable, with the reason the agent did not start.
    const session = await projectData.getSession(testEnv, f.project, f.chat);
    expect(session?.status).toBe('failed');
    const { messages } = await projectData.getMessages(testEnv, f.project, f.chat, 50);
    const texts = messages.map((m: { content: string }) => m.content);
    expect(texts).toContain('Agent startup failed because its provider connection is missing.');
    // Nothing was lost, so the chat does not say so.
    expect(texts.some((t: string) => t.includes('could not preserve'))).toBe(false);
  });

  // The machine reports the session's error separately and concurrently (`applyErrorFailureFanout`).
  // When this callback lands first the agent session is still `running`, which makes the failed-task
  // save wait; the decision is taken before that save, so the order does not matter.
  it('ends the workspace even when the callback arrives before the session’s error report', async () => {
    const f = await fixture({ agentStatus: 'running' });

    expect((await f.failedCallback()).status).toBe(200);
    expect(f.deletions()).toHaveLength(1);
    expect(await f.workspaceRow()).toBeNull();
  });

  // Only an exact `false` ends a workspace. A machine program from before the field sends none (rule
  // 54), and the report is still accepted: the task fails with its reason either way.
  it.each([
    ['is missing', {}, 'prompt_state_not_reported'],
    ['is null', { priorPromptAccepted: null }, 'prompt_state_not_reported'],
    ['is the text "false"', { priorPromptAccepted: 'false' }, 'prompt_state_not_reported'],
    ['is 0', { priorPromptAccepted: 0 }, 'prompt_state_not_reported'],
    ['is true', { priorPromptAccepted: true }, 'prompt_accepted'],
  ])(
    'keeps the workspace when the machine’s word on earlier prompts %s',
    async (_name, priorPrompt, reason) => {
      const f = await fixture();
      const keptReasons = recordKeptReasons();

      const response = await f.failedCallback('agent_start_failed', f.agent, priorPrompt);

      expect(response.status, response.text).toBe(200);
      expect(keptReasons()).toEqual([reason]);
      await expectTodaysPath(f);
      expect(await f.taskRow()).toMatchObject({
        status: 'failed',
        error_message: 'agent_start_failed',
      });
    }
  );

  // The machine's answer is lost on the way back, and it repeats the report after the task failed.
  it('ends the workspace for a repeated report of the same start failure', async () => {
    const f = await fixture();
    await env.DATABASE.prepare("UPDATE tasks SET status='failed', error_message=? WHERE id=?")
      .bind('agent_start_failed', f.task)
      .run();

    expect((await f.failedCallback()).status).toBe(200);
    expect(f.deletions()).toHaveLength(1);
    expect(await f.workspaceRow()).toBeNull();
  });

  // The one outcome this change must make impossible: an explicit, files-not-kept deletion of a
  // workspace holding earlier work. A wake restores a saved chat, so a save marks earlier work
  // whatever the launch record says (here it claims fresh, the worst case).
  // Each half of the save check alone: the chat saved from an earlier workspace, and this workspace
  // saved under another chat.
  it.each([
    ['this chat from this workspace', 'this_workspace'],
    ['this chat from an earlier workspace', 'earlier_workspace'],
    ['this workspace under another chat', 'other_chat'],
  ] as const)(
    'keeps a woken workspace and its files when a save of %s exists, even if the launch record says fresh',
    async (_name, savedBefore) => {
      const f = await fixture({ savedBefore });

      expect((await f.failedCallback()).status).toBe(200);
      await expectTodaysPath(f);
    }
  );

  it('keeps a workspace another agent session used, even if the launch record says fresh', async () => {
    const f = await fixture({ earlierAgent: true });

    expect((await f.failedCallback()).status).toBe(200);
    await expectTodaysPath(f);
  });

  it('keeps the workspace when its machine is not its owner’s', async () => {
    const f = await fixture({ foreignMachine: true });

    expect((await f.failedCallback()).status).toBe(200);
    // Today's path: the workspace is marked stopped, with no deletion queued. (The machine is
    // sent nothing either way: SAM asks nothing of a machine its workspace's owner does not own.)
    expect(f.deletions()).toHaveLength(0);
    expect(await f.workspaceRow()).toMatchObject({ status: 'stopped' });
  });

  // The route refuses a callback from a machine being removed before cleanup runs, so the facts
  // read's own status check is a second line behind it.
  it('keeps the workspace when its machine is being removed', async () => {
    const f = await fixture({ nodeStatus: 'destroying' });

    expect((await f.failedCallback()).status).toBe(410);
    await expectKept(f);
  });

  it('keeps the workspace when the workspace and the task name different chats', async () => {
    const f = await fixture({ workspaceChat: `other-chat-${crypto.randomUUID()}` });

    expect((await f.failedCallback()).status).toBe(200);
    await expectKept(f);
  });

  it.each([
    ['workspace', { fresh: true, workspaceId: 'another-workspace' }],
    ['machine', { fresh: true, nodeId: 'another-node' }],
  ])('keeps today’s path when the launch record names another %s', async (_name, launch) => {
    const f = await fixture({ launch });

    expect((await f.failedCallback()).status).toBe(200);
    await expectTodaysPath(f);
  });

  it('keeps the workspace when the launch record cannot be read', async () => {
    const f = await fixture({ launchReadFails: true });

    expect((await f.failedCallback()).status).toBe(200);
    await expectKept(f);
  });

  // A deletion the machine has not confirmed stays queued with its retries; today's stop is not
  // sent on top of it.
  it('leaves an unconfirmed deletion to its retries', async () => {
    const f = await fixture({ deletionAnswer: 'error' });

    expect((await f.failedCallback()).status).toBe(200);
    expect(f.deletions().length).toBeGreaterThanOrEqual(1);
    expect(f.stops()).toHaveLength(0);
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

  // The field is optional in the callback schema, but the machine always sends it with this name
  // (`reportInitialAgentStartFailure`). Without it the existing Instant check refuses the callback
  // before anything here runs (`queueInstantStartupFailureSleep`), and nothing is deleted.
  it('deletes nothing for a start failure that names no agent session', async () => {
    const f = await fixture();

    expect((await f.failedCallback('agent_start_failed', null)).status).toBe(500);
    expect(f.deletions()).toHaveLength(0);
    expect(await f.workspaceRow()).not.toBeNull();
  });

  // A turn that only called tools and edited files wrote no assistant text.
  it.each(['assistant', 'tool', 'thinking', 'plan'] as const)(
    'keeps today’s path when the chat holds %s output',
    async (agentOutput) => {
      const f = await fixture({ agentOutput });

      expect((await f.failedCallback()).status).toBe(200);
      await expectTodaysPath(f);
    }
  );

  // Backstop: the machine's turn report keeps the files even beside `priorPromptAccepted: false`.
  it('keeps today’s path when the machine reported a prompt running in this chat', async () => {
    const f = await fixture({ activityReported: 'prompt' });

    expect((await f.failedCallback()).status).toBe(200);
    await expectTodaysPath(f);
  });

  // Control: an ACP session that only ever reported idle ran no turn, and does not keep the files.
  it('still ends the workspace when the machine only ever reported the chat idle', async () => {
    const f = await fixture({ activityReported: 'idle' });

    expect((await f.failedCallback()).status).toBe(200);
    expect(f.deletions()).toHaveLength(1);
    expect(await f.workspaceRow()).toBeNull();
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
      priorPromptAccepted: false,
    });
    await expectTodaysPath(f);
  });
});

describe('own-machine start failure pieces against real D1', () => {
  // The positive launch decision reads D1 itself; every other test hand-seeds its result.
  it.each([
    ['a live own machine', 'user-owned', 'running', true],
    ['a rented VM', 'managed', 'running', false],
    ['an own machine being removed', 'user-owned', 'destroying', false],
  ] as const)('launches %s fresh: %s', async (_name, nodeClass, status, expected) => {
    const suffix = crypto.randomUUID();
    await seedUser(`user-${suffix}`);
    await seedNode(`node-${suffix}`, `user-${suffix}`, { status, nodeClass });

    expect(
      await ownMachineFreshLaunch(testEnv, { nodeId: `node-${suffix}`, attachmentCount: 0 })
    ).toBe(expected);
  });

  // A failed read sends no fresh flag (today's path), never a flag the read did not establish.
  it('does not launch fresh when the machine read fails', async () => {
    const brokenEnv = {
      ...testEnv,
      DATABASE: {
        prepare: () => {
          throw new Error('D1 unavailable');
        },
      },
    } as unknown as Env;

    expect(await ownMachineFreshLaunch(brokenEnv, { nodeId: 'any-node', attachmentCount: 0 })).toBe(
      false
    );
  });

  // Cleanup a project member asks for is scoped to that member: someone else's workspace is never
  // ended this way, whatever else holds.
  it('does not end another person’s workspace for a caller-scoped cleanup', async () => {
    const f = await fixture();
    await env.DATABASE.prepare("UPDATE tasks SET status='failed', error_message=? WHERE id=?")
      .bind('agent_start_failed', f.task)
      .run();

    // Refused (the existing owner check of the failed-task save), and nothing is deleted.
    await expect(
      cleanupTerminalTaskResources(testEnv, f.task, {
        status: 'failed',
        signedStartupFailure: true,
        startupAgentSessionId: f.agent,
        priorPromptAccepted: false,
        requiredUserId: `someone-else-${crypto.randomUUID()}`,
      })
    ).rejects.toThrow('owner mismatch');
    expect(f.deletions()).toHaveLength(0);
    expect(await f.workspaceRow()).not.toBeNull();
  });

  // Control for the case above: the same direct call scoped to the owner ends it.
  it('ends the workspace for the same cleanup scoped to its owner', async () => {
    const f = await fixture();
    await env.DATABASE.prepare("UPDATE tasks SET status='failed', error_message=? WHERE id=?")
      .bind('agent_start_failed', f.task)
      .run();
    const owner = await env.DATABASE.prepare('SELECT user_id FROM workspaces WHERE id=?')
      .bind(f.workspace)
      .first<{ user_id: string }>();

    await cleanupTerminalTaskResources(testEnv, f.task, {
      status: 'failed',
      signedStartupFailure: true,
      startupAgentSessionId: f.agent,
      priorPromptAccepted: false,
      requiredUserId: owner!.user_id,
    });
    expect(f.deletions()).toHaveLength(1);
    expect(await f.workspaceRow()).toBeNull();
  });

  // The caller's last ownership check runs before anything is asked of the machine.
  it('asks nothing of the machine when the caller’s last check fails', async () => {
    const f = await fixture();
    const db = drizzle(testEnv.DATABASE, { schema });
    const workspace = await db.query.workspaces.findFirst({
      where: eq(schema.workspaces.id, f.workspace),
    });

    await expect(
      endOwnMachineStartFailure(testEnv, db, {
        task: { id: f.task },
        workspace: workspace!,
        beforeSideEffect: async () => {
          throw new Error('callback identity no longer current');
        },
      })
    ).rejects.toThrow('callback identity no longer current');
    expect(f.deletions()).toHaveLength(0);
    expect(await f.workspaceRow()).not.toBeNull();
  });

  // The workspace changed hands between the decision and the deletion: nothing is deleted, and the
  // caller is told so, so it stops what is there now instead.
  it('reports a fenced deletion as not ended', async () => {
    const f = await fixture();
    const db = drizzle(testEnv.DATABASE, { schema });
    const workspace = await db.query.workspaces.findFirst({
      where: eq(schema.workspaces.id, f.workspace),
    });
    await env.DATABASE.prepare('UPDATE workspaces SET node_id=NULL WHERE id=?')
      .bind(f.workspace)
      .run();

    expect(
      await endOwnMachineStartFailure(testEnv, db, { task: { id: f.task }, workspace: workspace! })
    ).toBe(false);
    expect(f.deletions()).toHaveLength(0);
    expect(await f.workspaceRow()).not.toBeNull();
  });
});
