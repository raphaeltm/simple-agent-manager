/**
 * Failed second-factor attempts per user, across all of that user's sessions
 * (`user_two_factor_attempts`). A pending session belongs to someone who already holds the first
 * factor and can sign in again for a fresh session, so the budget must be per account, not per
 * session. Every write is one atomic statement; a success clears the row.
 */
import type { Env } from '../../env';
import { AppError } from '../../middleware/error';
import { resolveAdminSettingDetailsMany } from '../admin-settings';

export const SECOND_FACTOR_LOCKED = 'SECOND_FACTOR_LOCKED';

export interface TwoFactorAttemptLimits {
  maxFailedAttempts: number;
  lockoutMs: number;
}

export async function resolveAttemptLimits(env: Env): Promise<TwoFactorAttemptLimits> {
  const [max, lockout] = await resolveAdminSettingDetailsMany(env, [
    'security.twoFactorMaxFailedAttempts',
    'security.twoFactorLockoutSeconds',
  ]);
  return {
    maxFailedAttempts: Number(max?.value),
    lockoutMs: Number(lockout?.value) * 1000,
  };
}

function lockedError(lockedUntilMs: number): AppError {
  const seconds = Math.max(1, Math.ceil((lockedUntilMs - Date.now()) / 1000));
  return new AppError(
    429,
    SECOND_FACTOR_LOCKED,
    `Too many wrong codes. Try again in ${Math.ceil(seconds / 60)} minute(s).`
  );
}

/** Refuse while the account is locked out. */
export async function assertNotLockedOut(env: Env, userId: string, nowMs = Date.now()) {
  const row = await env.DATABASE.prepare(
    'SELECT locked_until FROM user_two_factor_attempts WHERE user_id = ?'
  )
    .bind(userId)
    .first<{ locked_until: number | null }>();
  const lockedUntil = typeof row?.locked_until === 'number' ? row.locked_until : null;
  if (lockedUntil !== null && lockedUntil > nowMs) throw lockedError(lockedUntil);
}

/**
 * Count one failure. The statement that reaches the limit also sets the lock and restarts the
 * count, so the next window starts fresh once the lock expires.
 */
export async function recordFailedAttempt(
  env: Env,
  userId: string,
  limits: TwoFactorAttemptLimits,
  nowMs = Date.now()
): Promise<void> {
  await env.DATABASE.prepare(
    `INSERT INTO user_two_factor_attempts (user_id, failed_count, locked_until, updated_at)
     VALUES (?, 1, CASE WHEN 1 >= ? THEN ? ELSE NULL END, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       locked_until = CASE WHEN failed_count + 1 >= ? THEN ? ELSE locked_until END,
       failed_count = CASE WHEN failed_count + 1 >= ? THEN 0 ELSE failed_count + 1 END,
       updated_at = excluded.updated_at`
  )
    .bind(
      userId,
      limits.maxFailedAttempts,
      nowMs + limits.lockoutMs,
      nowMs,
      limits.maxFailedAttempts,
      nowMs + limits.lockoutMs,
      limits.maxFailedAttempts
    )
    .run();
}

export async function clearFailedAttempts(env: Env, userId: string): Promise<void> {
  await env.DATABASE.prepare('DELETE FROM user_two_factor_attempts WHERE user_id = ?')
    .bind(userId)
    .run();
}
