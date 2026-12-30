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

/**
 * Sleep failures that are not `SessionSleepError` but are still designed outcomes of a Stop: the
 * agent did not end its turn, another stop or delete won the race, or the workspace has no chat to
 * keep. They cross the NodeLifecycle RPC as plain errors carrying only `name` and `message`.
 */
function ownMachineSleepFailure(error: unknown): AppError | null {
  if (!(error instanceof Error)) return null;
  if (error.name === 'RequiredSleepTurnEndError') {
    return errors.conflict(
      `The agent did not finish its current turn, so SAM could not save the chat. Try again shortly. ${OWN_MACHINE_STOP_DELETE_HINT}`
    );
  }
  if (
    error.name === 'SessionSleepRuntimeChangedError' ||
    error.message.startsWith('Workspace cannot sleep from status ')
  ) {
    return errors.conflict(
      `The chat changed while SAM was saving it. Reload the page to see its state. ${OWN_MACHINE_STOP_DELETE_HINT}`
    );
  }
  if (error.name === 'NodeAgentHttpError' || error.name === 'NodeAgentFetchError') {
    // The machine refused or could not be reached while saving; nothing was stopped.
    return errors.serviceUnavailable(
      `SAM could not reach your machine to save the chat. Check that it is online and try again. ${OWN_MACHINE_STOP_DELETE_HINT}`
    );
  }
  if (error.message === 'Workspace is missing persistent-session ownership metadata') {
    return errors.conflict(`This workspace has no chat to keep. ${OWN_MACHINE_STOP_DELETE_HINT}`);
  }
  return null;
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
  return sleepWorkspaceSessionForRequest(env, request).catch((error: unknown) => {
    const refusal =
      sleepRefusalAppError(error, {
        overrides: {
          no_agent_session:
            'This chat has no agent session to save, so it cannot be stopped and kept.',
        },
        suffix: OWN_MACHINE_STOP_DELETE_HINT,
      }) ?? ownMachineSleepFailure(error);
    if (refusal) {
      log.info('own_machine_stop.sleep_refused', {
        workspaceId: input.workspaceId,
        nodeId: input.nodeId,
        error: error instanceof Error ? error.message : String(error),
        action: 'rejected',
      });
      throw refusal;
    }
    throw error;
  });
}
