import { base32 } from '@better-auth/utils/base32';
import { describe, expect, it } from 'vitest';

import {
  generateRecoveryCodes,
  normalizeRecoveryCode,
} from '../../../src/services/two-factor/recovery-codes';
import {
  hasRecentSecondFactor,
  isSecondFactorPending,
  sessionSecondFactor,
} from '../../../src/services/two-factor/session-state';
import { matchTotpStep } from '../../../src/services/two-factor/totp';

const NOW = Date.UTC(2026, 11, 18, 12);
const TEN_MINUTES = 10 * 60_000;

describe('isSecondFactorPending', () => {
  it('is false for a user without two-factor, whatever the session says', () => {
    expect(isSecondFactorPending({ twoFactorEnabled: false }, {})).toBe(false);
    expect(isSecondFactorPending({}, {})).toBe(false);
  });

  it('is true for a two-factor user whose session has no proof', () => {
    expect(isSecondFactorPending({ twoFactorEnabled: true }, {})).toBe(true);
    // D1 rows read raw carry 1, not true.
    expect(isSecondFactorPending({ twoFactorEnabled: 1 }, { twoFactorVerifiedAt: null })).toBe(
      true
    );
  });

  it('is true when the method is missing or unknown, even with a timestamp', () => {
    expect(
      isSecondFactorPending({ twoFactorEnabled: true }, { twoFactorVerifiedAt: new Date(NOW) })
    ).toBe(true);
    expect(
      isSecondFactorPending(
        { twoFactorEnabled: true },
        { twoFactorVerifiedAt: new Date(NOW), twoFactorMethod: 'sms' }
      )
    ).toBe(true);
  });

  it('is false once the session proved a factor or came from a credential', () => {
    for (const method of ['totp', 'passkey', 'recovery_code', 'credential']) {
      expect(
        isSecondFactorPending(
          { twoFactorEnabled: true },
          { twoFactorVerifiedAt: new Date(NOW), twoFactorMethod: method }
        )
      ).toBe(false);
    }
  });
});

describe('hasRecentSecondFactor (step-up)', () => {
  const proof = (method: string, at: number) =>
    sessionSecondFactor({ twoFactorVerifiedAt: new Date(at), twoFactorMethod: method });

  it('passes a user without two-factor', () => {
    expect(hasRecentSecondFactor(false, sessionSecondFactor({}), TEN_MINUTES, NOW)).toBe(true);
  });

  it('passes a factor proved inside the window and refuses one outside it', () => {
    expect(hasRecentSecondFactor(true, proof('totp', NOW - TEN_MINUTES), TEN_MINUTES, NOW)).toBe(
      true
    );
    expect(
      hasRecentSecondFactor(true, proof('passkey', NOW - TEN_MINUTES - 1), TEN_MINUTES, NOW)
    ).toBe(false);
  });

  it('never accepts a credential session, however fresh', () => {
    expect(hasRecentSecondFactor(true, proof('credential', NOW), TEN_MINUTES, NOW)).toBe(false);
  });

  it('refuses a proof stamped in the future', () => {
    expect(hasRecentSecondFactor(true, proof('totp', NOW + 120_000), TEN_MINUTES, NOW)).toBe(false);
  });
});

describe('matchTotpStep', () => {
  // RFC 6238 appendix B, SHA-1 key; the 8-digit vector 94287082 at T=59s is 287082 in 6 digits.
  const secret = base32.encode(new TextEncoder().encode('12345678901234567890'), {
    padding: false,
  });

  it('matches the RFC 6238 vector and returns its time step', async () => {
    expect(await matchTotpStep(secret, '287082', 59_000)).toBe(1);
    expect(await matchTotpStep(secret, '287 082', 59_000)).toBe(1);
  });

  it('accepts one step of drift and no more', async () => {
    expect(await matchTotpStep(secret, '287082', 59_000 + 30_000)).toBe(1);
    expect(await matchTotpStep(secret, '287082', 59_000 + 60_000)).toBeNull();
  });

  it('refuses malformed codes', async () => {
    expect(await matchTotpStep(secret, '28708', 59_000)).toBeNull();
    expect(await matchTotpStep(secret, 'abcdef', 59_000)).toBeNull();
  });
});

describe('recovery codes', () => {
  it('issues ten distinct codes in the documented format', () => {
    const codes = generateRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
  });

  it('normalizes case, spaces and dashes', () => {
    expect(normalizeRecoveryCode(' ABCDE fghjk ')).toBe('abcdefghjk');
    expect(normalizeRecoveryCode('abcde-fghjk')).toBe('abcdefghjk');
  });
});
