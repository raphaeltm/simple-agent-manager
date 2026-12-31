/**
 * The session snapshot purge (seven days after sleep by default): terminalize the sleeping chat, delete its R2
 * objects, then remove the D1 metadata. Split out of \`d1-retention.ts\`
 * (\`.claude/rules/18-file-size-limits.md\`).
 */
import type { Env } from '../env';
import { log } from '../lib/logger';
import { parsePositiveInt } from '../lib/route-helpers';
import {
  expireDegradedSleepingConversations,
  expireSleepingConversation,
} from '../services/session-expiry';
import { isSaveKept, purgeKeptSaves } from '../services/session-kept-saves';
import { DEFAULT_SESSION_SLEEP_CLAIM_LEASE_MS } from '../services/session-snapshots';
import { destroyVmAgentContainer } from '../services/vm-agent-container';
import {
  countHeldFinishedSnapshots,
  purgeFinishedSnapshotCandidates,
  selectFinishedSnapshotCandidates,
} from './finished-session-snapshot-purge';
import {
  type D1MutationResult,
  isEnabled,
  mutationChanges,
  type ScheduledSweepResult,
} from './retention-helpers';
import { purgeSnapshotObjectIntents } from './session-snapshot-purge-objects';

export const DEFAULT_SESSION_SNAPSHOT_PURGE_BATCH_SIZE = 250;

export interface SessionSnapshotPurgeStats extends ScheduledSweepResult {
  batchSize: number;
  deletedSnapshots: number;
  deletedFinishedSnapshots: number;
  heldCaptureSnapshots: number | null;
  heldStateSnapshots: number | null;
  deletedObjects: number;
  deletedKeptSaves: number;
  errors: number;
}

function sessionSnapshotPurgeBatchSize(env: Env): number {
  return parsePositiveInt(
    env.SESSION_SNAPSHOT_PURGE_BATCH_SIZE,
    DEFAULT_SESSION_SNAPSHOT_PURGE_BATCH_SIZE
  );
}

function emptySessionSnapshotPurgeStats(
  env: Env,
  overrides: Partial<SessionSnapshotPurgeStats> = {}
): SessionSnapshotPurgeStats {
  return {
    enabled: true,
    skipped: false,
    skipReason: null,
    batchSize: sessionSnapshotPurgeBatchSize(env),
    deletedSnapshots: 0,
    deletedFinishedSnapshots: 0,
    heldCaptureSnapshots: 0,
    heldStateSnapshots: 0,
    deletedObjects: 0,
    deletedKeptSaves: 0,
    errors: 0,
    ...overrides,
  };
}

/**
 * Sleeping snapshots the purge retires: complete ones, and those a bounded
 * sleep fallback slept with (`sleep_fallback_json`, `session-sleep-episode.ts`), so a
 * fallback sleep keeps the same wake window and is cleaned up — R2 bundle included —
 * exactly like any other sleep. Other degraded sleeps receive the same terminal task outcome through the
 * metadata-only pass; their R2 artifacts remain outside this purge (idea
 * 01M05HTJHCWXCG5YZJ6TB3Y2AG).
 */
const PURGEABLE_SLEEPING_SNAPSHOT_SQL = `(status = 'available'
         OR (status = 'degraded' AND sleep_fallback_json IS NOT NULL))`;

