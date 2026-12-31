import {
  parseProviderLimitWait,
  PlacementResolutionError,
} from '@simple-agent-manager/scheduler-core';
import { TASK_TERMINAL_STATUSES } from '@simple-agent-manager/shared';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import {
  CAPACITY_PLACEMENT_SNAPSHOT_SQL_ASSIGNMENTS,
  capacityPlacementSnapshotSqlValues,
} from './capacity-placement-snapshot';
import {
  resolveTaskStartPlacement,
  resolveTaskStartPlacementCredentialAttributionFromPlacement,
} from './placement-resolver';
import {
  blockExpiredProviderLimitWait,
  isExpiredProviderLimitWait,
} from './provider-limit-reconciliation';
import { presentBlockedProviderLimitWait } from './provider-limit-recovery';
import { providerLimitRecoveryApprovalD1Fence } from './provider-limit-recovery-approval';
import {
  assertReplacementDeletionConfirmed,
  WorkspaceDeletionUnconfirmedError,
} from './replacement-deletion-fence';
import { loadRecoveryContext, type RecoveryContext } from './session-recovery-context';
import {
  evictionRecoveryFenceMatches,
  type SessionRecoveryOptions,
} from './session-recovery-eviction';
import { returnFailedWakeToSleep } from './session-recovery-failure';
import {
  recordSessionRecoveryRefusal,
  type SessionRecoveryResult,
} from './session-recovery-refusal-report';
import {
  buildRecoveryPlacementInput,
  type RecoveryPlacementResolution,
} from './session-recovery-request';
import { startRecoveryTask } from './session-recovery-task';
import { type Db, SourceTaskNotWakeableError } from './session-recovery-task-guard';
import { ownMachineWakeFailedAt } from './session-snapshot-recovery-budget';
import {
  claimSessionSnapshotRecovery,
  failSessionSnapshotRecovery,
  sessionLifecycleError,
  type SessionRecoverySourceTaskGuard,
} from './session-snapshots';
import { ensureTaskRunnerStarted } from './task-runner-do';

export {
  reportSessionRecoveryRefusal,
  type SessionRecoveryResult,
} from './session-recovery-refusal-report';
export { SESSION_RECOVERY_INITIAL_PROMPT } from './session-recovery-task';

