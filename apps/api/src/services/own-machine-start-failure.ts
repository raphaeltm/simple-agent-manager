/**
 * A task on a person's own machine whose agent never started has nothing worth keeping.
 *
 * Condition: the agent never ran a turn in a workspace that holds only SAM's own clone.
 * Signals, all server-side:
 * - the API itself launched the agent as fresh (`ownMachineFreshLaunch`, recorded in the
 *   TaskRunner's state before the launch): an own machine, not a wake from a snapshot, and no
 *   attachments with the first message (these are copied into the workspace and nowhere else);
 * - the machine answered that launch with `agent_start_failed`, which it sends only when an agent
 *   selection for a session launched as fresh failed before any prompt (vm-agent
 *   `reportInitialAgentStartFailure`);
 * - the same callback says `priorPromptAccepted: false`: no agent in the workspace ever accepted a
 *   prompt (vm-agent `Server.priorPromptAccepted`). Only an exact `false` ends a workspace;
 * - nothing else ever used the workspace: no save of the chat or workspace exists (a wake would
 *   have restored one), no other agent session was opened in it, the machine never reported a
 *   prompt running in the chat (`chatPromptEverReported`), the chat holds no agent output, and the
 *   task and workspace name the same chat.
 *
 * The name alone is not the condition. The machine keeps the fresh flag on the live session until it
 * restarts (`session_restart_memory.go` clears only the remembered copy), and the TaskRunner repeats a
 * start whose answer it did not get, so a session that already ran a turn can report it too. The
 * machine's `priorPromptAccepted` is what tells the two apart, and it travels with the failure itself.
 * The turn report and the chat's output say the same later and separately, and stay as backstops.
 *
 * A machine program that predates the field sends none, and one that ignores the flag reports
 * `agent_prompt_failed`: both keep their workspaces. Files someone adds from a terminal or an upload
 * before the failure lands are not seen by any of these checks. Any read that fails or answers
 * something unexpected keeps the workspace (today's path).
 */
import type { drizzle } from 'drizzle-orm/d1';

import type * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { AGENT_START_FAILED } from './agent-startup-failure';
import { liveMachineSql } from './capacity-pool-precedence';
import * as projectDataService from './project-data';
import { getTaskRunnerStatus } from './task-runner-do';
import { cleanupWorkspaceForDeletion } from './workspace-cleanup';

/** Messages only a running agent writes. User and system messages exist before it starts. */
export const AGENT_OUTPUT_ROLES = ['assistant', 'tool', 'thinking', 'plan'];

async function isLiveOwnMachine(env: Env, nodeId: string): Promise<boolean> {
  const row = await env.DATABASE.prepare(
    `SELECT 1 AS live FROM nodes n WHERE n.id = ? AND ${liveMachineSql('n')}`
  )
    .bind(nodeId)
    .first<{ live: number }>();
  return row !== null;
}

/**
 * Whether the TaskRunner launches this agent as fresh. Only own machines: on a rented VM the same
 * failure keeps its present name and handling. A failed read sends no flag, which keeps today's path.
 */
export async function ownMachineFreshLaunch(
  env: Env,
  input: {
    nodeId: string;
    resumeSnapshotChatSessionId?: string | null;
    attachmentCount: number;
  }
): Promise<boolean> {
  if (input.resumeSnapshotChatSessionId || input.attachmentCount > 0) return false;
  try {
    return await isLiveOwnMachine(env, input.nodeId);
  } catch (err) {
    log.warn('own_machine_start_failure.fresh_launch_lookup_failed', {
      nodeId: input.nodeId,
      error: err instanceof Error ? err.message : String(err),
      action: 'launched_without_fresh_flag',
    });
    return false;
  }
}

