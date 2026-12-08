/**
 * Recording a snapshot wake's outcome: the replacement workspace, a completed or
 * in-place restore, or a failed one. Split out of
 * `session-snapshot-recovery-lifecycle.ts`, which keeps the recovery claim
 * (`.claude/rules/18-file-size-limits.md`).
 */
import { and, eq, exists, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { alias } from 'drizzle-orm/sqlite-core';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { startupFailureSleepSnapshotOwnershipSql } from './instant-startup-sleep-ownership';
import { sessionLifecycleError } from './session-snapshot-artifacts';
import {
  archiveMigrationFenceCondition,
  type Db,
  restorableSnapshotCondition,
  TERMINAL_TASK_STATUSES,
} from './session-snapshot-recovery-conditions';

/** Exact attempt (including legacy NULL) and current task link fence delayed replay writes. */
export async function recordSessionSnapshotRecoveryWorkspace(
  db: Db,
  chatSessionId: string,
  taskId: string,
  workspaceId: string,
  recoveryAttemptId: string | null
): Promise<boolean> {
  const result = await db
    .update(schema.sessionSnapshots)
    .set({ recoveryWorkspaceId: workspaceId, updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, chatSessionId),
        eq(schema.sessionSnapshots.recoveryTaskId, taskId),
        recoveryAttemptId !== null
          ? eq(schema.sessionSnapshots.recoveryAttemptId, recoveryAttemptId)
          : isNull(schema.sessionSnapshots.recoveryAttemptId),
        inArray(schema.sessionSnapshots.recoveryStatus, ['waking', 'restored']),
        exists(
          db
            .select({ id: schema.tasks.id })
            .from(schema.tasks)
            .where(
              and(
                eq(schema.tasks.id, taskId),
                eq(schema.tasks.projectId, schema.sessionSnapshots.projectId),
                eq(schema.tasks.userId, schema.sessionSnapshots.userId),
                eq(schema.tasks.chatSessionId, schema.sessionSnapshots.chatSessionId),
                eq(schema.tasks.workspaceId, workspaceId),
                notInArray(schema.tasks.status, TERMINAL_TASK_STATUSES)
              )
            )
        )
      )
    )
    .run();
  return result.meta.changes > 0;
}

export async function completeSessionSnapshotRecovery(
  db: Db,
  chatSessionId: string,
  taskId: string,
  workspaceId: string,
  recoverySourceTaskId?: string | null,
  recoveryAttemptId?: string
): Promise<boolean> {
  return (
    (await completeSessionSnapshotRecoveryGeneration(
      db,
      chatSessionId,
      taskId,
      workspaceId,
      recoverySourceTaskId,
      recoveryAttemptId
    )) !== null
  );
}

/**
 * As `completeSessionSnapshotRecovery`, returning the generation this restore committed
 * (`snapshotGeneration` may be null for rows captured before generations existed), or null
 * when the completion was refused. A successor capture later replaces the row's live
 * generation, so callers that must name exactly what was restored keep this value.
 */
export async function completeSessionSnapshotRecoveryGeneration(
  db: Db,
  chatSessionId: string,
  taskId: string,
  workspaceId: string,
  recoverySourceTaskId?: string | null,
  recoveryAttemptId?: string
): Promise<{ snapshotGeneration: string | null } | null> {
  const recoveryTask = alias(schema.tasks, 'snapshot_recovery_task');
  const recoverySourceTask = alias(schema.tasks, 'snapshot_recovery_source_task');
  const liveSourceCondition = recoverySourceTaskId
    ? exists(
        db
          .select({ id: recoveryTask.id })
          .from(recoveryTask)
          .innerJoin(
            recoverySourceTask,
            and(
              eq(recoverySourceTask.id, recoverySourceTaskId),
              or(
                eq(recoverySourceTask.id, recoveryTask.id),
                eq(recoverySourceTask.id, recoveryTask.recoverySourceTaskId)
              ),
              eq(recoverySourceTask.projectId, recoveryTask.projectId)
            )
          )
          .where(
            and(
              eq(recoveryTask.id, taskId),
              eq(recoveryTask.chatSessionId, chatSessionId),
              or(
                eq(recoverySourceTask.id, recoveryTask.id),
                eq(recoveryTask.triggeredBy, 'session-recovery')
              ),
              notInArray(recoveryTask.status, TERMINAL_TASK_STATUSES),
              or(
                notInArray(recoverySourceTask.status, TERMINAL_TASK_STATUSES),
                and(
                  eq(recoverySourceTask.status, 'cancelled'),
                  eq(recoverySourceTask.supersededByTaskId, recoveryTask.id)
                )
              ),
              eq(recoveryTask.projectId, schema.sessionSnapshots.projectId)
            )
          )
      )
    : undefined;
  const result = await db
    .update(schema.sessionSnapshots)
    .set({
      recoveryStatus: 'restored',
      recoveryWorkspaceId: workspaceId,
      recoveryError: null,
      recoveryClaimedAt: null,
      sleepStatus: null,
      sleepAfter: null,
      sleepAttempts: 0,
      sleepError: null,
      sleepStoppingSince: null,
      // The wake ends any sleep-failure episode and consumes the fallback record the
      // wake prompt was built from (`session-sleep-episode.ts`).
      sleepEpisodeStartedAt: null,
      sleepEpisodeFailures: 0,
      sleepFallbackJson: null,
      sleepingAt: null,
      startupFailureIntentJson: null,
      recoveryAttempts: 0,
      recoveryFailedAt: null,
      // Set when the claim turns into a restore, never on a retry: the wake's commit starts
      // its task after this, and a later rewrite would read as an uncommitted restore
      // (`evictionWakeCommittedSql`).
      restoredAt: sql`CASE WHEN ${schema.sessionSnapshots.recoveryStatus} = 'restored'
        THEN ${schema.sessionSnapshots.restoredAt} ELSE ${new Date().toISOString()} END`,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, chatSessionId),
        eq(schema.sessionSnapshots.recoveryTaskId, taskId),
        recoveryAttemptId
          ? eq(schema.sessionSnapshots.recoveryAttemptId, recoveryAttemptId)
          : undefined,
        inArray(schema.sessionSnapshots.recoveryStatus, ['waking', 'restored']),
        liveSourceCondition
      )
    )
    .returning({ snapshotGeneration: schema.sessionSnapshots.snapshotGeneration });
  return result[0] ?? null;
}

