/**
 * Per-source checks the prompt-delivery runner applies to a claim before any side effect:
 * parent wakes and project event wakes must still have live source authority, and the
 * source kinds that may wake a sleeping chat carry the guard that wake must honor.
 * Split out of `prompt-delivery-runner.ts` (`.claude/rules/18-file-size-limits.md`).
 */
import {
  MAX_ORCHESTRATOR_WAIT_CHILDREN,
  TASK_TERMINAL_STATUSES,
} from '@simple-agent-manager/shared';

import { projectDataPorts, type SessionRecoverySourceTaskGuard } from './ports';
import {
  type PromptDeliveryClaim,
  promptDeliveryClaimSubmissionCheckpoint,
  type PromptDeliveryResult,
} from './prompt-delivery';
import { labelUndeliveredPrompt, senderLacksSessionAccess } from './session-access';
import type { Env } from './types';

const MAX_TASK_ID_LENGTH = 128;

function parentWakeChildTaskIds(claim: PromptDeliveryClaim): string[] | null {
  const value = claim.message.metadata?.childTaskIds;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_ORCHESTRATOR_WAIT_CHILDREN ||
    value.some(
      (taskId) => typeof taskId !== 'string' || !taskId || taskId.length > MAX_TASK_ID_LENGTH
    )
  ) {
    return null;
  }
  const taskIds = value as string[];
  return new Set(taskIds).size === taskIds.length ? taskIds : null;
}

export async function invalidParentWakeTargetResult(
  env: Env,
  projectId: string | null,
  claim: PromptDeliveryClaim
): Promise<PromptDeliveryResult | null> {
  if (claim.message.sourceKind !== 'parent_wakeup' || !claim.message.sourceTaskId) return null;
  if (!projectId) {
    return {
      kind: 'failed',
      reason: 'terminal_target',
      error: 'Parent wake has no project identity',
      runtimeIdentity: null,
      capabilities: null,
    };
  }
  const childTaskIds = parentWakeChildTaskIds(claim);
  if (!childTaskIds) {
    return {
      kind: 'failed',
      reason: 'terminal_target',
      error: 'Parent wake has no valid child task identity',
      runtimeIdentity: claim.message.runtimeIdentity,
      capabilities: null,
    };
  }
  const taskIds = [claim.message.sourceTaskId, ...childTaskIds];
  const placeholders = taskIds.map(() => '?').join(', ');
  // Unary `+`: the project is still checked on every row, but it cannot pick the index. SQLite
  // otherwise reads every task of the project instead of looking the few candidates up.
  const response = await env.DATABASE.prepare(
    `SELECT id, status, chat_session_id, superseded_by_task_id,
            recovery_source_task_id, triggered_by
     FROM tasks
     WHERE +project_id = ?
       AND (
         id IN (${placeholders})
         OR id = (
           SELECT superseded_by_task_id
             FROM tasks
            WHERE project_id = ?
              AND id = ?
              AND superseded_by_task_id IS NOT NULL
         )
         OR (
           recovery_source_task_id = ?
           AND chat_session_id = ?
           AND triggered_by = 'session-recovery'
         )
       )`
  )
    .bind(
      projectId,
      ...taskIds,
      projectId,
      claim.message.sourceTaskId,
      claim.message.sourceTaskId,
      claim.message.targetSessionId
    )
    .all<{
      id: string;
      status: string;
      chat_session_id: string | null;
      superseded_by_task_id: string | null;
      recovery_source_task_id: string | null;
      triggered_by: string;
    }>();
  const tasks = new Map((response.results ?? []).map((task) => [task.id, task]));
  const parent = tasks.get(claim.message.sourceTaskId);
  const hasLiveRecoveryOwner = (response.results ?? []).some(
    (task) =>
      (task.recovery_source_task_id === claim.message.sourceTaskId ||
        task.id === parent?.superseded_by_task_id) &&
      task.chat_session_id === claim.message.targetSessionId &&
      task.triggered_by === 'session-recovery' &&
      !(TASK_TERMINAL_STATUSES as readonly string[]).includes(task.status)
  );
  const parentIsTerminal = parent
    ? (TASK_TERMINAL_STATUSES as readonly string[]).includes(parent.status)
    : false;
  const parentIsWakeable =
    parent && (!parentIsTerminal || (parent.status === 'cancelled' && hasLiveRecoveryOwner));
  if (
    !parent ||
    !parentIsWakeable ||
    (parent.chat_session_id !== claim.message.targetSessionId && !hasLiveRecoveryOwner)
  ) {
    let error = 'Parent task session binding changed';
    if (!parent) error = 'Parent task no longer exists';
    else if (parentIsTerminal) error = `Parent task is ${parent.status}`;
    return {
      kind: 'failed',
      reason: 'terminal_target',
      error,
      runtimeIdentity: claim.message.runtimeIdentity,
      capabilities: null,
    };
  }
  const invalidChildId = childTaskIds.find((childTaskId) => !tasks.has(childTaskId));
  if (invalidChildId) {
    return {
      kind: 'failed',
      reason: 'terminal_target',
      error: `Child task is no longer in this project before parent wake (${invalidChildId})`,
      runtimeIdentity: claim.message.runtimeIdentity,
      capabilities: null,
    };
  }
  return null;
}

