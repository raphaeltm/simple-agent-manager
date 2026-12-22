/**
 * Second-factor guessing budget per user, across all of that user's sessions
 * (`user_two_factor_attempts`). A pending session belongs to someone who already holds the first
 * factor and can sign in again for a fresh session, so the budget must be per account, not per
 * session.
 *
 * An attempt is reserved BEFORE the code is checked, in one atomic upsert, so parallel requests
 * cannot each pass a "not locked" read and then all guess (check-then-act). A success releases the
 * reservation by clearing the row; a failure simply keeps it.
 */
import type { Env } from '../../env';
import { AppError } from '../../middleware/error';
import { resolveAdminSettingDetailsMany } from '../admin-settings';
import {
  DEFAULT_TWO_FACTOR_LOCKOUT_SECONDS,
  DEFAULT_TWO_FACTOR_MAX_FAILED_ATTEMPTS,
} from '../admin-settings-two-factor-definitions';

export const SECOND_FACTOR_LOCKED = 'SECOND_FACTOR_LOCKED';

export interface TwoFactorAttemptLimits {
  maxFailedAttempts: number;
  lockoutMs: number;
}

function positiveInteger(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Fails safe: an unreadable setting falls back to the code default, never to "no limit". */
export async function resolveAttemptLimits(env: Env): Promise<TwoFactorAttemptLimits> {
  const [max, lockout] = await resolveAdminSettingDetailsMany(env, [
    'security.twoFactorMaxFailedAttempts',
    'security.twoFactorLockoutSeconds',
  ]);
  return {
    maxFailedAttempts: positiveInteger(max?.value, DEFAULT_TWO_FACTOR_MAX_FAILED_ATTEMPTS),
    lockoutMs: positiveInteger(lockout?.value, DEFAULT_TWO_FACTOR_LOCKOUT_SECONDS) * 1000,
  };
}

function lockedError(lockedUntilMs: number, nowMs: number): AppError {
  const minutes = Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 60_000));
  return new AppError(
    429,
    SECOND_FACTOR_LOCKED,
    `Too many wrong codes. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`
  );
}

/**
 * Spend one attempt, or refuse with 429 SECOND_FACTOR_LOCKED while the account is locked.
 * The attempt that reaches the limit is still allowed; it starts the lock for the next ones.
 * Once a lock has expired, the count starts again at 1.
 */
export async function reserveAttempt(
  env: Env,
  userId: string,
  limits: TwoFactorAttemptLimits,
  nowMs = Date.now()
): Promise<void> {
  const lockUntil = nowMs + limits.lockoutMs;
  const max = limits.maxFailedAttempts;
  // Every SET expression reads the row as it was before this statement. "fresh" means the
  // previous lock has expired, so this attempt opens a new window.
  const fresh = 'locked_until IS NOT NULL AND locked_until <= excluded.updated_at';
  const reserved = await env.DATABASE.prepare(
    `INSERT INTO user_two_factor_attempts (user_id, failed_count, locked_until, updated_at)
     VALUES (?, 1, CASE WHEN 1 >= ? THEN ? ELSE NULL END, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       failed_count = CASE WHEN ${fresh} THEN 1 ELSE failed_count + 1 END,
       locked_until = CASE WHEN (CASE WHEN ${fresh} THEN 1 ELSE failed_count + 1 END) >= ?
                      THEN ? ELSE NULL END,
       updated_at = excluded.updated_at
     WHERE locked_until IS NULL OR locked_until <= excluded.updated_at
     RETURNING failed_count`
  )
    .bind(userId, max, lockUntil, nowMs, max, lockUntil)
    .first<{ failed_count: number }>();
  if (reserved) return;
  const row = await env.DATABASE.prepare(
    'SELECT locked_until FROM user_two_factor_attempts WHERE user_id = ?'
  )
    .bind(userId)
    .first<{ locked_until: number | null }>();
  throw lockedError(typeof row?.locked_until === 'number' ? row.locked_until : lockUntil, nowMs);
}

/** A verified factor clears the budget. */
export async function clearFailedAttempts(env: Env, userId: string): Promise<void> {
  await env.DATABASE.prepare('DELETE FROM user_two_factor_attempts WHERE user_id = ?')
    .bind(userId)
    .run();
}
