/**
 * What SAM does when a VM agent says how a chat came back after a restart of that agent.
 *
 * The VM agent opens the chats of its VM again by itself (`session_restart_resume.go` in
 * `packages/vm-agent`) and reports each try with the chat's activity. SAM keeps every try as an
 * `agent.restart` activity event, continues a turn the restart cut off, and says in the chat what a
 * person would otherwise have to guess: that the agent could not be started, or why SAM did not
 * continue the work.
 */
import { TASK_TERMINAL_STATUSES } from '@simple-agent-manager/shared';
import { and, eq, notInArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { resolveAdminSettingDetailsMany } from './admin-settings';
import {
  DEFAULT_RESTART_CONTINUATION_LIMIT,
  DEFAULT_RESTART_CONTINUATION_WINDOW_MINUTES,
} from './agent-restart-settings';
import * as projectDataService from './project-data';
import { queueRestoredSessionPrompt } from './restored-session-prompt';
import { agentRestartNotice, safeNotice } from './sam-notice-builders';
import { redactSecretPatterns, redactUrlQueryStrings } from './secret-redaction';
import { AGENT_RESTART_CONTINUE_PROMPT } from './session-sleep-fallback-messages';

export const AGENT_RESTART_EVENT_TYPE = 'agent.restart';

export interface AgentRestartReport {
  /** When the new agent began to bring the chat back (Unix ms); names one return of the chat. */
  startedAt: number;
  /** 0 announces the chat, before the machine's own setup has finished. */
  attempt: number;
  elapsedMs: number;
  restored: boolean;
  /** Why the last try failed. */
  error?: string;
  /** When the turn began that the restart cut off, until SAM has acknowledged it. */
  cutOffTurn?: number;
  /** All turns that restarts cut off since the chat last finished one. */
  cutOffTurns?: number[];
}

export interface AgentRestartReportInput {
  projectId: string;
  agentSessionId: string;
  chatSessionId: string;
  workspaceId: string | null;
  nodeId: string;
  /** `idle` settles the return: the chat is back, or was given up. */
  activity: string;
  report: AgentRestartReport;
}

async function continuationLimits(env: Env): Promise<{ limit: number; windowMinutes: number }> {
  const [limit, windowMinutes] = await resolveAdminSettingDetailsMany(env, [
    'chat.restartContinuationLimit',
    'chat.restartContinuationWindowMinutes',
  ]);
  return {
    limit: typeof limit?.value === 'number' ? limit.value : DEFAULT_RESTART_CONTINUATION_LIMIT,
    windowMinutes:
      typeof windowMinutes?.value === 'number'
        ? windowMinutes.value
        : DEFAULT_RESTART_CONTINUATION_WINDOW_MINUTES,
  };
}

/** The message id is fixed per event, so a report the agent repeats shows once. */
async function tell(input: AgentRestartReportInput, env: Env, id: string, text: string) {
  await projectDataService.persistMessage(
    env,
    input.projectId,
    input.chatSessionId,
    'system',
    text,
    null,
    id
  );
}

type Outcome = 'returning' | 'back' | 'given_up' | 'continued' | 'not_continued' | 'no_task';

/** The chat's task that has not ended, if any. */
async function openTask(env: Env, input: AgentRestartReportInput) {
  return drizzle(env.DATABASE, { schema })
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.projectId, input.projectId),
        eq(schema.tasks.chatSessionId, input.chatSessionId),
        notInArray(schema.tasks.status, [...TASK_TERMINAL_STATUSES])
      )
    )
    .get();
}

/**
 * A chat whose agent could not be started again lists no agent on its machine. For a chat with an
 * open task that is how any stopped agent looks, and the task sweep ends the task
 * (`task_agent_host_stopped`, `scheduled/stuck-tasks.ts`), so the chat is not told it can go on.
 * Without a task, the next message starts the chat's agent again (`resumeForPrompt` in
 * `packages/vm-agent/internal/server/session_restart_resume.go`).
 */
async function tellGivenUp(env: Env, input: AgentRestartReportInput, report: AgentRestartReport) {
  const reason = report.error ? `: ${report.error}` : '';
  const next = (await openTask(env, input))
    ? 'SAM ends the task of this chat, as it does whenever the agent of a chat has stopped.'
    : 'The workspace and its files are unchanged. Send a message to try again.';
  await tell(
    input,
    env,
    `agent-restart-${input.agentSessionId}-${report.startedAt}`,
    `The SAM agent on this machine restarted, and this chat's agent could not be started again${reason}. ${next}`
  );
}

