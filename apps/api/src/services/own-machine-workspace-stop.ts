/**
 * Stop on a workspace that runs on a person's own machine (`node_class = 'user-owned'`).
 *
 * On a rented VM, stopping a workspace stops its container, and with it every process the chat
 * started. On an own machine the same node stop reaches only the chat's slot agent, which ends its
 * agent sessions; the chat's account (Mac) or container (Linux) keeps its other processes and the
 * slot stays taken. The machine releases a slot, ending every process and keeping the files, when
 * SAM deletes the workspace in automatic mode (`packages/vm-agent/internal/machine/server.go`,
 * `deleteWorkspace`), and the deletion queue sends that only for a workspace with a verified sleep
 * save (`automaticDeletionPreservationExpiresAt`). So Stop on an own machine sleeps the chat: the
 * save is taken, the node stop runs, and the queued automatic deletion frees the slot
 * (`scheduleSleepingWorkspaceDeletion`). The chat can then be continued like any sleeping chat.
 *
 * Background paths that end an own-machine workspace (task-run cleanup, the orphan sweep, idle
 * timeouts) still use the ordinary stop; that is tracked in
 * `tasks/backlog/2026-12-30-own-machine-background-workspace-end.md`.
 */
import { isUserOwnedNodeClass } from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { type AppError, errors } from '../middleware/error';
import { sleepRefusalAppError } from './session-sleep-refusal';
import { type SessionSleepRequest, sleepWorkspaceSessionForRequest } from './session-sleep-request';
import type { SleepWorkspaceSessionResult } from './session-sleep-teardown';
import {
  SLEEP_WORKSPACE_MISSING_OWNERSHIP_MESSAGE,
  WORKSPACE_CANNOT_SLEEP_FROM_STATUS_PREFIX,
} from './session-sleep-workspace';

/** What a person can do when SAM cannot keep the chat. */
export const OWN_MACHINE_STOP_DELETE_HINT =
  'To end it on your machine without keeping it, delete its workspace.';

/** Workspace states a sleep starts from (`sleepWorkspaceSession`). */
const SLEEPABLE_WORKSPACE_STATUSES = new Set(['running', 'recovery', 'sleeping']);

const UNSLEEPABLE_STATUS_MESSAGES: Record<string, string> = {
  stopping: 'This chat is already stopped. To end it on your machine, delete its workspace.',
  stopped: 'This chat is already stopped. To end it on your machine, delete its workspace.',
  creating: `This chat is still starting, so SAM has nothing to keep yet. ${OWN_MACHINE_STOP_DELETE_HINT}`,
  error: `This chat's workspace failed, so SAM has nothing to keep. ${OWN_MACHINE_STOP_DELETE_HINT}`,
};

function unsleepableStopMessage(workspaceStatus: string): string {
  return (
    UNSLEEPABLE_STATUS_MESSAGES[workspaceStatus] ??
    `This chat is ${workspaceStatus}, so SAM has nothing to keep. ${OWN_MACHINE_STOP_DELETE_HINT}`
  );
}

/** `RequiredSleepTurnEndError` and `NodeAgentHttpError` messages name the agent's HTTP status. */
function agentStatusFrom(message: string): number | null {
  const match = message.match(/(?:agent responded|request failed:)\s*(\d{3})/);
  return match?.[1] ? Number.parseInt(match[1], 10) : null;
}

/**
 * Sleep failures that are not `SessionSleepError` but are still designed outcomes of a Stop. They
 * cross the NodeLifecycle RPC as data with their names restored (`SESSION_SLEEP_NAMED_FAILURES` in
 * `session-sleep-request.ts`). `savedPendingStop` says the save was taken and only the node stop
 * failed: the snapshot is left `stopping` and the stopping-claim sweep finishes the sleep, so the
 * person is told the chat is saved rather than that nothing happened.
 */
