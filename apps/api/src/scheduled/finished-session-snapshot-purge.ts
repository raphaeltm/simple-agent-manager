/** Storage-only expiry for chats that ended after waking. Never ends a chat or destroys compute. */
import { and, asc, eq, lt, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { parsePositiveInt } from '../lib/route-helpers';
import { DEFAULT_SESSION_SNAPSHOT_UPLOAD_URL_TTL_SECONDS } from '../services/session-snapshot-direct-upload';
import { snapshotObjectCleanupIntent } from './session-snapshot-purge-objects';

/**
 * Mirror loadRecoveryContext/claimSessionSnapshotRecovery (VM) and
 * loadRuntimeRecoveryContext/persistRuntimeRecovering (Instant). A deleted SOURCE
 * workspace alone says nothing: a wake moves the chat binding and records a recovery
 * workspace/task. Any non-deleted or unknown workspace state is inconclusive, including
 * sleeping, stopped, creating, recovery and error. Unknown chat/recovery/sleep states
 * also veto deletion. The D1 summary is only extra terminal evidence, never wake authority.
 * A terminal_failed row can still have blocked-stop reconciliation queued in
 * sleep_after; only a NULL deadline proves that work is no longer pending.
 * PR #3392 retains sleeping_at through the VM handoff; that remains protected here.
 */
export const FINISHED_SESSION_SNAPSHOT_SQL = `
  sleeping_at IS NULL
  AND sleep_after IS NULL
  AND (sleep_status IS NULL OR sleep_status = 'terminal_failed')
  AND (recovery_status IS NULL OR recovery_status IN ('restored', 'failed'))
  AND status IN ('available', 'degraded', 'pending')
  AND startup_failure_intent_json IS NULL
  AND NOT EXISTS (SELECT 1 FROM session_summaries summary
    WHERE summary.id = session_snapshots.chat_session_id
      AND (summary.status IS NULL OR summary.status NOT IN ('stopped', 'failed')))
  AND (project_id IS NULL OR EXISTS (SELECT 1 FROM session_summaries summary
    WHERE summary.id = session_snapshots.chat_session_id AND summary.status IN ('stopped', 'failed')))
  AND NOT EXISTS (SELECT 1 FROM workspaces current
    WHERE current.chat_session_id = session_snapshots.chat_session_id
      AND current.status IS NOT 'deleted')
  AND NOT EXISTS (SELECT 1 FROM workspaces current
    WHERE current.id IN (session_snapshots.workspace_id, session_snapshots.recovery_workspace_id,
      (SELECT summary.workspace_id FROM session_summaries summary
        WHERE summary.id = session_snapshots.chat_session_id))
      AND current.status IS NOT 'deleted')
  AND NOT EXISTS (SELECT 1 FROM tasks owner
    WHERE owner.chat_session_id = session_snapshots.chat_session_id
      AND (owner.status IS NULL OR owner.status NOT IN ('completed', 'failed', 'cancelled')))
  AND NOT EXISTS (SELECT 1 FROM tasks owner
    WHERE owner.id IN (session_snapshots.recovery_task_id,
      (SELECT summary.task_id FROM session_summaries summary
        WHERE summary.id = session_snapshots.chat_session_id))
      AND (owner.status IS NULL OR owner.status NOT IN ('completed', 'failed', 'cancelled')))`;

function eligible(env: Env, now: Date, staleBefore: string) {
  // Artifact authorization advances updated_at AFTER minting its presigned URL.
  // That authority can outlive the sleep claim lease; don't drain a capture while
  // it can still upload. Workspace callback uploads also require a live workspace.
  const captureBefore = new Date(
    Math.min(
      Date.parse(staleBefore),
      now.getTime() -
        parsePositiveInt(
          env.SESSION_SNAPSHOT_UPLOAD_URL_TTL_SECONDS,
          DEFAULT_SESSION_SNAPSHOT_UPLOAD_URL_TTL_SECONDS
        ) *
          1000
    )
  ).toISOString();
  return and(
    sql.raw(FINISHED_SESSION_SNAPSHOT_SQL),
    sql`${schema.sessionSnapshots.captureGeneration} IS NULL`,
    lt(schema.sessionSnapshots.expiresAt, now.toISOString()),
    sql`julianday(${schema.sessionSnapshots.expiresAt}) IS NOT NULL`,
    // prepare/progress/completion all advance this clock. Old pending rows may have
    // unused object keys, but a recent capture or retry must win, even on an old save.
    lt(schema.sessionSnapshots.updatedAt, captureBefore),
    sql`julianday(${schema.sessionSnapshots.updatedAt}) IS NOT NULL`
  );
}

export async function selectFinishedSnapshotCandidates(
  env: Env,
  now: Date,
  staleBefore: string,
  batchSize: number
) {
  return drizzle(env.DATABASE, { schema })
    .select({
      id: schema.sessionSnapshots.id,
      generation: schema.sessionSnapshots.snapshotGeneration,
      capture: schema.sessionSnapshots.captureGeneration,
      updatedAt: schema.sessionSnapshots.updatedAt,
    })
    .from(schema.sessionSnapshots)
    .where(
      and(
        eligible(env, now, staleBefore),
        or(
          sql`${schema.sessionSnapshots.sleepClaimedAt} IS NULL`,
          sql`${schema.sessionSnapshots.sleepClaimedAt} <= ${staleBefore}`
        )
      )
    )
    .orderBy(asc(schema.sessionSnapshots.expiresAt), asc(schema.sessionSnapshots.id))
    .limit(batchSize);
}

type Candidate = Awaited<ReturnType<typeof selectFinishedSnapshotCandidates>>[number];

/** Count held storage by cause so successful deletion is never mistaken for a drained backlog. */
export async function countHeldFinishedSnapshots(env: Env, now: Date) {
  const state = sql.raw(FINISHED_SESSION_SNAPSHOT_SQL);
  return drizzle(env.DATABASE, { schema })
    .select({
      unfinished:
        sql<number>`COALESCE(SUM(CASE WHEN (${state}) AND capture_generation IS NOT NULL THEN 1 ELSE 0 END), 0)`.mapWith(
          Number
        ),
      unclear:
        sql<number>`COALESCE(SUM(CASE WHEN COALESCE((${state}), 0) = 0 THEN 1 ELSE 0 END), 0)`.mapWith(
          Number
        ),
    })
    .from(schema.sessionSnapshots)
    .where(
      and(
        sql`${schema.sessionSnapshots.sleepingAt} IS NULL`,
        lt(schema.sessionSnapshots.expiresAt, now.toISOString()),
        sql`(home_r2_key IS NOT NULL OR wip_r2_key IS NOT NULL OR manifest_r2_key IS NOT NULL)`
      )
    )
    .get();
}

export async function purgeFinishedSnapshotCandidates(
  env: Env,
  now: Date,
  staleBefore: string,
  candidates: Candidate[]
): Promise<{ deleted: number; deletedObjects: number; errors: number }> {
  const db = drizzle(env.DATABASE, { schema });
  const stats = { deleted: 0, deletedObjects: 0, errors: 0 };
  for (const candidate of candidates) {
    try {
      const identity = and(
        eq(schema.sessionSnapshots.id, candidate.id),
        sql`${schema.sessionSnapshots.snapshotGeneration} IS ${candidate.generation}`,
        sql`${schema.sessionSnapshots.captureGeneration} IS ${candidate.capture}`,
        eq(schema.sessionSnapshots.updatedAt, candidate.updatedAt)
      );
      const claimId = crypto.randomUUID();
      const claimed = await db
        .update(schema.sessionSnapshots)
        // A claim does not revoke a concurrent capture or wake. Every destructive
        // condition is re-evaluated in DELETE, which must precede any R2 call.
        .set({ sleepClaimId: claimId, sleepClaimedAt: now.toISOString() })
        .where(
          and(
            identity,
            eligible(env, now, staleBefore),
            or(
              sql`${schema.sessionSnapshots.sleepClaimedAt} IS NULL`,
              sql`${schema.sessionSnapshots.sleepClaimedAt} <= ${staleBefore}`
            )
          )
        )
        .returning({ id: schema.sessionSnapshots.id });
      if (claimed.length !== 1) continue;

      const finalGuard = and(
        identity,
        eligible(env, now, staleBefore),
        eq(schema.sessionSnapshots.sleepClaimId, claimId)
      );
      const row = await db.select().from(schema.sessionSnapshots).where(finalGuard).get();
      if (!row) continue;
      const keys = [row.homeR2Key, row.wipR2Key, row.manifestR2Key];
      const guard = db
        .select({ id: schema.sessionSnapshots.id })
        .from(schema.sessionSnapshots)
        .where(finalGuard)
        .toSQL();
      const remove = db
        .delete(schema.sessionSnapshots)
        .where(finalGuard)
        .returning({ id: schema.sessionSnapshots.id })
        .toSQL();
      // One atomic transaction transfers object ownership before metadata can go.
      // A crash cannot strand the objects, and a successor owns distinct immutable keys.
      const results = await env.DATABASE.batch([
        snapshotObjectCleanupIntent(
          env.DATABASE,
          guard,
          {
            id: claimId,
            chatSessionId: row.chatSessionId,
            generation: row.snapshotGeneration,
            keys,
          },
          now
        ),
        env.DATABASE.prepare(remove.sql).bind(...remove.params),
      ]);
      stats.deleted += results[1]?.results?.length ?? 0;
    } catch (error) {
      stats.errors++;
      log.warn('session_snapshot_finished_purge.failed', {
        snapshotId: candidate.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return stats;
}