/** What the TaskRunner recorded when it launched the agent, read back without trusting its shape. */
function recordedFreshLaunch(
  state: unknown
): { agentSessionId: string; workspaceId: string; nodeId: string } | null {
  if (!state || typeof state !== 'object') return null;
  const stepResults = (state as { stepResults?: unknown }).stepResults;
  if (!stepResults || typeof stepResults !== 'object') return null;
  const results = stepResults as Record<string, unknown>;
  if (results.ownMachineFreshLaunch !== true) return null;
  const { agentSessionId, workspaceId, nodeId } = results;
  if (typeof agentSessionId !== 'string' || !agentSessionId) return null;
  if (typeof workspaceId !== 'string' || !workspaceId) return null;
  if (typeof nodeId !== 'string' || !nodeId) return null;
  return { agentSessionId, workspaceId, nodeId };
}

type KeepReason =
  | 'not_start_failure'
  | 'prompt_state_not_reported'
  | 'prompt_accepted'
  | 'not_own_machine'
  | 'chat_was_saved'
  | 'earlier_agent'
  | 'not_launched_fresh'
  | 'launch_mismatch'
  | 'prompt_ran'
  | 'agent_output_present'
  | 'lookup_failed';

/**
 * What D1 says about the workspace, in one read: whether its machine is the owner's own and still
 * in SAM, and whether anything but this launch ever used it. Earlier work can be in this workspace
 * only if the chat or the workspace was saved (a sleep or a wake) or another agent ran here.
 */
async function workspaceFacts(
  env: Env,
  input: {
    nodeId: string;
    userId: string;
    chatSessionId: string;
    workspaceId: string;
    agentSessionId: string;
  }
): Promise<{ ownMachine: boolean; saved: boolean; otherAgents: boolean }> {
  const row = await env.DATABASE.prepare(
    `SELECT
       EXISTS (SELECT 1 FROM nodes n WHERE n.id = ?1 AND n.user_id = ?2 AND ${liveMachineSql('n')}) AS ownMachine,
       EXISTS (SELECT 1 FROM session_snapshots s WHERE s.chat_session_id = ?3 OR s.workspace_id = ?4) AS saved,
       EXISTS (SELECT 1 FROM agent_sessions a WHERE a.workspace_id = ?4 AND a.id != ?5) AS otherAgents`
  )
    .bind(input.nodeId, input.userId, input.chatSessionId, input.workspaceId, input.agentSessionId)
    .first<{ ownMachine: number; saved: number; otherAgents: number }>();
  if (!row) throw new Error('workspace facts read returned no row');
  return {
    ownMachine: row.ownMachine === 1,
    saved: row.saved !== 0,
    otherAgents: row.otherAgents !== 0,
  };
}

/** Every condition, in order; the first that does not hold keeps the workspace. */
async function startFailureKeepReason(
  env: Env,
  input: StartFailureInput
): Promise<KeepReason | null> {
  const { task, workspace } = input;
  if (
    !input.signedStartupFailure ||
    task.errorMessage !== AGENT_START_FAILED ||
    !input.startupAgentSessionId
  ) {
    return 'not_start_failure';
  }
  // Only an exact false: a machine program that sends no field, or anything else, says nothing.
  if (input.priorPromptAccepted === true) return 'prompt_accepted';
  if (input.priorPromptAccepted !== false) return 'prompt_state_not_reported';
  const chatSessionId = task.chatSessionId ?? workspace.chatSessionId;
  if (!workspace.nodeId || !chatSessionId) return 'launch_mismatch';
  if (
    task.chatSessionId &&
    workspace.chatSessionId &&
    task.chatSessionId !== workspace.chatSessionId
  ) {
    return 'launch_mismatch';
  }
  const facts = await workspaceFacts(env, {
    nodeId: workspace.nodeId,
    userId: workspace.userId,
    chatSessionId,
    workspaceId: workspace.id,
    agentSessionId: input.startupAgentSessionId,
  });
  if (!facts.ownMachine) return 'not_own_machine';
  if (facts.saved) return 'chat_was_saved';
  if (facts.otherAgents) return 'earlier_agent';
  const launch = recordedFreshLaunch(await getTaskRunnerStatus(env, task.id));
  if (!launch) return 'not_launched_fresh';
  if (
    launch.agentSessionId !== input.startupAgentSessionId ||
    launch.workspaceId !== workspace.id ||
    launch.nodeId !== workspace.nodeId
  ) {
    return 'launch_mismatch';
  }
  // Backstops to the machine's answer above. Its turn report was sent when the turn began, and a
  // turn's messages can still wait in the machine's outbox when this callback lands.
  if (await projectDataService.chatPromptEverReported(env, task.projectId, chatSessionId)) {
    return 'prompt_ran';
  }
  const output = await projectDataService.getMessageCount(
    env,
    task.projectId,
    chatSessionId,
    AGENT_OUTPUT_ROLES
  );
  if (output !== 0) return 'agent_output_present';
  return null;
}