function ownMachineSleepFailure(error: unknown, savedPendingStop: boolean): AppError | null {
  if (!(error instanceof Error)) return null;
  if (savedPendingStop) {
    return errors.serviceUnavailable(
      'SAM saved the chat but could not finish stopping it on your machine. SAM keeps trying; the chat shows as sleeping once it is done.'
    );
  }
  if (error.name === 'RequiredSleepTurnEndError') {
    const status = agentStatusFrom(error.message);
    if (status !== null && status < 500) {
      return errors.conflict(
        `The agent on your machine refused SAM's request to pause it (HTTP ${status}), so SAM could not save the chat. ${OWN_MACHINE_STOP_DELETE_HINT}`
      );
    }
    // The cancel call reports a timeout or network failure as status 500
    // (`cancelAgentSessionOnNode`), so this is also what an offline machine produces.
    return errors.serviceUnavailable(
      `The agent on your machine did not answer when SAM asked it to pause, so SAM could not save the chat. Check that the machine is online and try again. ${OWN_MACHINE_STOP_DELETE_HINT}`
    );
  }
  if (
    error.name === 'SessionSleepRuntimeChangedError' ||
    error.message.startsWith(WORKSPACE_CANNOT_SLEEP_FROM_STATUS_PREFIX)
  ) {
    return errors.conflict(
      `The chat changed while SAM was saving it. Reload the page to see its state. ${OWN_MACHINE_STOP_DELETE_HINT}`
    );
  }
  if (error.name === 'NodeAgentHttpError') {
    const status = agentStatusFrom(error.message);
    if (status === 404) {
      return errors.conflict(
        `Your machine no longer has this chat's workspace, so SAM could not save it. ${OWN_MACHINE_STOP_DELETE_HINT}`
      );
    }
    if (status === 408 || status === 409) {
      // The machine is busy with this workspace (its lifecycle lock or an eviction in progress).
      return errors.conflict(
        `Your machine is busy with this chat right now, so SAM could not save it. Try again shortly. ${OWN_MACHINE_STOP_DELETE_HINT}`
      );
    }
    if (status !== null && status < 500) {
      return errors.conflict(
        `Your machine refused to save the chat (HTTP ${status}). ${OWN_MACHINE_STOP_DELETE_HINT}`
      );
    }
    return errors.serviceUnavailable(
      `SAM could not reach your machine to save the chat. Check that it is online and try again. ${OWN_MACHINE_STOP_DELETE_HINT}`
    );
  }
  if (error.name === 'NodeAgentFetchError') {
    // No HTTP answer at all: the request to the machine failed on the network or was aborted.
    return errors.serviceUnavailable(
      `SAM could not reach your machine to save the chat. Check that it is online and try again. ${OWN_MACHINE_STOP_DELETE_HINT}`
    );
  }
  if (error.message === SLEEP_WORKSPACE_MISSING_OWNERSHIP_MESSAGE) {
    return errors.conflict(`This workspace has no chat to keep. ${OWN_MACHINE_STOP_DELETE_HINT}`);
  }
  return null;
}

/**
 * Whether a failed sleep got past its point of no return: the save is verified and the snapshot is
 * left `stopping` for the sweep (`sleepWorkspaceSession`, `deferSessionSnapshotStopping`). Read only
 * on the failure path. A failed read answers false, which keeps the "nothing was saved" texts; it
 * never claims a save that did not happen.
 */
async function sleepSavedPendingStop(env: Env, workspaceId: string): Promise<boolean> {
  try {
    const row = await env.DATABASE.prepare(
      "SELECT 1 AS found FROM session_snapshots WHERE workspace_id = ? AND sleep_status = 'stopping' LIMIT 1"
    )
      .bind(workspaceId)
      .first<{ found: number }>();
    return row?.found === 1;
  } catch (error) {
    log.warn('own_machine_stop.saved_state_unread', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export function workspaceEndsBySleep(
  node: { nodeClass: string | null } | null | undefined
): boolean {
  return isUserOwnedNodeClass(node?.nodeClass);
}

/**
 * Stop pressed by a person: sleep the chat now. A chat SAM cannot save is refused with what the
 * person can do instead; it is never left stopped with its processes running.
 */
export async function stopOwnMachineWorkspaceBySleep(
  env: Env,
  input: SessionSleepRequest & { workspaceStatus: string }
): Promise<SleepWorkspaceSessionResult> {
  if (!SLEEPABLE_WORKSPACE_STATUSES.has(input.workspaceStatus)) {
    log.info('own_machine_stop.refused', {
      workspaceId: input.workspaceId,
      nodeId: input.nodeId,
      workspaceStatus: input.workspaceStatus,
      action: 'rejected',
    });
    throw errors.conflict(unsleepableStopMessage(input.workspaceStatus));
  }
  const request: SessionSleepRequest = {
    nodeId: input.nodeId,
    workspaceId: input.workspaceId,
    userId: input.userId,
    reason: input.reason,
  };
  try {
    return await sleepWorkspaceSessionForRequest(env, request);
  } catch (error: unknown) {
    const refusal =
      sleepRefusalAppError(error, {
        overrides: {
          no_agent_session:
            'This chat has no agent session to save, so it cannot be stopped and kept.',
        },
        suffix: OWN_MACHINE_STOP_DELETE_HINT,
      }) ?? ownMachineSleepFailure(error, await sleepSavedPendingStop(env, input.workspaceId));
    if (refusal) {
      log.info('own_machine_stop.sleep_refused', {
        workspaceId: input.workspaceId,
        nodeId: input.nodeId,
        errorName: error instanceof Error ? error.name : typeof error,
        error: error instanceof Error ? error.message : String(error),
        status: refusal.statusCode,
        action: 'rejected',
      });
      throw refusal;
    }
    throw error;
  }
}
