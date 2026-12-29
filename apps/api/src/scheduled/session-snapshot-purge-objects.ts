/** Durable R2 cleanup after the snapshot's guarded metadata deletion commits. */
import * as v from 'valibot';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { resolveAdminSetting } from '../services/admin-settings-resolution';
import { DEFAULT_SNAPSHOT_OBJECT_MAX_RETRY_DELAY_MS } from '../services/admin-settings-session-snapshot-definitions';
import { isSaveKept } from '../services/session-kept-saves';
import { mutationChanges } from './retention-helpers';

const SafeString = v.string('Expected a string');
const NullableString = v.nullable(v.string('Expected a string or null'));
const CleanupRow = v.object(
  {
    id: v.pipe(SafeString, v.nonEmpty('Expected a nonempty string')),
    chat_session_id: SafeString,
    snapshot_generation: NullableString,
    home_r2_key: NullableString,
    wip_r2_key: NullableString,
    manifest_r2_key: NullableString,
  },
  'Expected a cleanup record'
);

/** Retain ownership indefinitely; old failures yield their slots at a bounded retry rate. */
function retryDeadline(candidate: unknown, now: Date, leaseMs: number, capMs: number): string {
  const created =
    typeof candidate === 'object' &&
    candidate !== null &&
    'created_at' in candidate &&
    typeof candidate.created_at === 'string'
      ? Date.parse(candidate.created_at)
      : NaN;
  const age = Number.isFinite(created) ? Math.max(0, now.getTime() - created) : capMs;
  return new Date(now.getTime() + Math.max(leaseMs, Math.min(age, capMs))).toISOString();
}

/** Same atomic batch as the final guarded snapshot DELETE; never call by itself. */
export function snapshotObjectCleanupIntent(
  database: D1Database,
  guard: { sql: string; params: unknown[] },
  input: {
    id: string;
    chatSessionId: string;
    generation: string | null;
    keys: (string | null)[];
  },
  now: Date
): D1PreparedStatement {
  return database
    .prepare(
      `INSERT INTO session_snapshot_purge_objects
    (id, chat_session_id, snapshot_generation, home_r2_key, wip_r2_key, manifest_r2_key,
     created_at, retry_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (${guard.sql})`
    )
    .bind(
      input.id,
      input.chatSessionId,
      input.generation,
      ...input.keys,
      now.toISOString(),
      now.toISOString(),
      ...guard.params
    );
}

/** A crash or failed R2 operation retains its row; retries are idempotent and fenced by retry_at. */
export async function purgeSnapshotObjectIntents(
  env: Env,
  now: Date,
  batchSize: number,
  leaseMs: number,
  maxRetryDelayMs?: number
): Promise<{ deletedObjects: number; errors: number }> {
  const capMs =
    maxRetryDelayMs ??
    Number(await resolveAdminSetting(env, 'sessionSnapshots.objectCleanupMaxRetryDelayMs'));
  const safeCapMs =
    Number.isSafeInteger(capMs) && capMs > 0 ? capMs : DEFAULT_SNAPSHOT_OBJECT_MAX_RETRY_DELAY_MS;
  const result = await env.DATABASE.prepare(
    `SELECT rowid AS cleanup_row_id, created_at, id, chat_session_id, snapshot_generation,
    home_r2_key, wip_r2_key, manifest_r2_key
    FROM session_snapshot_purge_objects WHERE retry_at <= ? ORDER BY retry_at, id LIMIT ?`
  )
    .bind(now.toISOString(), batchSize)
    .all<unknown>();
  const stats = { deletedObjects: 0, errors: 0 };
  for (const candidate of result.results ?? []) {
    const retryAt = retryDeadline(candidate, now, leaseMs, safeCapMs);
    const parsed = v.safeParse(CleanupRow, candidate);
    if (!parsed.success) {
      stats.errors++;
      const id =
        typeof candidate === 'object' &&
        candidate !== null &&
        'id' in candidate &&
        typeof candidate.id === 'string'
          ? candidate.id
          : null;
      const cleanupRowId =
        typeof candidate === 'object' &&
        candidate !== null &&
        'cleanup_row_id' in candidate &&
        typeof candidate.cleanup_row_id === 'number'
          ? candidate.cleanup_row_id
          : null;
      try {
        if (cleanupRowId !== null)
          await env.DATABASE.prepare(
            'UPDATE session_snapshot_purge_objects SET retry_at = ? WHERE rowid = ? AND retry_at <= ?'
          )
            .bind(retryAt, cleanupRowId, now.toISOString())
            .run();
      } catch {
        log.warn('session_snapshot_object_purge.invalid_row_backoff_failed', {
          cleanupId: id,
          cleanupRowId,
        });
      }
      log.warn('session_snapshot_object_purge.invalid_row', {
        cleanupId: id,
        cleanupRowId,
        // Every schema message is static: Valibot defaults can interpolate object keys.
        issues: parsed.issues.map((issue) => ({
          field: issue.path?.map((part) => String(part.key)).join('.') ?? '',
          message: issue.message,
        })),
      });
      continue;
    }
    const row = parsed.output;
    try {
      const claim = await env.DATABASE.prepare(
        `UPDATE session_snapshot_purge_objects
        SET retry_at = ? WHERE id = ? AND retry_at <= ?`
      )
        .bind(retryAt, row.id, now.toISOString())
        .run();
      if (mutationChanges(claim) !== 1) continue;
      const present = [row.home_r2_key, row.wip_r2_key, row.manifest_r2_key].filter(
        (key): key is string => key !== null
      );
      const keys =
        present.length && !(await isSaveKept(env, row.chat_session_id, row.snapshot_generation))
          ? present
          : [];
      if (keys.length) {
        await env.R2.delete([...new Set(keys)]);
        stats.deletedObjects += new Set(keys).size;
      }
      // Positive kept ownership transfers cleanup; an absent kept row deletes objects here.
      await env.DATABASE.prepare(
        'DELETE FROM session_snapshot_purge_objects WHERE id = ? AND retry_at = ?'
      )
        .bind(row.id, retryAt)
        .run();
    } catch (error) {
      stats.errors++;
      log.warn('session_snapshot_object_purge.failed', {
        cleanupId: row.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return stats;
}