/** Exported for tests that drive the real wake reactivation (run-account-capability). */
export async function reactivateSleepingTask(
  database: D1Database,
  db: Db,
  context: RecoveryContext,
  chatSessionId: string,
  taskId: string,
  placementResolution: RecoveryPlacementResolution,
  recoveryAttemptId: string,
  sourceTaskGuard?: SessionRecoverySourceTaskGuard,
  sleepingRepair?: { workspaceId: string | null }
): Promise<schema.Task> {
  const existing = await db.select().from(schema.tasks).where(eq(schema.tasks.id, taskId)).get();
  if (!existing || existing.projectId !== context.project.id) {
    throw new SourceTaskNotWakeableError();
  }
  if (
    existing.chatSessionId !== chatSessionId &&
    existing.workspaceId !== context.snapshot.workspaceId
  ) {
    throw new SourceTaskNotWakeableError();
  }

  const now = new Date().toISOString();
  const capacityPlacementSnapshot = placementResolution.capacityPlacementSnapshot;
  const approvalFence = providerLimitRecoveryApprovalD1Fence(
    'tasks',
    sourceTaskGuard?.providerLimitApproval
  );
  const dependentApprovalFence = providerLimitRecoveryApprovalD1Fence(
    'task',
    sourceTaskGuard?.providerLimitApproval
  );
  {
    // D1 batches are transactional. The task update is the parent-state
    // compare-and-set: if an automated wake has terminalized or no longer owns this
    // conversation when the transaction begins, every later statement is a no-op.
    // The observed row version also fences repeated stops of terminal tasks.
    // A fresh human follow-up reads the newer version and can still resume.
    // A fresh human follow-up may reactivate an observed terminal outcome, but
    // cannot overwrite cancellation that landed while placement was awaited.
    const results = await database.batch([
      database
        .prepare(
          `UPDATE tasks
              SET status = 'queued',
                  execution_step = 'node_selection',
                  completed_at = NULL,
                  error_message = NULL,
                  workspace_id = NULL,
                  auto_provisioned_node_id = NULL,
                  claimed_warm_node_id = NULL,
                  claimed_warm_node_at = NULL,
                  requested_vm_size = ?,
                  requested_vm_size_source = COALESCE(requested_vm_size_source, 'session-recovery'),
                  credential_attribution_user_id = ?,
                  credential_attribution_project_id = ?,
                  credential_attribution_source = ?,
                  ${CAPACITY_PLACEMENT_SNAPSHOT_SQL_ASSIGNMENTS},
                  updated_at = ?
            WHERE id = ?
              AND project_id = ?
              AND status = ? AND updated_at IS ?
              AND (? = 0 OR status NOT IN ('completed', 'failed', 'cancelled'))
              ${sleepingRepair ? "AND status = 'sleeping' AND workspace_id IS ?" : ''}
              ${approvalFence.sql}
              AND EXISTS (
                SELECT 1 FROM session_snapshots snapshot
                 WHERE snapshot.chat_session_id = ?
                   AND snapshot.recovery_task_id = tasks.id
                   AND snapshot.recovery_attempt_id = ?
                   AND snapshot.recovery_status = 'waking'
              )
              AND (
                chat_session_id = ?
                OR workspace_id = ?
              )`
        )
        .bind(
          placementResolution.placement.vmSize,
          placementResolution.credentialAttributionUserId,
          placementResolution.credentialAttributionProjectId,
          placementResolution.credentialAttributionSource,
          ...capacityPlacementSnapshotSqlValues(capacityPlacementSnapshot),
          now,
          taskId,
          context.project.id,
          context.sourceTask?.status ?? existing.status,
          context.sourceTask?.updatedAt ?? existing.updatedAt,
          sourceTaskGuard ? 1 : 0,
          ...(sleepingRepair ? [sleepingRepair.workspaceId] : []),
          ...approvalFence.params,
          chatSessionId,
          recoveryAttemptId,
          chatSessionId,
          context.snapshot.workspaceId
        ),
      // A failed later wake can retain the UNIQUE session binding on a different
      // tombstone while the restorable snapshot still names its original workspace.
      // Release only this conversation's confirmed-deleted predecessors; retain rows.
      database
        .prepare(
          `UPDATE workspaces
              SET chat_session_id = NULL, updated_at = ?
            WHERE chat_session_id = ?
              AND project_id = ?
              AND user_id = ?
              AND (
                id = ?
                OR (workspaces.status = 'deleted' AND (
                  runtime_deletion_confirmed_at IS NOT NULL
                  OR EXISTS (SELECT 1 FROM nodes node WHERE node.id = workspaces.node_id
                    AND node.runtime_termination_confirmed_at IS NOT NULL)
                ))
              )
              AND EXISTS (
                SELECT 1 FROM tasks task
                 WHERE task.id = ?
                   AND task.status = 'queued'
                   ${dependentApprovalFence.sql}
                   AND EXISTS (SELECT 1 FROM session_snapshots snapshot
                     WHERE snapshot.chat_session_id = ? AND snapshot.recovery_task_id = task.id
                       AND snapshot.recovery_attempt_id = ? AND snapshot.recovery_status = 'waking')
              )`
        )
        .bind(
          now,
          chatSessionId,
          context.project.id,
          context.snapshot.userId,
          context.snapshot.workspaceId,
          taskId,
          ...dependentApprovalFence.params,
          chatSessionId,
          recoveryAttemptId
        ),
      database
        .prepare(
          `INSERT INTO task_status_events
             (id, task_id, from_status, to_status, actor_type, actor_id, reason, created_at)
           SELECT ?, task.id, ?, 'queued', 'system', NULL,
                  'Sleeping conversation wake claimed', ?
             FROM tasks task
            WHERE task.id = ?
              AND task.status = 'queued'
                   ${dependentApprovalFence.sql}
                   AND EXISTS (SELECT 1 FROM session_snapshots snapshot
                     WHERE snapshot.chat_session_id = ? AND snapshot.recovery_task_id = task.id
                       AND snapshot.recovery_attempt_id = ? AND snapshot.recovery_status = 'waking')`
        )
        .bind(
          ulid(),
          existing.status,
          now,
          taskId,
          ...dependentApprovalFence.params,
          chatSessionId,
          recoveryAttemptId
        ),
    ]);
    if ((results[0]?.meta.changes ?? 0) === 0) throw new SourceTaskNotWakeableError();
  }

  const created = await db.select().from(schema.tasks).where(eq(schema.tasks.id, taskId)).get();
  if (!created || created.chatSessionId !== chatSessionId || created.status !== 'queued') {
    throw new Error('Sleeping task was not durably reactivated after its wake batch');
  }
  return created;
}

