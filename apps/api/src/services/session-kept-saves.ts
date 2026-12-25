/**
 * Saves SAM keeps after a wake could not restore their files.
 *
 * `session_snapshots` holds only a chat's current save, and the next completed sleep deletes the
 * one it replaces (`completeSessionSnapshot`). After a failed restore that would delete the only
 * copy of work the fresh agent never received. A row in `session_snapshot_kept_saves` protects that
 * generation's R2 objects until it expires, and `recover_saved_files`
 * (`routes/mcp/kept-save-tools.ts`) puts them back into the workspace. Nothing is copied.
 *
 * Who deletes a generation's objects:
 * - The generation is still the chat's current save: the snapshot's own lifecycle does. Discarding
 *   the kept row then only lifts the protection.
 * - It was replaced or purged: discarding the kept row deletes them.
 * Both sides decide with one conditional D1 write, so neither can leave the objects to the other.
 */
import { and, asc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { maybeJsonRecord } from '../lib/runtime-validation';
import { ulid } from '../lib/ulid';
import { resolveAdminSettingDetailsMany } from './admin-settings-resolution';
import { DEFAULT_KEPT_SAVE_DAYS, DEFAULT_KEPT_SAVES_PER_CHAT } from './session-kept-save-settings';

type Db = ReturnType<typeof drizzle<typeof schema>>;
export type KeptSave = schema.SessionSnapshotKeptSave;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The parts of a save a failed restore did bring back. */
export interface RestoredParts {
  home: boolean;
  repository: boolean;
}

/** What a restore that did not succeed means for the chat's files. */
export type FailedRestoreReport =
  /** Every saved file came back; only the agent's own session could not resume. */
  | { kind: 'files_restored'; generation: string | null }
  /** No saved file is missing, but the checkout is not on the commit the save recorded. */
  | { kind: 'commit_not_restored'; generation: string; baseCommit: string | null }
  /** The save held no files. */
  | { kind: 'nothing_saved'; generation: string | null }
  /** Files are missing and the save is kept. */
  | { kind: 'kept'; generation: string; save: KeptSave }
  /** Files are missing and the chat already keeps as many saves as it may. */
  | { kind: 'limit_reached'; generation: string; limit: number };

export interface SaveOwner {
  chatSessionId: string;
  projectId: string;
  userId: string;
}

/**
 * Read `restoredParts` from a VM agent's `degraded` restore response
 * (`handleRestoreAgentSession`). Agents released before that field leave it out; the caller must
 * then treat every saved file as possibly missing.
 */
export function parseRestoredParts(response: unknown): RestoredParts | null {
  const parts = maybeJsonRecord(maybeJsonRecord(response)?.restoredParts);
  return typeof parts?.home === 'boolean' && typeof parts.repository === 'boolean'
    ? { home: parts.home, repository: parts.repository }
    : null;
}

async function keptSaveLimits(env: Env): Promise<{ days: number; perChat: number }> {
  const [days, perChat] = await resolveAdminSettingDetailsMany(env, [
    'chat.keptSaveDays',
    'chat.keptSavesPerChat',
  ]);
  return {
    days: typeof days?.value === 'number' ? days.value : DEFAULT_KEPT_SAVE_DAYS,
    perChat: typeof perChat?.value === 'number' ? perChat.value : DEFAULT_KEPT_SAVES_PER_CHAT,
  };
}

function ownedBy(owner: SaveOwner) {
  return and(
    eq(schema.sessionSnapshotKeptSaves.chatSessionId, owner.chatSessionId),
    eq(schema.sessionSnapshotKeptSaves.projectId, owner.projectId),
    eq(schema.sessionSnapshotKeptSaves.userId, owner.userId)
  );
}

function findGeneration(db: Db, owner: SaveOwner, generation: string) {
  return db
    .select()
    .from(schema.sessionSnapshotKeptSaves)
    .where(and(ownedBy(owner), eq(schema.sessionSnapshotKeptSaves.snapshotGeneration, generation)))
    .get();
}

/** Size of a saved object; null when the store says it is gone. */
async function savedObjectBytes(env: Env, key: string | null): Promise<number | null> {
  if (!key) return null;
  return (await env.R2.head(key))?.size ?? null;
}

function savedBranch(manifestJson: string | null): string | null {
  if (!manifestJson) return null;
  try {
    const branch = maybeJsonRecord(maybeJsonRecord(JSON.parse(manifestJson))?.git)?.branch;
    return typeof branch === 'string' && branch ? branch : null;
  } catch {
    return null;
  }
}

/**
 * Record that a wake did not restore its save, and keep the save when files are missing. Call this
 * before the fresh agent starts, because only a later sleep can replace the save. Safe to repeat: a
 * generation is kept once, and a repeat returns the first record so the chat notice stays the same.
 * Throws when a save that should be kept could not be recorded, so the wake retries instead of
 * going on without it.
 */
export async function keepSaveAfterFailedRestore(
  db: Db,
  env: Env,
  owner: SaveOwner,
  restored: RestoredParts | null,
  now = new Date()
): Promise<FailedRestoreReport> {
  const snapshot = await db
    .select()
    .from(schema.sessionSnapshots)
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, owner.chatSessionId),
        eq(schema.sessionSnapshots.projectId, owner.projectId),
        eq(schema.sessionSnapshots.userId, owner.userId)
      )
    )
    .get();
  const generation = snapshot?.snapshotGeneration ?? null;
  if (!snapshot || !generation || (!snapshot.homeR2Key && !snapshot.wipR2Key)) {
    return { kind: 'nothing_saved', generation };
  }
  const existing = await findGeneration(db, owner, generation);
  if (existing) return { kind: 'kept', generation, save: existing };

  const [homeBytes, wipBytes] = await Promise.all([
    savedObjectBytes(env, snapshot.homeR2Key),
    savedObjectBytes(env, snapshot.wipR2Key),
  ]);
  if (homeBytes === null && wipBytes === null) return { kind: 'nothing_saved', generation };
  if (
    restored &&
    (homeBytes === null || restored.home) &&
    (wipBytes === null || restored.repository)
  ) {
    return restored.repository
      ? { kind: 'files_restored', generation }
      : { kind: 'commit_not_restored', generation, baseCommit: snapshot.baseCommit };
  }

  const limits = await keptSaveLimits(env);
  const id = ulid();
  const homeKey = homeBytes === null ? null : snapshot.homeR2Key;
  const wipKey = wipBytes === null ? null : snapshot.wipR2Key;
  // Reads the snapshot row again inside the write: if a newer save replaced this generation in the
  // meantime its objects are already being deleted, so nothing is recorded as kept.
  await db.run(sql`
    INSERT INTO session_snapshot_kept_saves (
      id, chat_session_id, snapshot_generation, project_id, user_id, home_r2_key, wip_r2_key,
      manifest_r2_key, home_sha256, wip_sha256, total_bytes, base_commit, git_branch,
      home_restored, repository_restored, created_at, expires_at)
    SELECT ${id}, chat_session_id, snapshot_generation, project_id, user_id, ${homeKey}, ${wipKey},
      manifest_r2_key, home_sha256, wip_sha256, ${(homeBytes ?? 0) + (wipBytes ?? 0)}, base_commit,
      ${savedBranch(snapshot.manifestJson)},
      ${restored ? Number(restored.home) : null}, ${restored ? Number(restored.repository) : null},
      ${now.toISOString()}, ${new Date(now.getTime() + limits.days * DAY_MS).toISOString()}
    FROM session_snapshots
    WHERE id = ${snapshot.id} AND snapshot_generation = ${generation}
      AND project_id = ${owner.projectId} AND user_id = ${owner.userId}
      AND status <> 'expired'
      AND (SELECT COUNT(*) FROM session_snapshot_kept_saves kept
           WHERE kept.chat_session_id = ${owner.chatSessionId}
             AND kept.expires_at > ${now.toISOString()}) < ${limits.perChat}
    ON CONFLICT (chat_session_id, snapshot_generation) DO NOTHING`);

  const save = await findGeneration(db, owner, generation);
  if (save) {
    log.warn('session_kept_save.kept', {
      ...owner,
      saveId: save.id,
      homeRestored: save.homeRestored,
      repositoryRestored: save.repositoryRestored,
      totalBytes: save.totalBytes,
      expiresAt: save.expiresAt,
    });
    return { kind: 'kept', generation, save };
  }
  const kept = await listKeptSaves(db, owner, now);
  if (kept.length < limits.perChat) {
    throw new Error('The save this wake could not restore was not kept: it is no longer current');
  }
  log.warn('session_kept_save.limit_reached', { ...owner, generation, limit: limits.perChat });
  return { kind: 'limit_reached', generation, limit: limits.perChat };
}

