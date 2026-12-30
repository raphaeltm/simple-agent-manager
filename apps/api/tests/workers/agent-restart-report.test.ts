/**
 * What SAM makes of a VM agent's reports after that agent restarted: the real callback route with a
 * real signed token, the ProjectData Durable Object and D1. The report's shape is the one
 * `session_restart_report.go` sends; `agent-restart-report-contract.json` pins it for both sides.
 */
import { env } from 'cloudflare:test';
import { Hono } from 'hono';
import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import contract from '../../../../packages/shared/tests/fixtures/agent-restart-report-contract.json';
import type { Env } from '../../src/env';
import { agentActivityCallbackRoute } from '../../src/routes/projects/agent-activity-callback';
import { AcpSessionActivityReportSchema } from '../../src/schemas/acp-sessions';
import { resetAcpActivityAdmissionForTests } from '../../src/services/acp-activity-admission';
import { __resetAdminSettingsCacheForTest } from '../../src/services/admin-settings-resolution';
import type { AgentRestartReport } from '../../src/services/agent-restart-report';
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

const testEnv = env as unknown as Env;
const app = new Hono<{ Bindings: Env }>().route('/api/projects', agentActivityCallbackRoute);
const MINUTE = 60_000;

async function seedChat(taskStatus: string | null) {
  const id = crypto.randomUUID();
  const chat = {
    projectId: `project-${id}`,
    userId: `user-${id}`,
    nodeId: `node-${id}`,
    workspaceId: `workspace-${id}`,
    agentSessionId: `agent-${id}`,
    taskId: `task-${id}`,
  };
  await seedUser(chat.userId);
  await seedInstallation(`installation-${id}`, chat.userId, { installationIdValue: `ext-${id}` });
  await seedProject(chat.projectId, chat.userId, `installation-${id}`);
  await seedNode(chat.nodeId, chat.userId);
  const chatSessionId = await projectData.createSession(
    testEnv,
    chat.projectId,
    chat.workspaceId,
    'Restarted'
  );
  if (taskStatus) {
    await seedTask(chat.taskId, chat.projectId, chat.userId, { chatSessionId, status: taskStatus });
  }
  await seedWorkspace(chat.workspaceId, chat.nodeId, chat.userId, {
    projectId: chat.projectId,
    chatSessionId,
    status: 'running',
  });
  await seedAgentSession(chat.agentSessionId, chat.workspaceId, chat.userId, {
    status: 'running',
    agentType: 'claude-code',
  });
  await projectData.createAcpSession(
    testEnv,
    chat.projectId,
    chatSessionId,
    'Work',
    'claude-code',
    null,
    0,
    chat.agentSessionId
  );
  for (const status of ['assigned', 'running'] as const) {
    await projectData.transitionAcpSession(testEnv, chat.projectId, chat.agentSessionId, status, {
      actorType: 'system',
      workspaceId: chat.workspaceId,
      nodeId: chat.nodeId,
    });
  }
  const token = await signCallbackToken(chat.workspaceId, testEnv, { callbackGeneration: null });
  async function post(body: Record<string, unknown>) {
    const response = await app.request(
      `/api/projects/${chat.projectId}/acp-sessions/${chat.agentSessionId}/activity`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: chat.nodeId, agentType: 'claude-code', ...body }),
      },
      testEnv
    );
    expect(response.status).toBe(204);
  }

  return {
    ...chat,
    chatSessionId,
    /** A report as an agent without restart reports sends it: no `agentRestart`. */
    plain: (activity: string) => post({ activity }),
    async report(
      activity: string,
      agentRestart: Partial<AgentRestartReport>,
      extra: { promptStartedAt?: number } = {}
    ) {
      await post({
        activity,
        ...extra,
        agentRestart: {
          startedAt: 1_000,
          attempt: 1,
          elapsedMs: 4_000,
          restored: activity === 'idle',
          ...agentRestart,
        },
      });
    },
    async messages() {
      const { messages } = await projectData.getMessages(testEnv, chat.projectId, chatSessionId);
      return messages.map((m) => ({ id: String(m.id), role: m.role, content: String(m.content) }));
    },
    async events() {
      const { events } = await projectData.listActivityEvents(
        testEnv,
        chat.projectId,
        'agent.restart',
        50,
        null,
        chatSessionId
      );
      return events.map((e) => JSON.parse(JSON.stringify(e.payload ?? null))).reverse();
    },
    state: () => projectData.getSessionState(testEnv, chat.projectId, chat.agentSessionId),
    session: () => projectData.getSession(testEnv, chat.projectId, chatSessionId),
  };
}