export async function resolveRecoveryPlacement(
  db: Db,
  env: Env,
  context: RecoveryContext,
  taskId: string,
  options: SessionRecoveryOptions = {}
): Promise<RecoveryPlacementResolution | { error: string; reason: string }> {
  const input = await buildRecoveryPlacementInput(db, env, context, taskId, options);
  if ('error' in input) return input;
  let placement;
  try {
    placement = resolveTaskStartPlacement(input);
  } catch (error) {
    if (error instanceof PlacementResolutionError) {
      return { error: error.message, reason: 'placement_unsatisfiable' };
    }
    throw error;
  }

  const resolved = await resolveTaskStartPlacementCredentialAttributionFromPlacement(
    db,
    placement,
    {
      credentialsRequiredMessage:
        'Cloud provider credentials required. Connect an account in Settings or enable a platform credential.',
      env,
    }
  );
  if ('error' in resolved) {
    // Retry catalog unavailability only while publication work is durably pending.
    // Otherwise surface the catalog refusal without spending a snapshot claim.
    let reason = 'placement_unsatisfiable';
    if (resolved.errorKind === 'credentials') {
      reason = 'placement_credentials_missing';
    } else if (resolved.placementErrorCode === 'no-eligible-capacity-candidate') {
      switch (resolved.capacityPoolEffectiveState) {
        case 'migration-pending':
        case 'catalog-unavailable':
          reason = resolved.capacityPoolRefreshPending
            ? 'session_recovery_placement_transient'
            : 'placement_catalog_refresh_unavailable';
          break;
        case 'source-disabled':
          reason = 'placement_sources_disabled';
          break;
        case 'configured-empty':
          reason = 'placement_pool_empty';
          break;
      }
    }
    return {
      error: resolved.error,
      reason,
    };
  }
  return resolved;
}

/**
 * Claim and reactivate the stable TaskRunner that wakes a sleeping VM
 * conversation. The snapshot row is the durable lock, so alarm retries and
 * concurrent user prompts converge on the same task and workspace.
 */
const TERMINAL_RECOVERY_TASK_STATUSES: ReadonlySet<string> = new Set<string>(
  TASK_TERMINAL_STATUSES
);