/**
 * A source check that could not read its authority has learned nothing: a submit retries, and
 * a receipt reconciliation stays ambiguous. `check` names the check in the error.
 */
export function sourceValidationReadFailure(
  claim: PromptDeliveryClaim,
  error: unknown,
  check: string
): PromptDeliveryResult {
  const message = error instanceof Error ? error.message : String(error);
  if (claim.mode === 'reconcile') {
    return {
      kind: 'ambiguous',
      reason: 'receipt_unavailable',
      error: `${check} failed during receipt reconciliation: ${message}`,
      runtimeIdentity: claim.message.runtimeIdentity,
      capabilities: null,
      receipt: null,
    };
  }
  return {
    kind: 'retry',
    reason: 'not_ready',
    error: `${check} temporarily failed: ${message}`,
    runtimeIdentity: claim.message.runtimeIdentity,
    capabilities: null,
  };
}

export function sourceTaskGuardForClaim(
  claim: PromptDeliveryClaim,
  projectId: string | null
): SessionRecoverySourceTaskGuard | undefined {
  if (
    claim.message.sourceKind !== 'parent_wakeup' &&
    claim.message.sourceKind !== 'project_event_wake' &&
    claim.message.sourceKind !== 'github_trigger' &&
    claim.message.sourceKind !== 'scheduled_action' &&
    // An Operations decision wakes the requesting agent only while its task (or that task's
    // own session-recovery successor) is live; a finished task has nothing to act on.
    claim.message.sourceKind !== 'operations_decision' &&
    // A secret request outcome wakes the requesting agent only while its task (or that task's
    // own session-recovery successor) is live, for the same reason.
    claim.message.sourceKind !== 'secret_request' &&
    // An inbox ask notice (archived / expired) wakes the filing agent only while its task (or
    // that task's own session-recovery successor) is live, for the same reason.
    claim.message.sourceKind !== 'inbox_ask' &&
    // A continuation re-wakes the chat only while its own task is live: unguarded, the
    // recovery claim would reactivate even a terminal task.
    claim.message.sourceKind !== 'checkpoint_continuation'
  ) {
    return undefined;
  }
  if (!claim.message.sourceTaskId || !projectId) return undefined;
  const metadata = claim.message.metadata ?? {};
  const projectEventWake =
    claim.message.sourceKind === 'project_event_wake' &&
    typeof metadata.batchId === 'string' &&
    typeof metadata.subscriptionId === 'string'
      ? { batchId: metadata.batchId, subscriptionId: metadata.subscriptionId }
      : null;
  return {
    taskId: claim.message.sourceTaskId,
    projectId,
    chatSessionId: claim.message.targetSessionId,
    ...(projectEventWake ? { projectEventWake } : {}),
    ...(claim.message.sourceKind === 'github_trigger' ? { requireSourceProjectMember: true } : {}),
    ...((claim.message.sourceKind === 'scheduled_action' ||
      claim.message.sourceKind === 'github_trigger' ||
      // A secret request outcome only wakes a requester who is still an active project member.
      claim.message.sourceKind === 'secret_request' ||
      claim.message.sourceKind === 'inbox_ask') &&
    typeof metadata.creatorUserId === 'string'
      ? { requiredProjectMemberId: metadata.creatorUserId }
      : {}),
  };
}

