/**
 * Ending a workspace on a person's own machine (`node_class = 'user-owned'`).
 *
 * On a rented VM, stopping a workspace stops its container, and with it every process the chat
 * started. On an own machine the same node stop reaches only the chat's slot agent, which ends its
 * agent sessions; the chat's account (Mac) or container (Linux) keeps its other processes and the
 * slot stays taken. The machine releases a slot, ending every process and keeping the files, when
 * SAM deletes the workspace in automatic mode (`packages/vm-agent/internal/machine/server.go`,
 * `deleteWorkspace`), and the deletion queue sends that only for a workspace with a verified sleep
 * save (`automaticDeletionPreservationExpiresAt`). So on an own machine a workspace ends by
 * sleeping: the save is taken, the node stop runs, and the queued automatic deletion frees the slot
 * (`scheduleSleepingWorkspaceDeletion`). The chat can then be continued like any sleeping chat.
 *
 * Every path that ends a running own-machine workspace decides here:
 * - Stop (`routes/workspaces/workspace-stop.ts`) sleeps now and tells the person when it cannot;
 * - task-run cleanup (`cleanupTaskRun` in `services/task-runner.ts`) sleeps now when a stop must be
 *   acknowledged, and otherwise queues the sleep the session-sleep sweep carries out, as a
 *   completed task already does (`cleanupTerminalTaskResources`).
 */
import { isUserOwnedNodeClass } from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { errors } from '../middleware/error';
import { queueWorkspaceSessionSleep } from './session-sleep-queue';
import { sleepRefusalAppError } from './session-sleep-refusal';
import { type SessionSleepRequest, sleepWorkspaceSessionForRequest } from './session-sleep-request';
import type { SleepWorkspaceSessionResult } from './session-sleep-teardown';

/** What a person can do when SAM cannot keep the chat. */
export const OWN_MACHINE_STOP_DELETE_HINT =
  'To end it on your machine without keeping it, delete the chat.';

/** Workspace states a sleep starts from (`sleepWorkspaceSession`). */
const SLEEPABLE_WORKSPACE_STATUSES = new Set(['running', 'recovery', 'sleeping']);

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
    throw errors.conflict(
      `This chat is ${input.workspaceStatus}, so SAM has nothing to keep. ${OWN_MACHINE_STOP_DELETE_HINT}`
    );
  }
  const request: SessionSleepRequest = {
    nodeId: input.nodeId,
    workspaceId: input.workspaceId,
    userId: input.userId,
    reason: input.reason,
  };
  return sleepWorkspaceSessionForRequest(env, request).catch((error: unknown) => {
    const refusal = sleepRefusalAppError(error, {
      overrides: {
        no_agent_session:
          'This chat has no agent session to save, so it cannot be stopped and kept.',
      },
      suffix: OWN_MACHINE_STOP_DELETE_HINT,
    });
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

/**
 * Background end of an own-machine workspace: queue its sleep. Returns false when no sleep can be
 * queued (no resumable agent session), so the caller keeps its ordinary stop.
 */
export async function queueOwnMachineWorkspaceSleep(
  env: Env,
  input: { workspaceId: string; userId: string; reason: string }
): Promise<boolean> {
  try {
    await queueWorkspaceSessionSleep(env, { ...input, sleepAfterMs: 0 });
    return true;
  } catch (error) {
    log.warn('own_machine_workspace_end.sleep_not_queued', {
      workspaceId: input.workspaceId,
      reason: input.reason,
      error: error instanceof Error ? error.message : String(error),
      action: 'stopped_without_sleep',
    });
    return false;
  }
}