export async function ensureSessionRecovery(
  env: Env,
  projectId: string,
  chatSessionId: string,
  sourceTaskGuard?: SessionRecoverySourceTaskGuard,
  options: SessionRecoveryOptions = {}
): Promise<SessionRecoveryResult> {
  const db = drizzle(env.DATABASE, { schema });
  const refuse = (reason: string, detail?: string | null): Promise<SessionRecoveryResult> => {
    // A timed-out background wake may finish after new consent replaced it.
    // Its refusal must not rewrite the newer snapshot's diagnostics/fence.
    if (sourceTaskGuard?.providerLimitApproval) {
      log.warn('session_recovery.provider_limit_refused', { projectId, chatSessionId, reason });
      return Promise.resolve({ status: 'unavailable', reason });
    }
    return recordSessionRecoveryRefusal(db, env, chatSessionId, reason, detail);
  };
  const context = await loadRecoveryContext(db, projectId, chatSessionId);
  if (!context) {
    const snapshot = await db
      .select({ sleepingAt: schema.sessionSnapshots.sleepingAt })
      .from(schema.sessionSnapshots)
      .where(
        and(
          eq(schema.sessionSnapshots.projectId, projectId),
          eq(schema.sessionSnapshots.chatSessionId, chatSessionId)
        )
      )
      .get();
    return refuse(snapshot?.sleepingAt ? 'sleeping_snapshot_missing' : 'never_slept');
  }
  if (options.evictionFence && !(await evictionRecoveryFenceMatches(env, options.evictionFence))) {
    return { status: 'unavailable', reason: 'stale_eviction_generation' };
  }
  if (context.snapshot.runtime === 'cf-container') {
    return { status: 'unavailable', reason: 'container_runtime_wakes_in_place' };
  }
  // The task this wake would run is held by a blocked provider-limit wait, or by a waiting one
  // past its deadline (admission blocks that too). TaskRunner admission would block the wake again
  // (`holdTaskForProviderLimit`) after the claim spent a slot of the wake budget, so repeated
  // deliveries burnt the budget in seconds (session a4c110be, 2026-11-16). Refuse before the claim.
  // An expired waiting hold is recorded as blocked and presented here, since a sleeping task is
  // not swept by the stuck-task reconciler: the chat then offers Resume. Owner Resume records the
  // wait as `released` first, so it passes. Eviction recovery is exempt: it claims once per
  // eviction (not a retry loop), and admission's block is what returns the evicted task to a
  // resumable sleep (`presentBlockedProviderLimitWait`).
  const sourceTask = context.sourceTask;
  const sourceWait =
    !options.evictionFence && sourceTask && !TERMINAL_RECOVERY_TASK_STATUSES.has(sourceTask.status)
      ? parseProviderLimitWait(sourceTask.providerLimitWaitJson)
      : null;
  if (sourceTask && sourceWait) {
    const expired = isExpiredProviderLimitWait(sourceWait, Date.now());
    if (sourceWait.phase === 'blocked' || expired) {
      if (expired) {
        try {
          const blocked = await blockExpiredProviderLimitWait(env, sourceTask, sourceWait);
          await presentBlockedProviderLimitWait(env, sourceTask, blocked);
        } catch (error) {
          // The refusal stands either way; the stuck-task sweep or admission blocks it later.
          log.warn('session_recovery.provider_limit_block_failed', {
            projectId,
            chatSessionId,
            taskId: sourceTask.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return refuse('provider_limit_blocked');
    }
  }
  // This message already tried the person's own machine. The snapshot keeps that failure's own
  // words, so nothing is recorded over them.
  const { requestedAt } = options;
  const machineFailedAt =
    requestedAt === undefined ? null : ownMachineWakeFailedAt(context.snapshot);
  if (requestedAt !== undefined && machineFailedAt !== null && requestedAt <= machineFailedAt) {
    return { status: 'unavailable', reason: 'own_machine_unavailable' };
  }

  const deletionSourceTaskId =
    sourceTaskGuard?.taskId ??
    context.sourceTask?.recoverySourceTaskId ??
    context.sourceTask?.id ??
    null;
  if (deletionSourceTaskId) {
    try {
      await assertReplacementDeletionConfirmed(env, {
        sourceTaskId: deletionSourceTaskId,
        projectId,
        userId: context.snapshot.userId,
      });
    } catch (error) {
      if (error instanceof WorkspaceDeletionUnconfirmedError) {
        return refuse('workspace_deletion_unconfirmed');
      }
      throw error;
    }
  }

  const recoveryTaskId = context.sourceTask?.id ?? sourceTaskGuard?.taskId ?? null;
  if (!recoveryTaskId) {
    return refuse('source_task_not_wakeable');
  }
  let placementResolution: RecoveryPlacementResolution;
  try {
    const resolved = await resolveRecoveryPlacement(db, env, context, recoveryTaskId, options);
    if ('error' in resolved) {
      return refuse(resolved.reason, resolved.error);
    }
    placementResolution = resolved;
  } catch (error) {
    log.warn('session_recovery.placement_resolution_deferred', {
      projectId,
      chatSessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return refuse('session_recovery_placement_lookup_failed');
  }

  const recoveryAttemptId = ulid();
  if (options.isDeliveryStillAuthorized && !(await options.isDeliveryStillAuthorized())) {
    return { status: 'unavailable', reason: 'source_task_not_wakeable' };
  }
  const claim = await claimSessionSnapshotRecovery(db, env, {
    chatSessionId,
    userId: context.snapshot.userId,
    taskId: recoveryTaskId,
    recoveryAttemptId,
    sourceTaskGuard,
    automaticEvictionRecovery: Boolean(options.evictionFence),
    startNewBurst: machineFailedAt !== null,
  });
  if (claim.status === 'unavailable') return refuse(claim.reason);
  if (claim.status === 'waking') return claim;
  const claimedTaskId = recoveryTaskId;

  if (options.evictionFence && !(await evictionRecoveryFenceMatches(env, options.evictionFence))) {
    await failSessionSnapshotRecovery(
      db,
      env,
      chatSessionId,
      claimedTaskId,
      'Eviction generation changed before recovery start',
      recoveryAttemptId
    );
    return { status: 'unavailable', reason: 'stale_eviction_generation' };
  }

  let recoveryTask: schema.Task | null = null;
  try {
    recoveryTask = await reactivateSleepingTask(
      env.DATABASE,
      db,
      context,
      chatSessionId,
      claimedTaskId,
      placementResolution,
      recoveryAttemptId,
      sourceTaskGuard
    );
    await startRecoveryTask(
      env,
      context,
      recoveryTask,
      chatSessionId,
      placementResolution,
      sourceTaskGuard,
      options,
      recoveryAttemptId
    );
    log.info('session_recovery.waking', {
      projectId,
      chatSessionId,
      taskId: recoveryTask.id,
      claimStatus: claim.status,
    });
    return { status: 'waking', taskId: recoveryTask.id };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof SourceTaskNotWakeableError) {
      await failSessionSnapshotRecovery(
        db,
        env,
        chatSessionId,
        claimedTaskId,
        message,
        recoveryAttemptId
      );
      return refuse('source_task_not_wakeable', message);
    }
    if (await ensureTaskRunnerStarted(env, claimedTaskId, recoveryAttemptId).catch(() => false)) {
      log.warn('session_recovery.start_response_ambiguous_but_durable', {
        projectId,
        chatSessionId,
        taskId: claimedTaskId,
        error: message,
      });
      return { status: 'waking', taskId: claimedTaskId };
    }
    const failure = sessionLifecycleError(env, `Session recovery failed: ${message}`);
    const retained = await returnFailedWakeToSleep(env.DATABASE, {
      taskId: claimedTaskId,
      projectId,
      chatSessionId,
      recoveryAttemptId,
      errorMessage: failure,
    });
    await failSessionSnapshotRecovery(
      db,
      env,
      chatSessionId,
      claimedTaskId,
      failure,
      recoveryAttemptId
    );
    log.error('session_recovery.start_failed', {
      projectId,
      chatSessionId,
      taskId: claimedTaskId,
      error: message,
    });
    return refuse(
      retained ? 'session_recovery_start_failed_retryable' : `recovery_start_failed:${message}`,
      message
    );
  }
}

export {
  canRepairSessionRecoveryRunner,
  startMissingSessionRecoveryRunner,
} from './session-recovery-owner-runner';
