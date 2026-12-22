/**
 * Authenticator-app (TOTP, RFC 6238) codes: 6 digits, 30-second steps, one step of clock drift
 * either way. HOTP math and the otpauth URI come from `@better-auth/utils/otp`, which BetterAuth's
 * own two-factor plugin uses. SAM adds the matched time step, so a code cannot be replayed
 * (`user_totp_factors.last_used_step`, compare-and-set in `factors.ts`).
 */
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
/** Steps of clock drift accepted either side of now. */
export const TOTP_DRIFT_STEPS = 1;
/** 160-bit secret, the RFC 4226 recommendation and what authenticator apps expect. */
const TOTP_SECRET_BYTES = 20;

/** A new secret, base32 without padding (the form authenticator apps accept when typed). */
export function generateTotpSecret(): string {
  return base32.encode(crypto.getRandomValues(new Uint8Array(TOTP_SECRET_BYTES)), {
    padding: false,
  });
}

function otpFor(secretBase32: string) {
  return createOTP(base32.decode(secretBase32), {
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD_SECONDS,
  });
}

/** otpauth:// URI for the QR code. `issuer` names the installation; `account` the user. */
export function totpUri(secretBase32: string, issuer: string, account: string): string {
  return otpFor(secretBase32).url(issuer, account);
}

export function currentTotpStep(nowMs = Date.now()): number {
  return Math.floor(nowMs / (TOTP_PERIOD_SECONDS * 1000));
}

/** Compare without an early exit, so timing does not reveal how many leading digits matched. */
export function constantTimeEqual(a: string, b: string): boolean {
  let difference = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) {
    difference |= (a.charCodeAt(i) || 0) ^ b.charCodeAt(i);
  }
  return difference === 0;
}

/** Digits only: authenticator apps show "123 456" and people paste it that way. */
export function normalizeTotpCode(code: string): string {
  return code.replace(/[\s-]/g, '');
}

/**
 * The time step `code` belongs to, or null when it matches no step inside the drift window.
 * Every candidate step is computed, so timing does not reveal which one matched.
 */
export async function matchTotpStep(
  secretBase32: string,
  code: string,
  nowMs = Date.now()
): Promise<number | null> {
  const candidate = normalizeTotpCode(code);
  if (!/^\d+$/.test(candidate) || candidate.length !== TOTP_DIGITS) return null;
  const otp = otpFor(secretBase32);
  const now = currentTotpStep(nowMs);
  let matched: number | null = null;
  for (let offset = -TOTP_DRIFT_STEPS; offset <= TOTP_DRIFT_STEPS; offset++) {
    const step = now + offset;
    if (constantTimeEqual(candidate, await otp.hotp(step)) && matched === null) matched = step;
  }
  return matched;
}
