/**
 * Two-factor state carried by every BetterAuth session (migration 0273).
 *
 * - `users.two_factor_enabled` (BetterAuth user field `twoFactorEnabled`): the account has at least
 *   one confirmed second factor.
 * - `sessions.two_factor_verified_at` / `two_factor_method`: when, and with what, this session
 *   proved a second factor.
 *
 * Both come back with the session BetterAuth already reads on every request, so every check here is
 * pure: enforcing the gate costs no I/O. Every reader of a BetterAuth session that grants access
 * must call `assertSecondFactorSatisfied` (or treat a pending session as signed out).
 */
import { AppError } from '../../middleware/error';

/** Field names, as configured in `user.additionalFields` / `session.additionalFields` (auth.ts). */
export const TWO_FACTOR_ENABLED_FIELD = 'twoFactorEnabled';
export const TWO_FACTOR_VERIFIED_AT_FIELD = 'twoFactorVerifiedAt';
export const TWO_FACTOR_METHOD_FIELD = 'twoFactorMethod';

/** A factor the user proved in this session. */
export type SecondFactorMethod = 'totp' | 'passkey' | 'recovery_code';
/**
 * `credential`: a session SAM created from a credential minted under a verified session
 * (token-login, CLI device flow, operator-configured agent sign-in). It passes the sign-in gate but
 * never counts as a recent second factor.
 */
export type SessionSecondFactorMethod = SecondFactorMethod | 'credential';

export const SECOND_FACTOR_REQUIRED = 'SECOND_FACTOR_REQUIRED';
export const SECOND_FACTOR_STEP_UP_REQUIRED = 'SECOND_FACTOR_STEP_UP_REQUIRED';
/** The action needs a second factor, and this account has none. */
export const SECOND_FACTOR_SETUP_REQUIRED = 'SECOND_FACTOR_SETUP_REQUIRED';
/** The action needs a second factor that has not changed for a while. */
export const SECOND_FACTOR_TOO_NEW = 'SECOND_FACTOR_TOO_NEW';

/** Session fields for a session SAM creates from an already-verified credential. */
export function credentialSessionFields(now = new Date()): Record<string, unknown> {
  return {
    [TWO_FACTOR_VERIFIED_AT_FIELD]: now,
    [TWO_FACTOR_METHOD_FIELD]: 'credential' satisfies SessionSecondFactorMethod,
  };
}

function field(record: unknown, name: string): unknown {
  return record && typeof record === 'object'
    ? (record as Record<string, unknown>)[name]
    : undefined;
}

function toEpochMs(value: unknown): number | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function userHasTwoFactor(user: unknown): boolean {
  const value = field(user, TWO_FACTOR_ENABLED_FIELD);
  // D1 returns 0/1 when a row is read raw; BetterAuth's adapter returns a boolean.
  return value === true || value === 1;
}

export interface SessionSecondFactor {
  verifiedAtMs: number | null;
  method: SessionSecondFactorMethod | null;
}

const METHODS: ReadonlySet<string> = new Set(['totp', 'passkey', 'recovery_code', 'credential']);

export function sessionSecondFactor(session: unknown): SessionSecondFactor {
  const method = field(session, TWO_FACTOR_METHOD_FIELD);
  return {
    verifiedAtMs: toEpochMs(field(session, TWO_FACTOR_VERIFIED_AT_FIELD)),
    method:
      typeof method === 'string' && METHODS.has(method)
        ? (method as SessionSecondFactorMethod)
        : null,
  };
}

/** The user has a second factor and this session has not proved it yet. */
export function isSecondFactorPending(user: unknown, session: unknown): boolean {
  if (!userHasTwoFactor(user)) return false;
  const proof = sessionSecondFactor(session);
  return proof.verifiedAtMs === null || proof.method === null;
}

export function secondFactorRequiredError(): AppError {
  return new AppError(403, SECOND_FACTOR_REQUIRED, 'Verify your second factor to continue');
}

/** Refuse a session that is still waiting for its second factor. Pure; no I/O. */
export function assertSecondFactorSatisfied(user: unknown, session: unknown): void {
  if (isSecondFactorPending(user, session)) throw secondFactorRequiredError();
}

/**
 * Whether the session proved a real second factor (not a delegated credential) within `maxAgeMs`.
 * A user without two-factor passes: step-up protects accounts that have a factor to prove.
 */
export function hasRecentSecondFactor(
  twoFactorEnabled: boolean,
  proof: SessionSecondFactor,
  maxAgeMs: number,
  nowMs = Date.now()
): boolean {
  if (!twoFactorEnabled) return true;
  if (proof.verifiedAtMs === null || proof.method === null || proof.method === 'credential') {
    return false;
  }
  // A proof stamped in the future (clock skew beyond a minute, or a bad row) is not trusted.
  return proof.verifiedAtMs <= nowMs + 60_000 && nowMs - proof.verifiedAtMs <= maxAgeMs;
}