export async function invalidProjectEventWakeSourceTaskResult(
  env: Env,
  projectId: string | null,
  claim: PromptDeliveryClaim
): Promise<PromptDeliveryResult | null> {
  if (
    (claim.message.sourceKind === 'secret_request' || claim.message.sourceKind === 'inbox_ask') &&
    typeof claim.message.metadata?.creatorUserId !== 'string'
  ) {
    // Without the requester the membership guard cannot be built; refuse rather than wake.
    return {
      kind: 'failed',
      reason: 'terminal_target',
      error:
        claim.message.sourceKind === 'inbox_ask'
          ? 'Inbox ask notice has no requester'
          : 'Secret request notice has no requester',
      runtimeIdentity: claim.message.runtimeIdentity,
      capabilities: null,
    };
  }
  if (
    claim.message.sourceKind !== 'project_event_wake' &&
    claim.message.sourceKind !== 'github_trigger'
  )
    return null;
  if (!claim.message.sourceTaskId || !projectId) {
    return {
      kind: 'failed',
      reason: 'terminal_target',
      error: !projectId
        ? 'Project event wake has no project identity'
        : 'Project event wake has no source task authority',
      runtimeIdentity: claim.message.runtimeIdentity,
      capabilities: null,
    };
  }
  if (
    claim.message.sourceKind === 'github_trigger' &&
    typeof claim.message.metadata?.creatorUserId !== 'string'
  ) {
    return {
      kind: 'failed',
      reason: 'terminal_target',
      error: 'GitHub trigger wake has no execution principal',
      runtimeIdentity: claim.message.runtimeIdentity,
      capabilities: null,
    };
  }
  const valid = await projectDataPorts().sessions.isSourceTaskGuardValid(env, {
    requireSourceProjectMember: true,
    taskId: claim.message.sourceTaskId,
    projectId,
    chatSessionId: claim.message.targetSessionId,
  });
  if (valid) return null;
  return {
    kind: 'failed',
    reason: 'terminal_target',
    error: 'Project event wake source task authority was revoked',
    runtimeIdentity: claim.message.runtimeIdentity,
    capabilities: null,
  };
}

/**
 * A prompt a person typed (or a comment a person sent to the agent) must still come from the
 * session owner or an active grantee when it is delivered, not only when it was queued.
 * Revocation already fails that sender's undelivered prompts in the same transaction; this
 * fence covers any path that left one behind (idea 01M59MYE4GY91BWTE8TZF1ZB5D).
 *
 * Only submit claims are fenced. A reconcile claim reads the receipt of a prompt that was
 * already handed to the agent; failing it would label a prompt the agent may have received
 * as undelivered.
 */
export function invalidSessionWriterSenderResult(
  sql: SqlStorage,
  claim: PromptDeliveryClaim
): PromptDeliveryResult | null {
  if (claim.mode !== 'submit') return null;
  const denied = senderLacksSessionAccess(sql, claim.message);
  if (!denied) return null;
  const submission = promptDeliveryClaimSubmissionCheckpoint(sql, claim);
  if (submission) {
    // The checkpoint precedes the transport guard as well as receipt lookup.
    // Still refuse a new send, but never label a possibly issued prompt as unsent.
    return {
      kind: 'ambiguous',
      reason: 'receipt_unavailable',
      error: denied.error,
      runtimeIdentity: submission.runtimeIdentity,
      capabilities: null,
      receipt: null,
    };
  }
  // The sweep labels prompts it cancels; label here too, so a prompt that reached delivery
  // between an expiry and the sweep does not read as delivered.
  if (denied.deliveryCancelled && claim.message.promptMessageId) {
    labelUndeliveredPrompt(
      sql,
      claim.message.targetSessionId,
      claim.message.promptMessageId,
      denied.deliveryCancelled
    );
  }
  return {
    kind: 'failed',
    reason: 'sender_unauthorized',
    error: denied.error,
    runtimeIdentity: claim.message.runtimeIdentity,
    capabilities: null,
  };
}
