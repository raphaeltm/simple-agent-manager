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
 * Statements that recompute `users.two_factor_enabled` from the factors that exist and, when that
 * turns it off, drop the recovery codes (they only stand in for a factor). Always run them in the
 * same batch as the write that added or removed a factor, so the flag can never disagree with the
 * factor tables even if the request dies halfway.
 */
function twoFactorFlagStatements(env: Env, userId: string): D1PreparedStatement[] {
  return [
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
    // Sessions still waiting for a second factor would otherwise become fully signed in the
    // moment two-factor turns off, without ever answering the challenge. Sign them out instead.
    env.DATABASE.prepare(
      `DELETE FROM sessions WHERE user_id = ? AND two_factor_verified_at IS NULL
       AND (SELECT two_factor_enabled FROM users WHERE id = ?) = 0`
    ).bind(userId, userId),
  ];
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

/** SQL that holds only if the factor this enrollment added really exists, with its binds. */
export interface FactorProof {
  condition: string;
  binds: unknown[];
}

export function passkeyProof(userId: string, passkeyId: string): FactorProof {
  return {
    condition: 'EXISTS (SELECT 1 FROM user_passkeys WHERE id = ? AND user_id = ?)',
    binds: [passkeyId, userId],
  };
}

/**
 * After a factor is added, in ONE batch (one transaction): run `leading` (the write that adds
 * the factor, when it was not already committed), turn two-factor on, issue recovery codes when
 * the account has no unused ones, and mark this session verified with the factor it just proved.
 * Recovery codes and the session mark are conditional on `proof`, so a lost race on `leading`
 * neither issues codes nor verifies the session. Two concurrent enrollments cannot both issue
 * codes (the second sees the first's).
 */
export async function completeFactorEnrollment(
  env: Env,
  input: {
    userId: string;
    sessionId: string;
    method: SecondFactorMethod;
    proof: FactorProof;
    leading?: D1PreparedStatement[];
  },
  nowMs = Date.now()
): Promise<{ added: boolean; recoveryCodes: string[] | null }> {
  const codes = generateRecoveryCodes();
  const hashes = await Promise.all(codes.map((code) => hashRecoveryCode(env, code)));
  const rows = hashes.map(() => '(?, ?, ?, ?)').join(', ');
  const values = hashes.flatMap((hash) => [ulid(), input.userId, hash, nowMs]);
  const leading = input.leading ?? [];
  const flag = twoFactorFlagStatements(env, input.userId);
  const results = await env.DATABASE.batch([
    ...leading,
    ...flag,
    env.DATABASE.prepare(
      `INSERT INTO user_recovery_codes (id, user_id, code_hash, created_at)
       SELECT column1, column2, column3, column4 FROM (VALUES ${rows})
       WHERE ${input.proof.condition}
         AND NOT EXISTS (SELECT 1 FROM user_recovery_codes WHERE user_id = ? AND used_at IS NULL)`
    ).bind(...values, ...input.proof.binds, input.userId),
    env.DATABASE.prepare(
      `UPDATE sessions SET two_factor_verified_at = ?, two_factor_method = ?
       WHERE id = ? AND user_id = ? AND ${input.proof.condition}`
    ).bind(nowMs, input.method, input.sessionId, input.userId, ...input.proof.binds),
  ]);
  const codesResult = results[leading.length + flag.length];
  const markResult = results[leading.length + flag.length + 1];
  const added = leading.every((_, i) => results[i]?.meta.changes === 1);
  if (added && markResult?.meta.changes !== 1) {
    log.error('two_factor.session_mark_failed', {
      sessionId: input.sessionId,
      userId: input.userId,
      method: input.method,
      action: 'enrollment_session_unmarked',
    });
  }
  return { added, recoveryCodes: (codesResult?.meta.changes ?? 0) > 0 ? codes : null };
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
  createdAt: number;
  confirmedAt: number | null;
  lastUsedStep: number | null;
}

async function readTotpRow(env: Env, userId: string): Promise<TotpRow | null> {
  const row = await env.DATABASE.prepare(
    `SELECT secret_ciphertext, secret_iv, confirmed_at, last_used_step, created_at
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
    createdAt: num(row.created_at) ?? 0,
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

/** How long a started authenticator setup can be confirmed: one sitting, not a standing offer. */
export const TOTP_SETUP_TTL_MS = 10 * 60 * 1000;

/**
 * Finish setup: the code must match the unconfirmed secret, started within `TOTP_SETUP_TTL_MS`.
 * The confirmation, the flag, recovery codes and the session mark are one transaction.
 * Returns null when the code does not match.
 */
export async function confirmTotpSetup(
  env: Env,
  input: { userId: string; sessionId: string; code: string },
  nowMs = Date.now()
): Promise<{ recoveryCodes: string[] | null } | null> {
  const row = await readTotpRow(env, input.userId);
  if (!row || row.confirmedAt !== null || nowMs - row.createdAt > TOTP_SETUP_TTL_MS) {
    throw errors.badRequest('Authenticator setup expired. Start again.');
  }
  const secret = await decryptTotpSecret(env, row, input.userId);
  if (!secret) throw errors.badRequest('Authenticator setup expired. Start again.');
  const step = await matchTotpStep(secret, input.code, nowMs);
  if (step === null) return null;
  const result = await completeFactorEnrollment(
    env,
    {
      userId: input.userId,
      sessionId: input.sessionId,
      method: 'totp',
      proof: {
        condition:
          'EXISTS (SELECT 1 FROM user_totp_factors WHERE user_id = ? AND confirmed_at = ?)',
        binds: [input.userId, nowMs],
      },
      leading: [
        env.DATABASE.prepare(
          `UPDATE user_totp_factors SET confirmed_at = ?, last_used_step = ?
           WHERE user_id = ? AND confirmed_at IS NULL AND secret_ciphertext = ?`
        ).bind(nowMs, step, input.userId, row.secretCiphertext),
      ],
    },
    nowMs
  );
  if (!result.added) throw errors.badRequest('Authenticator setup expired. Start again.');
  return { recoveryCodes: result.recoveryCodes };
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

/** Remove the authenticator app; the flag and recovery codes follow in the same transaction. */
export async function removeTotp(env: Env, userId: string): Promise<void> {
  await env.DATABASE.batch([
    env.DATABASE.prepare('DELETE FROM user_totp_factors WHERE user_id = ?').bind(userId),
    ...twoFactorFlagStatements(env, userId),
  ]);
}

/** Remove one of this user's passkeys (404 for any other id), atomically with the flag. */
export async function removePasskey(env: Env, userId: string, passkeyId: string): Promise<void> {
  const [deleted] = await env.DATABASE.batch([
    env.DATABASE.prepare('DELETE FROM user_passkeys WHERE id = ? AND user_id = ?').bind(
      passkeyId,
      userId
    ),
    ...twoFactorFlagStatements(env, userId),
  ]);
  if (deleted?.meta.changes !== 1) throw errors.notFound('Passkey');
}

/** Superadmin recovery for a locked-out user: remove every factor and turn two-factor off. */
export async function resetTwoFactor(env: Env, userId: string): Promise<void> {
  await env.DATABASE.batch([
    env.DATABASE.prepare('DELETE FROM user_totp_factors WHERE user_id = ?').bind(userId),
    env.DATABASE.prepare('DELETE FROM user_passkeys WHERE user_id = ?').bind(userId),
    env.DATABASE.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').bind(userId),
    env.DATABASE.prepare('DELETE FROM user_two_factor_attempts WHERE user_id = ?').bind(userId),
    env.DATABASE.prepare('UPDATE users SET two_factor_enabled = 0 WHERE id = ?').bind(userId),
    // Every session of the account signs out: a session waiting for the factor just removed must
    // not become fully signed in, and the person being helped signs in fresh anyway.
    env.DATABASE.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
  ]);
}
