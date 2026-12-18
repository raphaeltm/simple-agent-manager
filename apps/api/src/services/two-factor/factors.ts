/**
 * Second-factor storage (migration 0273): authenticator apps, recovery codes, the per-user
 * `two_factor_enabled` flag and the per-session proof. Every write is scoped by `user_id`, and
 * every compare-and-set re-states the state it expects.
 */
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { getCredentialEncryptionKey } from '../../lib/secrets';
import { ulid } from '../../lib/ulid';
import { errors } from '../../middleware/error';
import { decrypt, encrypt } from '../encryption';
import { twoFactorIssuer } from './config';
import { generateRecoveryCodes, hashRecoveryCode } from './recovery-codes';
import type { SecondFactorMethod } from './session-state';
import { generateTotpSecret, matchTotpStep, totpUri } from './totp';

export interface PasskeySummary {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  backedUp: boolean;
}

export interface TwoFactorStatus {
  enabled: boolean;
  totp: { enabled: boolean };
  passkeys: PasskeySummary[];
  recoveryCodesRemaining: number;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export async function getTwoFactorStatus(env: Env, userId: string): Promise<TwoFactorStatus> {
  const [user, totp, passkeys, codes] = await env.DATABASE.batch([
    env.DATABASE.prepare('SELECT two_factor_enabled FROM users WHERE id = ?').bind(userId),
    env.DATABASE.prepare(
      'SELECT 1 AS confirmed FROM user_totp_factors WHERE user_id = ? AND confirmed_at IS NOT NULL'
    ).bind(userId),
    env.DATABASE.prepare(
      `SELECT id, name, created_at, last_used_at, backed_up FROM user_passkeys
       WHERE user_id = ? ORDER BY created_at, id`
    ).bind(userId),
    env.DATABASE.prepare(
      'SELECT COUNT(*) AS remaining FROM user_recovery_codes WHERE user_id = ? AND used_at IS NULL'
    ).bind(userId),
  ]);
  const passkeyRows: PasskeySummary[] = [];
  for (const raw of passkeys?.results ?? []) {
    const row = raw as Record<string, unknown>;
    const createdAt = num(row.created_at);
    if (typeof row.id !== 'string' || typeof row.name !== 'string' || createdAt === null) {
      log.warn('two_factor.passkey_row_skipped', { userId, rowId: String(row.id) });
      continue;
    }
    passkeyRows.push({
      id: row.id,
      name: row.name,
      createdAt,
      lastUsedAt: num(row.last_used_at),
      backedUp: row.backed_up === 1 || row.backed_up === true,
    });
  }
  const enabled = (user?.results?.[0] as { two_factor_enabled?: unknown } | undefined)
    ?.two_factor_enabled;
  return {
    enabled: enabled === 1 || enabled === true,
    totp: { enabled: (totp?.results?.length ?? 0) > 0 },
    passkeys: passkeyRows,
    recoveryCodesRemaining:
      num((codes?.results?.[0] as { remaining?: unknown } | undefined)?.remaining) ?? 0,
  };
}

/**
 * Recompute `users.two_factor_enabled` from the factors that exist, in one statement, so the flag
 * can never disagree with the factor tables. Turning two-factor off also drops recovery codes:
 * they only exist to stand in for a factor.
 */
export async function refreshTwoFactorEnabled(env: Env, userId: string): Promise<boolean> {
  const [, , state] = await env.DATABASE.batch([
    env.DATABASE.prepare(
      `UPDATE users SET two_factor_enabled = (
         EXISTS (SELECT 1 FROM user_totp_factors WHERE user_id = ? AND confirmed_at IS NOT NULL)
         OR EXISTS (SELECT 1 FROM user_passkeys WHERE user_id = ?)
       ) WHERE id = ?`
    ).bind(userId, userId, userId),
    env.DATABASE.prepare(
      `DELETE FROM user_recovery_codes WHERE user_id = ?
       AND (SELECT two_factor_enabled FROM users WHERE id = ?) = 0`
    ).bind(userId, userId),
    env.DATABASE.prepare('SELECT two_factor_enabled FROM users WHERE id = ?').bind(userId),
  ]);
  const value = (state?.results?.[0] as { two_factor_enabled?: unknown } | undefined)
    ?.two_factor_enabled;
  return value === 1 || value === true;
}

/** Replace every recovery code with a fresh set; returns the plaintext codes, shown once. */
export async function issueRecoveryCodes(env: Env, userId: string): Promise<string[]> {
  const codes = generateRecoveryCodes();
  const now = Date.now();
  const hashes = await Promise.all(codes.map((code) => hashRecoveryCode(env, code)));
  await env.DATABASE.batch([
    env.DATABASE.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').bind(userId),
    ...hashes.map((hash) =>
      env.DATABASE.prepare(
        'INSERT INTO user_recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)'
      ).bind(ulid(), userId, hash, now)
    ),
  ]);
  return codes;
}

/** Spend one recovery code. One guarded UPDATE: two sessions cannot both spend the same code. */
export async function consumeRecoveryCode(
  env: Env,
  userId: string,
  code: string
): Promise<boolean> {
  const hash = await hashRecoveryCode(env, code);
  const result = await env.DATABASE.prepare(
    `UPDATE user_recovery_codes SET used_at = ?
     WHERE user_id = ? AND code_hash = ? AND used_at IS NULL`
  )
    .bind(Date.now(), userId, hash)
    .run();
  return result.meta.changes === 1;
}

/**
 * After a factor is added: turn two-factor on and, when the account has no unused recovery
 * codes yet, issue them. Returns the new codes (shown once) or null when codes already existed.
 */
export async function afterFactorAdded(env: Env, userId: string): Promise<string[] | null> {
  await refreshTwoFactorEnabled(env, userId);
  const row = await env.DATABASE.prepare(
    'SELECT COUNT(*) AS remaining FROM user_recovery_codes WHERE user_id = ? AND used_at IS NULL'
  )
    .bind(userId)
    .first<{ remaining: number }>();
  if ((row?.remaining ?? 0) > 0) return null;
  return issueRecoveryCodes(env, userId);
}

/**
 * Record that this session proved a second factor. Scoped by both session id and user id, so a
 * session id from another account cannot be marked.
 */
export async function markSessionSecondFactorVerified(
  env: Env,
  input: { sessionId: string; userId: string; method: SecondFactorMethod },
  nowMs = Date.now()
): Promise<void> {
  const result = await env.DATABASE.prepare(
    `UPDATE sessions SET two_factor_verified_at = ?, two_factor_method = ?
     WHERE id = ? AND user_id = ?`
  )
    .bind(nowMs, input.method, input.sessionId, input.userId)
    .run();
  if (result.meta.changes !== 1) {
    log.error('two_factor.session_mark_failed', {
      sessionId: input.sessionId,
      userId: input.userId,
      method: input.method,
      action: 'rejected',
    });
    throw errors.unauthorized('Session not found');
  }
}

// --- Authenticator app (TOTP) ------------------------------------------------------------------

interface TotpRow {
  secretCiphertext: string;
  secretIv: string;
  confirmedAt: number | null;
  lastUsedStep: number | null;
}

async function readTotpRow(env: Env, userId: string): Promise<TotpRow | null> {
  const row = await env.DATABASE.prepare(
    `SELECT secret_ciphertext, secret_iv, confirmed_at, last_used_step
     FROM user_totp_factors WHERE user_id = ?`
  )
    .bind(userId)
    .first<Record<string, unknown>>();
  if (!row) return null;
  if (typeof row.secret_ciphertext !== 'string' || typeof row.secret_iv !== 'string') {
    log.error('two_factor.totp_row_malformed', { userId });
    return null;
  }
  return {
    secretCiphertext: row.secret_ciphertext,
    secretIv: row.secret_iv,
    confirmedAt: num(row.confirmed_at),
    lastUsedStep: num(row.last_used_step),
  };
}

async function decryptTotpSecret(env: Env, row: TotpRow, userId: string): Promise<string | null> {
  try {
    return await decrypt(row.secretCiphertext, row.secretIv, getCredentialEncryptionKey(env));
  } catch (err) {
    log.error('two_factor.totp_secret_undecryptable', {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Begin authenticator-app setup: store a new, unconfirmed secret (replacing an earlier unfinished
 * setup) and return what the app needs. A confirmed authenticator must be removed first.
 */
export async function startTotpSetup(
  env: Env,
  user: { id: string; email: string }
): Promise<{ secret: string; uri: string }> {
  const secret = generateTotpSecret();
  const sealed = await encrypt(secret, getCredentialEncryptionKey(env));
  const result = await env.DATABASE.prepare(
    `INSERT INTO user_totp_factors (user_id, secret_ciphertext, secret_iv, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       secret_ciphertext = excluded.secret_ciphertext, secret_iv = excluded.secret_iv,
       created_at = excluded.created_at, last_used_step = NULL
     WHERE user_totp_factors.confirmed_at IS NULL`
  )
    .bind(user.id, sealed.ciphertext, sealed.iv, Date.now())
    .run();
  if (result.meta.changes !== 1) {
    throw errors.conflict('An authenticator app is already set up. Remove it first.');
  }
  return { secret, uri: totpUri(secret, twoFactorIssuer(env), user.email) };
}

/** Finish setup: the code must match the unconfirmed secret. */
export async function confirmTotpSetup(env: Env, userId: string, code: string): Promise<boolean> {
  const row = await readTotpRow(env, userId);
  if (!row || row.confirmedAt !== null) {
    throw errors.badRequest('Start authenticator setup first');
  }
  const secret = await decryptTotpSecret(env, row, userId);
  if (!secret) throw errors.badRequest('Start authenticator setup again');
  const step = await matchTotpStep(secret, code);
  if (step === null) return false;
  const result = await env.DATABASE.prepare(
    `UPDATE user_totp_factors SET confirmed_at = ?, last_used_step = ?
     WHERE user_id = ? AND confirmed_at IS NULL AND secret_ciphertext = ?`
  )
    .bind(Date.now(), step, userId, row.secretCiphertext)
    .run();
  return result.meta.changes === 1;
}

/**
 * Check a code against the confirmed authenticator. The accepted step is written with a
 * compare-and-set, so the same code (or an earlier one) cannot be used twice.
 */
export async function verifyTotpCode(env: Env, userId: string, code: string): Promise<boolean> {
  const row = await readTotpRow(env, userId);
  if (!row || row.confirmedAt === null) return false;
  const secret = await decryptTotpSecret(env, row, userId);
  if (!secret) return false;
  const step = await matchTotpStep(secret, code);
  if (step === null) return false;
  const result = await env.DATABASE.prepare(
    `UPDATE user_totp_factors SET last_used_step = ?
     WHERE user_id = ? AND confirmed_at IS NOT NULL
       AND (last_used_step IS NULL OR last_used_step < ?)`
  )
    .bind(step, userId, step)
    .run();
  return result.meta.changes === 1;
}

export async function removeTotp(env: Env, userId: string): Promise<void> {
  await env.DATABASE.prepare('DELETE FROM user_totp_factors WHERE user_id = ?').bind(userId).run();
  await refreshTwoFactorEnabled(env, userId);
}

/** Superadmin recovery for a locked-out user: remove every factor and turn two-factor off. */
export async function resetTwoFactor(env: Env, userId: string): Promise<void> {
  await env.DATABASE.batch([
    env.DATABASE.prepare('DELETE FROM user_totp_factors WHERE user_id = ?').bind(userId),
    env.DATABASE.prepare('DELETE FROM user_passkeys WHERE user_id = ?').bind(userId),
    env.DATABASE.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').bind(userId),
    env.DATABASE.prepare('DELETE FROM user_two_factor_attempts WHERE user_id = ?').bind(userId),
    env.DATABASE.prepare('UPDATE users SET two_factor_enabled = 0 WHERE id = ?').bind(userId),
  ]);
}
