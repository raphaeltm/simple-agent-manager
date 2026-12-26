import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import { startupFailureSleepSnapshotOwnershipSql } from './instant-startup-sleep-ownership';
import { blockedSleepEpisodeSql } from './session-sleep-episode';
import { closedSleepQuestionSql } from './session-sleep-question-record';
import { SLEEP_PRESERVED_TERMINAL_TASK_STATUS_SQL } from './sleep-preserved-task-status';

type Db = ReturnType<typeof drizzle<typeof schema>>;

export async function cancelScheduledSessionSleep(
  db: Db,
  chatSessionId: string,
  options: { preserveCompletedTaskIntent?: boolean } = {}
): Promise<void> {
  // Activity re-reports must fence an in-flight preparing claim without erasing
  // the terminal sleep intent: a completion intent protects the final response
  // from ledger cleanup, and a failed task's intent is its work-preservation
  // snapshot (`failed-task-preservation.ts`). Erasing either would let the
  // terminal reconcilers archive the session before it sleeps.
  // Exact startup preservation retains its claim even for a human follow-up:
  // the accepted delivery waits for sleep and cold wake instead of revoking it.
  const completing = sql`EXISTS (
    SELECT 1 FROM tasks completed_task
    WHERE completed_task.project_id = ${schema.sessionSnapshots.projectId}
      AND completed_task.status IN ${sql.raw(SLEEP_PRESERVED_TERMINAL_TASK_STATUS_SQL)}
      AND (
        completed_task.chat_session_id = ${chatSessionId}
        OR completed_task.id = (
          SELECT summary.task_id FROM session_summaries summary
          WHERE summary.id = ${chatSessionId}
            AND summary.project_id = ${schema.sessionSnapshots.projectId}
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM tasks live_task
        WHERE live_task.project_id = completed_task.project_id
          AND live_task.chat_session_id = ${chatSessionId}
          AND live_task.status NOT IN ('completed', 'failed', 'cancelled')
      )
  )`;
  const nowIso = new Date().toISOString();
  const snapshots = schema.sessionSnapshots;
  const preserve = options.preserveCompletedTaskIntent === true;
  // A human follow-up is new activity: it ends the bounded sleep-failure episode,
  // including one that ended blocked, so the next idle period gets a fresh budget
  // (`session-sleep-episode.ts`). A VM activity report ends the episode only where it
  // releases the intent; a re-reported stale turn of a finished task keeps the intent
  // and therefore the budget, or a stale report could reset it forever.
  const blockedEpisode = sql`${sql.raw(blockedSleepEpisodeSql('session_snapshots'))}`;
  await db
    .update(snapshots)
    .set({
      sleepStatus: preserve ? sql`CASE WHEN ${completing} THEN 'scheduled' ELSE NULL END` : null,
      // Once present, keep the same intent clock across heartbeat re-reports.
      sleepAfter: preserve
        ? sql`CASE WHEN ${completing} THEN COALESCE(${snapshots.sleepAfter}, ${nowIso}) ELSE NULL END`
        : null,
      sleepEpisodeStartedAt: preserve
        ? sql`CASE WHEN ${completing} THEN ${snapshots.sleepEpisodeStartedAt} ELSE NULL END`
        : null,
      sleepEpisodeFailures: preserve
        ? sql`CASE WHEN ${completing} THEN ${snapshots.sleepEpisodeFailures} ELSE 0 END`
        : 0,
      startupFailureIntentJson: preserve
        ? sql`CASE WHEN ${completing} THEN ${snapshots.startupFailureIntentJson} ELSE NULL END`
        : null,
      sleepFallbackJson: preserve ? sql`${snapshots.sleepFallbackJson}` : null,
      // The agent's own turn answers the question, so only a person's message closes it.
      ...(preserve ? {} : { sleepQuestionJson: closedSleepQuestionSql() }),
      sleepError: null,
      sleepClaimId: null,
      sleepClaimedAt: null,
      sleepStoppingSince: null,
      updatedAt: nowIso,
    })
    .where(
      and(
        eq(snapshots.chatSessionId, chatSessionId),
        isNull(snapshots.sleepingAt),
        // A startup capture can already hold the runtime's lifetime mutation
        // fence. Its exact claim must finish; durable follow-up delivery waits
        // for the completed sleep and wakes it instead of revoking the capture.
        sql`CASE WHEN ${snapshots.startupFailureIntentJson} IS NOT NULL
          THEN NOT (${sql.raw(startupFailureSleepSnapshotOwnershipSql('session_snapshots'))})
          ELSE 1 END`,
        or(
          isNull(snapshots.sleepStatus),
          inArray(snapshots.sleepStatus, ['scheduled', 'failed', 'preparing']),
          ...(preserve ? [] : [blockedEpisode])
        )
      )
    );
}