/** Record the in-place Cloudflare Container wake after its DO restored the runtime. */
export async function markSessionSnapshotAwakeInPlace(
  env: Env,
  chatSessionId: string,
  taskId: string,
  workspaceId: string
): Promise<boolean> {
  const db = drizzle(env.DATABASE, { schema });
  const now = new Date().toISOString();
  const changed = await db
    .update(schema.sessionSnapshots)
    .set({
      sleepingAt: null,
      startupFailureIntentJson: null,
      recoveryStatus: 'restored',
      recoveryTaskId: taskId,
      recoveryWorkspaceId: workspaceId,
      recoveryError: null,
      recoveryClaimedAt: null,
      sleepStatus: null,
      sleepAfter: null,
      sleepAttempts: 0,
      sleepError: null,
      sleepStoppingSince: null,
      sleepEpisodeStartedAt: null,
      sleepEpisodeFailures: 0,
      sleepFallbackJson: null,
      recoveryAttempts: 0,
      recoveryFailedAt: null,
      // Only an asleep -> awake transition is a restore. The delivery adapter calls
      // this on every attempt to an Instant session (`commitContainerWake`), awake
      // or not, and `restored_at` dates a failed task's preservation episode
      // (`failed-task-preservation-release.ts`). SQLite evaluates SET expressions
      // against the row as it was before this update.
      restoredAt: sql`CASE WHEN ${schema.sessionSnapshots.sleepingAt} IS NOT NULL THEN ${now} ELSE ${schema.sessionSnapshots.restoredAt} END`,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, chatSessionId),
        eq(schema.sessionSnapshots.workspaceId, workspaceId),
        sql`CASE WHEN ${schema.sessionSnapshots.startupFailureIntentJson} IS NOT NULL
          AND ${schema.sessionSnapshots.sleepingAt} IS NULL
          THEN NOT (${sql.raw(startupFailureSleepSnapshotOwnershipSql('session_snapshots'))})
          ELSE 1 END`,
        restorableSnapshotCondition(),
        archiveMigrationFenceCondition(db, chatSessionId)
      )
    )
    .returning({ id: schema.sessionSnapshots.id });
  if (changed.length > 0) return true;
  // No snapshot is an ordinary awake session. A held unslept startup capture
  // must also withhold the ProjectData/task wake, not only its D1 marker update.
  const held = await env.DATABASE.prepare(
    `SELECT 1 AS held FROM session_snapshots
    WHERE chat_session_id=? AND (workspace_id IS NOT ? OR (
      sleeping_at IS NULL AND (${startupFailureSleepSnapshotOwnershipSql('session_snapshots')}))) LIMIT 1`
  )
    .bind(chatSessionId, workspaceId)
    .first();
  return held === null;
}

export async function failSessionSnapshotRecovery(
  db: Db,
  env: Env,
  chatSessionId: string,
  taskId: string,
  error: string,
  recoveryAttemptId?: string
): Promise<void> {
  await db
    .update(schema.sessionSnapshots)
    .set({
      recoveryStatus: 'failed',
      recoveryError: sessionLifecycleError(env, error),
      recoveryClaimedAt: null,
      // The clean-failure timestamp the attempt budget decays from. Only a
      // reported failure sets it; an attempt that never returns leaves it NULL
      // and keeps its slot spent (`session-snapshot-recovery-budget.ts`).
      // `failAndRestoreSessionRecoveryHandoff` is the OTHER writer of this
      // status and stamps the same anchor; the pair is pinned by
      // `session-snapshot-failed-writer-coverage.test.ts`.
      recoveryFailedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, chatSessionId),
        eq(schema.sessionSnapshots.recoveryTaskId, taskId),
        recoveryAttemptId
          ? eq(schema.sessionSnapshots.recoveryAttemptId, recoveryAttemptId)
          : undefined,
        inArray(schema.sessionSnapshots.recoveryStatus, ['waking', 'restored'])
      )
    );
}