interface StartFailureInput {
  task: {
    id: string;
    projectId: string;
    errorMessage: string | null;
    chatSessionId: string | null;
  };
  workspace: schema.Workspace;
  startupAgentSessionId?: string;
  /** From the callback, unchecked (`UpdateTaskStatusSchema`). */
  priorPromptAccepted?: unknown;
  signedStartupFailure: boolean;
}

/**
 * Whether a failed own-machine task's workspace ends because its agent never started. Decided
 * before the failed-task save (`preserveFailedTaskWork`), which waits for the machine's separate
 * activity report: that report and this callback race, and the decision must not depend on which
 * lands first. Returns false whenever anything is unsure; the caller then takes today's path.
 */
export async function ownMachineStartFailureEnds(
  env: Env,
  input: StartFailureInput
): Promise<boolean> {
  let keep: KeepReason | null;
  try {
    keep = await startFailureKeepReason(env, input);
  } catch (err) {
    log.warn('own_machine_start_failure.lookup_failed', {
      taskId: input.task.id,
      workspaceId: input.workspace.id,
      error: err instanceof Error ? err.message : String(err),
    });
    keep = 'lookup_failed';
  }
  if (!keep) return true;
  // Rented VMs and ordinary failures land here too; only own-machine start failures are logged.
  if (keep !== 'not_start_failure' && keep !== 'not_own_machine') {
    log.info('own_machine_start_failure.kept', {
      taskId: input.task.id,
      workspaceId: input.workspace.id,
      reason: keep,
    });
  }
  return false;
}

/**
 * End the workspace `ownMachineStartFailureEnds` chose: the deletion a person's Delete requests
 * (explicit, files not kept), so its processes end and the machine's slot is free. Returns false
 * only when the deletion was fenced (the workspace changed hands meanwhile); the caller then stops
 * the task's run (`cleanupTaskRun`) without the failed-task save, which belongs to the workspace it
 * decided on. A deletion not yet confirmed stays queued with its retries.
 */
export async function endOwnMachineStartFailure(
  env: Env,
  db: ReturnType<typeof drizzle<typeof schema>>,
  input: {
    task: { id: string };
    workspace: schema.Workspace;
    /** The caller's check that it still owns this cleanup, run right before the deletion. */
    beforeSideEffect?: () => Promise<unknown>;
    logContext?: Record<string, unknown>;
  }
): Promise<boolean> {
  await input.beforeSideEffect?.();
  const outcome = await cleanupWorkspaceForDeletion({
    db,
    env,
    workspace: input.workspace,
    userId: input.workspace.userId,
    mode: 'explicit',
    logContext: { ...input.logContext, closePath: 'own_machine_start_failure' },
  });
  log.info('own_machine_start_failure.ended', {
    taskId: input.task.id,
    workspaceId: input.workspace.id,
    nodeId: input.workspace.nodeId,
    outcome: outcome.status,
  });
  return outcome.status !== 'fenced';
}