async function continueCutOffTurn(
  env: Env,
  input: AgentRestartReportInput,
  cutOffTurn: number
): Promise<Outcome> {
  const deliveryId = `restart-continuation-${input.agentSessionId}-${cutOffTurn}`;
  const task = await openTask(env, input);
  if (!task) {
    await tell(
      input,
      env,
      `${deliveryId}-stopped`,
      'The SAM agent on this machine restarted and cut off the work in this chat. The workspace and its files are unchanged. Send a message to continue.'
    );
    return 'no_task';
  }

  const { limit, windowMinutes } = await continuationLimits(env);
  const since = Date.now() - windowMinutes * 60_000;
  // The count comes from the agent, because only the agent knows when the chat last finished a turn
  // normally, which starts the count again. The cap stops an honest agent from continuing work that
  // keeps killing it; it is no defence against a caller that lies. Such a caller holds the
  // workspace's callback token and can already make the chat's agent work as often as it likes.
  // This turn always counts, however long ago it began.
  const earlier = new Set((input.report.cutOffTurns ?? []).filter((t) => t > since));
  earlier.delete(cutOffTurn);
  const count = earlier.size + 1;
  if (count > limit) {
    await tell(
      input,
      env,
      `${deliveryId}-stopped`,
      limit === 0
        ? 'The SAM agent on this machine restarted and cut off the work in this chat. This installation does not continue such work by itself. The workspace and its files are unchanged. Send a message to continue.'
        : `The SAM agent on this machine restarted and cut off the work in this chat ${count} times within ${windowMinutes} minutes, so SAM did not continue it again. The work itself may be what stops the agent, for example by using up the machine's memory. The workspace and its files are unchanged. Send a message to continue.`
    );
    return 'not_continued';
  }

  await queueRestoredSessionPrompt(env, {
    projectId: input.projectId,
    chatSessionId: input.chatSessionId,
    taskId: task.id,
    agentSessionId: input.agentSessionId,
    prompt: AGENT_RESTART_CONTINUE_PROMPT,
    deliveryId,
    notice: safeNotice(agentRestartNotice, { chatSessionId: input.chatSessionId }),
    undeliverable:
      'The SAM agent on this machine restarted and cut off the work in this chat. SAM could not tell the agent to continue: durable prompt delivery is disabled on this installation. Send a message to continue.',
  });
  return 'continued';
}

/**
 * Throws when a cut-off turn or the reason of a failure could not be stored: the VM agent repeats
 * its last report until SAM has it.
 */
export async function handleAgentRestartReport(
  env: Env,
  input: AgentRestartReportInput
): Promise<void> {
  // The VM agent redacts the reason before it sends it (`restartErrorText`). It is shown in the
  // chat and stored, so SAM redacts it again rather than trust that.
  const report = input.report.error
    ? { ...input.report, error: redactSecretPatterns(redactUrlQueryStrings(input.report.error)) }
    : input.report;
  let outcome: Outcome = 'returning';
  if (input.activity === 'idle') {
    if (!report.restored) {
      outcome = 'given_up';
      await tellGivenUp(env, input, report);
    } else if (report.cutOffTurn) {
      outcome = await continueCutOffTurn(env, input, report.cutOffTurn);
    } else {
      outcome = 'back';
    }
  }

  const detail = {
    agentSessionId: input.agentSessionId,
    nodeId: input.nodeId,
    outcome,
    ...report,
    cutOffTurns: report.cutOffTurns?.length ?? 0,
  };
  log.info('agent_restart.reported', {
    projectId: input.projectId,
    chatSessionId: input.chatSessionId,
    workspaceId: input.workspaceId,
    ...detail,
  });
  try {
    await projectDataService.recordActivityEvent(
      env,
      input.projectId,
      AGENT_RESTART_EVENT_TYPE,
      'vm-agent',
      input.nodeId,
      input.workspaceId,
      input.chatSessionId,
      null,
      detail
    );
  } catch (error) {
    // The record is for later questions. Losing it must not hold up the chat.
    log.warn('agent_restart.event_not_recorded', {
      projectId: input.projectId,
      chatSessionId: input.chatSessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