/** The saves this owner can still recover in this chat, oldest first. */
export async function listKeptSaves(
  db: Db,
  owner: SaveOwner,
  now = new Date()
): Promise<KeptSave[]> {
  return db
    .select()
    .from(schema.sessionSnapshotKeptSaves)
    .where(and(ownedBy(owner), gt(schema.sessionSnapshotKeptSaves.expiresAt, now.toISOString())))
    .orderBy(
      asc(schema.sessionSnapshotKeptSaves.createdAt),
      asc(schema.sessionSnapshotKeptSaves.id)
    );
}

/**
 * Whether a generation's objects are protected. Ask only after the row that referenced them has
 * been changed, so a save kept at the same moment is always seen. A failed read counts as
 * protected: an object left behind costs storage, a deleted one cannot be brought back.
 */
export async function isSaveKept(
  env: Env,
  chatSessionId: string,
  generation: string | null | undefined
): Promise<boolean> {
  if (!generation) return false;
  try {
    const row = await env.DATABASE.prepare(
      `SELECT 1 AS kept FROM session_snapshot_kept_saves
       WHERE chat_session_id = ? AND snapshot_generation = ?`
    )
      .bind(chatSessionId, generation)
      .first<{ kept: number }>();
    return row !== null;
  } catch (error) {
    log.error('session_kept_save.protection_check_failed', {
      chatSessionId,
      generation,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/** Stop keeping a save, deleting its objects unless they are still the chat's current save. */
async function discardKeptSave(env: Env, save: KeptSave, now = new Date()): Promise<number> {
  const released = await env.DATABASE.prepare(
    `DELETE FROM session_snapshot_kept_saves
     WHERE id = ? AND EXISTS (
       SELECT 1 FROM session_snapshots s
       WHERE s.chat_session_id = session_snapshot_kept_saves.chat_session_id
         AND s.snapshot_generation = session_snapshot_kept_saves.snapshot_generation
         AND s.project_id IS NOT NULL AND s.status <> 'expired' AND s.expires_at > ?)`
  )
    .bind(save.id, now.toISOString())
    .run();
  if ((released.meta.changes ?? 0) > 0) return 0;
  const keys = [save.homeR2Key, save.wipR2Key, save.manifestR2Key].filter(
    (key): key is string => key !== null
  );
  // Objects first: if this fails the row stays, and the next purge tries again.
  await env.R2.delete(keys);
  await env.DATABASE.prepare('DELETE FROM session_snapshot_kept_saves WHERE id = ?')
    .bind(save.id)
    .run();
  return keys.length;
}

/**
 * The chat was closed or its workspace deleted by its owner: its kept saves go with it. Never
 * throws: a save that could not be deleted keeps its row, and `purgeKeptSaves` deletes it when it
 * expires.
 */
export async function deleteKeptSavesForChat(env: Env, owner: SaveOwner): Promise<void> {
  try {
    const saves = await drizzle(env.DATABASE, { schema })
      .select()
      .from(schema.sessionSnapshotKeptSaves)
      .where(ownedBy(owner));
    for (const save of saves) await discardKeptSave(env, save);
  } catch (error) {
    log.warn('session_kept_save.chat_delete_failed', {
      ...owner,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Delete saves that expired, or whose project or user no longer exists. */
export async function purgeKeptSaves(
  env: Env,
  now: Date,
  batchSize: number
): Promise<{ deleted: number; deletedObjects: number; errors: number }> {
  const saves = await drizzle(env.DATABASE, { schema })
    .select()
    .from(schema.sessionSnapshotKeptSaves)
    .where(
      or(
        lt(schema.sessionSnapshotKeptSaves.expiresAt, now.toISOString()),
        isNull(schema.sessionSnapshotKeptSaves.projectId),
        isNull(schema.sessionSnapshotKeptSaves.userId)
      )
    )
    .orderBy(asc(schema.sessionSnapshotKeptSaves.expiresAt))
    .limit(batchSize);
  const stats = { deleted: 0, deletedObjects: 0, errors: 0 };
  for (const save of saves) {
    try {
      stats.deletedObjects += await discardKeptSave(env, save, now);
      stats.deleted++;
    } catch (error) {
      stats.errors++;
      log.warn('session_kept_save.purge_failed', {
        saveId: save.id,
        chatSessionId: save.chatSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return stats;
}