/** Terminalize expired sessions, remove their R2 state, then purge bounded D1 metadata. */
export async function runSessionSnapshotPurge(
  env: Env,
  now: Date = new Date()
): Promise<SessionSnapshotPurgeStats> {
  if (!isEnabled(env.SESSION_SNAPSHOT_PURGE_ENABLED)) {
    return emptySessionSnapshotPurgeStats(env, {
      enabled: false,
      skipped: true,
      skipReason: 'disabled',
    });
  }

  const batchSize = sessionSnapshotPurgeBatchSize(env);
  await expireDegradedSleepingConversations(env, now, batchSize);
  const purgeClaimId = crypto.randomUUID();
  const staleClaimBefore = new Date(
    now.getTime() -
      parsePositiveInt(env.SESSION_SLEEP_CLAIM_LEASE_MS, DEFAULT_SESSION_SLEEP_CLAIM_LEASE_MS)
  ).toISOString();
  let errors = 0;
  const finishedCandidates = await selectFinishedSnapshotCandidates(
    env,
    now,
    staleClaimBefore,
    batchSize
  ).catch((error) => {
    errors++;
    log.warn('session_snapshot_finished_purge.selection_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  });
  // Both classes share B slots. Reserve half for finished saves, borrow unused
  // slots in either direction. At B=1 alternate the reservation every cron tick.
  const finishedReservation = Math.min(
    finishedCandidates.length,
    batchSize === 1 ? now.getUTCMinutes() % 2 : Math.floor(batchSize / 2)
  );
  const candidates = await env.DATABASE.prepare(
    `SELECT id, project_id, workspace_id, node_id, chat_session_id, runtime,
            home_r2_key, wip_r2_key, manifest_r2_key, snapshot_generation
     FROM session_snapshots
     WHERE expires_at < ?
       AND sleeping_at IS NOT NULL
       AND (
         (${PURGEABLE_SLEEPING_SNAPSHOT_SQL} AND sleep_status = 'sleeping'
          AND (recovery_status IS NULL OR recovery_status != 'waking'))
         OR
         (status = 'expired' AND sleep_status = 'purging'
          AND (sleep_claimed_at IS NULL OR sleep_claimed_at <= ?))
       )
     ORDER BY expires_at ASC, id ASC
     LIMIT ?`
  )
    .bind(now.toISOString(), staleClaimBefore, batchSize - finishedReservation)
    .all<{
      id: string;
      project_id: string | null;
      workspace_id: string | null;
      node_id: string | null;
      chat_session_id: string;
      runtime: string | null;
      home_r2_key: string | null;
      wip_r2_key: string | null;
      manifest_r2_key: string | null;
      snapshot_generation: string | null;
    }>();
  let deletedSnapshots = 0;
  let deletedObjects = 0;

  for (const candidate of candidates.results ?? []) {
    try {
      const claim = (await env.DATABASE.prepare(
        `UPDATE session_snapshots
         SET status = 'expired', sleep_status = 'purging', sleep_claim_id = ?,
             sleep_claimed_at = ?, updated_at = ?
         WHERE id = ? AND expires_at < ? AND sleeping_at IS NOT NULL
           AND (
             (${PURGEABLE_SLEEPING_SNAPSHOT_SQL} AND sleep_status = 'sleeping'
              AND (recovery_status IS NULL OR recovery_status != 'waking'))
             OR
             (status = 'expired' AND sleep_status = 'purging'
              AND (sleep_claimed_at IS NULL OR sleep_claimed_at <= ?))
           )`
      )
        .bind(
          purgeClaimId,
          now.toISOString(),
          now.toISOString(),
          candidate.id,
          now.toISOString(),
          staleClaimBefore
        )
        .run()) as D1MutationResult;
      if (mutationChanges(claim) === 0) continue;

      // Once the restore window expires the chat becomes terminal,
      // preventing a later follow-up from silently starting without its state.
      if (candidate.project_id) {
        if (
          !(await expireSleepingConversation(
            env,
            candidate.project_id,
            candidate.chat_session_id,
            now
          ))
        )
          continue;
      }
      if (candidate.runtime === 'cf-container' && candidate.node_id) {
        await destroyVmAgentContainer(env, candidate.node_id);
      }

      const objectKeys = [
        candidate.home_r2_key,
        candidate.wip_r2_key,
        candidate.manifest_r2_key,
      ].filter((key): key is string => Boolean(key));
      // A kept save outlives the row that first recorded it; `purgeKeptSaves` deletes it later.
      if (
        objectKeys.length > 0 &&
        !(await isSaveKept(env, candidate.chat_session_id, candidate.snapshot_generation))
      ) {
        await env.R2.delete(objectKeys);
        deletedObjects += objectKeys.length;
      }

      const result = (await env.DATABASE.prepare(
        `DELETE FROM session_snapshots
         WHERE id = ? AND expires_at < ? AND sleeping_at IS NOT NULL
           AND status = 'expired' AND sleep_status = 'purging' AND sleep_claim_id = ?`
      )
        .bind(candidate.id, now.toISOString(), purgeClaimId)
        .run()) as D1MutationResult;
      deletedSnapshots += mutationChanges(result);
    } catch (error) {
      errors++;
      log.warn('session_snapshot_purge.failed', {
        snapshotId: candidate.id,
        projectId: candidate.project_id,
        workspaceId: candidate.workspace_id,
        chatSessionId: candidate.chat_session_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const finished = await purgeFinishedSnapshotCandidates(
    env,
    now,
    staleClaimBefore,
    finishedCandidates.slice(0, batchSize - (candidates.results?.length ?? 0))
  );
  const objects = await purgeSnapshotObjectIntents(
    env,
    now,
    batchSize,
    now.getTime() - Date.parse(staleClaimBefore)
  ).catch((error) => {
    log.warn('session_snapshot_object_purge.selection_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { deletedObjects: 0, errors: 1 };
  });
  const kept = await purgeKeptSaves(env, now, batchSize);
  const held = await countHeldFinishedSnapshots(env, now).catch((error) => {
    errors++;
    log.warn('session_snapshot_finished_purge.count_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  });

  return emptySessionSnapshotPurgeStats(env, {
    batchSize,
    deletedSnapshots: deletedSnapshots + finished.deleted,
    deletedFinishedSnapshots: finished.deleted,
    heldCaptureSnapshots: held?.unfinished ?? null,
    heldStateSnapshots: held?.unclear ?? null,
    deletedObjects: deletedObjects + objects.deletedObjects + kept.deletedObjects,
    deletedKeptSaves: kept.deleted,
    errors: errors + finished.errors + objects.errors + kept.errors,
  });
}

export async function runScheduledSessionSnapshotPurge(
  env: Env,
  now: Date = new Date()
): Promise<SessionSnapshotPurgeStats> {
  if (!isEnabled(env.SESSION_SNAPSHOT_PURGE_ENABLED)) {
    return emptySessionSnapshotPurgeStats(env, {
      enabled: false,
      skipped: true,
      skipReason: 'disabled',
    });
  }

  // Expiry is already bounded by SESSION_SNAPSHOT_PURGE_BATCH_SIZE. Run it on
  // every operational cron tick so an expired sleeping session is not retained
  // for up to another daily interval.
  return runSessionSnapshotPurge(env, now);
}