describe('reports after a restart of the VM agent', () => {
  it.each(['tryFailed', 'back', 'backDuringTurn', 'returnEnded'] as const)(
    'reads all of what the agent sends: %s',
    (name) => {
      expect(v.parse(AcpSessionActivityReportSchema, contract[name])).toEqual(contract[name]);
    }
  );

  // Rollout, new agent and an API that does not know restart reports yet: main's schema is this
  // one without `agentRestart`. Valibot objects drop unknown keys, so that API reads each report
  // as the plain activity it carries and answers it, and the agent's repeats end.
  it.each(['tryFailed', 'back', 'backDuringTurn'] as const)(
    'an API without restart reports reads %s as its plain activity',
    (name) => {
      const olderApi = v.omit(AcpSessionActivityReportSchema, ['agentRestart']);
      const plain: Record<string, unknown> = { ...contract[name] };
      delete plain.agentRestart;
      expect(v.parse(olderApi, contract[name])).toEqual(plain);
    }
  );

  beforeEach(() => resetAcpActivityAdmissionForTests());

  // Rollout, older agent and this API: an agent without restart reports sends plain activity,
  // again and again. That must neither show "Agent restarting" nor continue or announce anything.
  it('treats plain reports from an older agent as before', async () => {
    const chat = await seedChat('in_progress');
    await chat.plain('recovering');
    expect(await chat.state()).toMatchObject({
      activity: 'recovering',
      agentRestartStartedAt: null,
    });
    await chat.plain('prompting');
    await chat.plain('idle');
    await chat.plain('idle');
    expect(await chat.state()).toMatchObject({ activity: 'idle', agentRestartStartedAt: null });
    expect(await chat.events()).toEqual([]);
    expect(await chat.messages()).toEqual([]);
    expect(await chat.session()).toMatchObject({ status: 'active' });
  });

  // The owner stops a chat or puts it to sleep while it is on its way back: the agent then sends a
  // plain "idle" (`noteReturnEnded`). "Agent restarting" ends, and the chat is not told that its
  // agent could not be started.
  it('ends the restart of a chat that is no longer coming back, announcing nothing', async () => {
    const chat = await seedChat('in_progress');
    await chat.report('recovering', { attempt: 0, elapsedMs: 0 });
    expect((await chat.state()).agentRestartStartedAt).not.toBeNull();
    const eventsBefore = await chat.events();
    await chat.plain('idle');
    expect(await chat.state()).toMatchObject({ activity: 'idle', agentRestartStartedAt: null });
    expect(await chat.events()).toEqual(eventsBefore);
    expect(await chat.messages()).toEqual([]);
  });

  it('continues a cut-off turn once, however often the report is repeated', async () => {
    const chat = await seedChat('in_progress');
    const cutOffTurn = Date.now() - MINUTE;
    await chat.report('recovering', { attempt: 0, elapsedMs: 0 });
    expect(await chat.state()).toMatchObject({ activity: 'recovering' });
    expect(await chat.messages()).toEqual([]);

    await chat.report('idle', { cutOffTurn, cutOffTurns: [cutOffTurn] });
    await chat.report('idle', { cutOffTurn, cutOffTurns: [cutOffTurn] });
    const messages = await chat.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: `restart-continuation-${chat.agentSessionId}-${cutOffTurn}`,
      content: expect.stringContaining('restarted and cut off your last turn'),
    });
    // The person reads that the agent restarted, not that the chat woke up.
    const { messages: stored } = await projectData.getMessages(
      testEnv,
      chat.projectId,
      chat.chatSessionId
    );
    const notice = JSON.stringify(stored);
    expect(notice).toContain('session.agent_restarted');
    expect(notice).not.toContain('session.resumed');
  });

  it('says the agent restarted when nothing would deliver the continuation', async () => {
    const chat = await seedChat('in_progress');
    const previous = testEnv.DURABLE_PROMPT_DELIVERY_ENABLED;
    testEnv.DURABLE_PROMPT_DELIVERY_ENABLED = 'false';
    try {
      const cutOffTurn = Date.now() - MINUTE;
      await chat.report('idle', { cutOffTurn, cutOffTurns: [cutOffTurn] });
    } finally {
      testEnv.DURABLE_PROMPT_DELIVERY_ENABLED = previous;
    }
    const messages = await chat.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'system',
      content: expect.stringContaining('The SAM agent on this machine restarted'),
    });
    expect(messages[0]?.content).toContain('durable prompt delivery is disabled');
    // Not the wake's wording: this chat never slept.
    expect(messages[0]?.content).not.toContain('workspace was stopped');
  });

  // Every agent start reports `recovering`; only this report may make the chat say
  // "Agent restarting", so the restart's start time travels with it to the browser.
  it('marks the chat as restarting until the agent is back', async () => {
    const chat = await seedChat('in_progress');
    await chat.report('recovering', { attempt: 0, elapsedMs: 0, startedAt: 1_234 });
    expect(await chat.state()).toMatchObject({
      activity: 'recovering',
      agentRestartStartedAt: 1_234,
    });
    await chat.report('idle', { attempt: 1, startedAt: 1_234 });
    expect(await chat.state()).toMatchObject({ activity: 'idle', agentRestartStartedAt: null });
  });

  // The chat is back and its agent already took a message while the report was repeated: the
  // report settles the return and leaves the chat working on that message.
  it('settles a return reported while the chat is working, and keeps it working', async () => {
    const chat = await seedChat('in_progress');
    await chat.report('recovering', { attempt: 0, elapsedMs: 0, startedAt: 1_234 });
    const cutOffTurn = Date.now() - MINUTE;
    const promptStartedAt = Date.now() - 1_000;
    await chat.report(
      'prompting',
      { restored: true, startedAt: 1_234, cutOffTurn, cutOffTurns: [cutOffTurn] },
      { promptStartedAt }
    );
    expect(await chat.state()).toMatchObject({
      activity: 'prompting',
      agentRestartStartedAt: null,
    });
    const events = await chat.events();
    expect(events.at(-1)).toMatchObject({ outcome: 'continued', restored: true });
    expect(await chat.messages()).toHaveLength(1);
  });

  it('keeps every try and its reason', async () => {
    const chat = await seedChat('in_progress');
    await chat.report('recovering', { attempt: 0, elapsedMs: 0 });
    await chat.report('recovering', { attempt: 1, error: 'container is not running' });
    await chat.report('idle', { attempt: 2, elapsedMs: 21_000 });
    expect(await chat.events()).toMatchObject([
      { attempt: 0, outcome: 'returning' },
      { attempt: 1, outcome: 'returning', error: 'container is not running' },
      { attempt: 2, outcome: 'back', elapsedMs: 21_000 },
    ]);
    // Nothing was cut off, so nobody has to read about it.
    expect(await chat.messages()).toEqual([]);
  });

  it('stops continuing work that keeps being cut off, says why, and starts over after a finished turn', async () => {
    const chat = await seedChat('in_progress');
    const now = Date.now();
    const turns = [50, 30, 20, 10].map((minutes) => now - minutes * MINUTE);
    await chat.report('idle', {
      startedAt: 1,
      cutOffTurn: turns[2],
      cutOffTurns: turns.slice(0, 3),
    });
    await chat.report('idle', { startedAt: 2, cutOffTurn: turns[3], cutOffTurns: turns });
    const [third, fourth] = await chat.messages();
    expect(third?.content).toContain('Continue from where you were cut off');
    expect(fourth).toMatchObject({
      role: 'system',
      content: expect.stringContaining('4 times within 60 minutes'),
    });
    expect((await chat.events()).map((e) => e.outcome)).toEqual(['continued', 'not_continued']);

    // The agent forgets the list when it finishes a turn.
    await chat.report('idle', { startedAt: 3, cutOffTurn: now, cutOffTurns: [now] });
    expect((await chat.events()).at(-1)?.outcome).toBe('continued');
  });

  it('does not count turns that were cut off long ago', async () => {
    const chat = await seedChat('in_progress');
    const now = Date.now();
    const old = [300, 200, 100].map((minutes) => now - minutes * MINUTE);
    await chat.report('idle', { cutOffTurn: now, cutOffTurns: [...old, now] });
    expect((await chat.events()).at(-1)?.outcome).toBe('continued');
  });

  describe('with the continuation settings an admin changed', () => {
    const LIMIT = 'chat.restartContinuationLimit';
    const WINDOW = 'chat.restartContinuationWindowMinutes';
    async function set(key: string, value: string) {
      await env.DATABASE.prepare('INSERT INTO platform_settings (key, value) VALUES (?, ?)')
        .bind(key, value)
        .run();
      __resetAdminSettingsCacheForTest();
    }
    afterEach(async () => {
      await env.DATABASE.prepare('DELETE FROM platform_settings WHERE key IN (?, ?)')
        .bind(LIMIT, WINDOW)
        .run();
      __resetAdminSettingsCacheForTest();
    });

    it('stops at the limit the admin set, and counts in the window the admin set', async () => {
      await set(LIMIT, '1');
      await set(WINDOW, '30');
      const now = Date.now();

      // Two cut-off turns within 30 minutes: over a limit of 1 (the default limit of 3 continues).
      const tooOften = await seedChat('in_progress');
      await tooOften.report('idle', {
        cutOffTurn: now,
        cutOffTurns: [now - 20 * MINUTE, now],
      });
      expect((await tooOften.events()).at(-1)?.outcome).toBe('not_continued');
      expect((await tooOften.messages()).at(-1)?.content).toContain('2 times within 30 minutes');

      // The earlier turn is outside 30 minutes (inside the default 60), so only one counts.
      const longAgo = await seedChat('in_progress');
      await longAgo.report('idle', { cutOffTurn: now, cutOffTurns: [now - 45 * MINUTE, now] });
      expect((await longAgo.events()).at(-1)?.outcome).toBe('continued');
    });

    // The agent sends when each cut-off happened, and names the turn by when it began. A turn that
    // began long before the window and was cut off twice within it counts twice, not once.
    it('counts when restarts cut work off, not when the turns began', async () => {
      await set(LIMIT, '1');
      await set(WINDOW, '30');
      const now = Date.now();
      const longTurn = now - 90 * MINUTE;

      const twice = await seedChat('in_progress');
      await twice.report('idle', { cutOffTurn: longTurn, cutOffTurns: [now - MINUTE, now] });
      expect((await twice.events()).at(-1)?.outcome).toBe('not_continued');
      expect((await twice.messages()).at(-1)?.content).toContain('2 times within 30 minutes');

      // Control: one cut-off of that long turn is continued, and is counted once, not twice.
      const once = await seedChat('in_progress');
      await once.report('idle', { cutOffTurn: longTurn, cutOffTurns: [now] });
      expect((await once.events()).at(-1)?.outcome).toBe('continued');
    });

    // The agent repeats an unanswered report as it was, maybe a minute later, and a report can be
    // late. The window ends at the latest cut-off, so neither changes what SAM decides: the chat
    // that was told it is stopped is not continued by a repeat.
    it('decides the same however late a report arrives or how often it is repeated', async () => {
      await set(LIMIT, '1');
      await set(WINDOW, '1');
      const cutOff = Date.now() - 30_000;
      const chat = await seedChat('in_progress');
      const report = { cutOffTurn: cutOff, cutOffTurns: [cutOff - 50_000, cutOff] };
      await chat.report('idle', report);
      await chat.report('idle', report);
      expect((await chat.events()).map((e) => e.outcome)).toEqual([
        'not_continued',
        'not_continued',
      ]);
      const messages = await chat.messages();
      expect(messages).toHaveLength(1);
      expect(messages[0]?.content).toContain('2 times within 1 minutes');
    });

    it('never continues by itself when the limit is 0, and says so', async () => {
      await set(LIMIT, '0');
      const chat = await seedChat('in_progress');
      const now = Date.now();
      await chat.report('idle', { cutOffTurn: now, cutOffTurns: [now] });
      expect((await chat.events()).at(-1)?.outcome).toBe('not_continued');
      const [message] = await chat.messages();
      expect(message).toMatchObject({
        role: 'system',
        content: expect.stringContaining('does not continue such work by itself'),
      });
    });
  });

  // The chat with an open task lists no agent from now on, which ends its task; only a chat without
  // one is told that a message starts its agent again.
  it.each([
    ['in_progress', 'SAM ends the task of this chat'],
    [null, 'Send a message to try again'],
  ])(
    'tells a chat whose agent could not be started, with task %s, what happens next',
    async (status, next) => {
      const chat = await seedChat(status);
      const lost = { attempt: 10, restored: false, error: 'the credential was refused' };
      await chat.report('idle', lost);
      await chat.report('idle', lost);
      const messages = await chat.messages();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        role: 'system',
        content: expect.stringContaining('the credential was refused'),
      });
      expect(messages[0]?.content).toContain(next);
      expect(await chat.session()).toMatchObject({ status: 'active' });
    }
  );

  // A give-up the API reads after a newer report from the same chat: the chat is working, so
  // it is not told that its agent could not be started, and no give-up is kept.
  describe('with a give-up that arrives after a newer report', () => {
    afterEach(() => vi.useRealTimers());

    it('tells the working chat nothing', async () => {
      const chat = await seedChat('in_progress');
      const newer = Date.now();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(newer);
      await chat.report(
        'prompting',
        { restored: true, attempt: 2, startedAt: 1_234 },
        { promptStartedAt: newer - 1_000 }
      );
      vi.setSystemTime(newer - 5_000);
      await chat.report('idle', { restored: false, attempt: 10, startedAt: 1_234, error: 'gone' });

      expect(await chat.state()).toMatchObject({ activity: 'prompting' });
      expect(await chat.messages()).toEqual([]);
      expect((await chat.events()).map((e) => e.outcome)).toEqual(['back']);
    });
  });

  it('shows and keeps no secret that the reason of a failure quotes', async () => {
    const chat = await seedChat('in_progress');
    const token = `ghp_${'a'.repeat(36)}`;
    await chat.report('idle', {
      attempt: 10,
      restored: false,
      error: `fetch https://store.example/obj?X-Amz-Signature=abc123 failed with ${token}`,
    });
    const [message] = await chat.messages();
    expect(message?.content).toContain(
      'could not be started again: fetch https://store.example/obj'
    );
    const stored = JSON.stringify([await chat.messages(), await chat.events()]);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain('abc123');
  });

  it.each([null, 'completed'])('continues nothing for a chat whose task is %s', async (status) => {
    const chat = await seedChat(status);
    const cutOffTurn = Date.now();
    await chat.report('idle', { cutOffTurn, cutOffTurns: [cutOffTurn] });
    const messages = await chat.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toContain('Send a message to continue');
    expect((await chat.events()).at(-1)?.outcome).toBe('no_task');
  });
});
