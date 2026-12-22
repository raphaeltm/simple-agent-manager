/**
 * Second-factor verification: `/api/two-factor/challenge` and `/api/two-factor/verify/*`.
 *
 * The only routes a session still waiting for its second factor may call
 * (`requireAuth({ allowPendingSecondFactor: true })`). The same routes serve step-up: a verified
 * session that proves a factor again refreshes `two_factor_verified_at`.
 *
 * Guessing is bounded per account across sessions (`attempts.ts`: an attempt is reserved in one
 * atomic upsert before the code is checked)
 * and per IP (KV rate limit, supplementary).
 */
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';
import { type Context, Hono } from 'hono';
import * as v from 'valibot';

import type { Env } from '../env';
import { requireTrustedWriteOrigin } from '../lib/browser-write-origin';
import { log } from '../lib/logger';
import { getAuth, requireAuth } from '../middleware/auth';
import { AppError, errors } from '../middleware/error';
import { rateLimit } from '../middleware/rate-limit';
import { jsonValidator } from '../schemas/_validator';
import {
  clearFailedAttempts,
  reserveAttempt,
  resolveAttemptLimits,
} from '../services/two-factor/attempts';
import {
  getTwoFactorStatus,
  markSessionSecondFactorVerified,
  redeemRecoveryCode,
  verifyTotpCode,
} from '../services/two-factor/factors';
import {
  passkeyAuthenticationOptions,
  verifyPasskeyAssertion,
} from '../services/two-factor/passkeys';
import type { SecondFactorMethod } from '../services/two-factor/session-state';

/** Verification requests per IP per hour; the per-account lockout is the real bound. */
export const DEFAULT_RATE_LIMIT_TWO_FACTOR_VERIFY = 60;

export const INVALID_SECOND_FACTOR = 'INVALID_SECOND_FACTOR';

const CodeSchema = v.object({ code: v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(64)) });
/** Shape check only; the WebAuthn library verifies every field cryptographically. */
export const PasskeyResponseSchema = v.looseObject({
  id: v.pipe(v.string(), v.nonEmpty(), v.maxLength(1024)),
  rawId: v.pipe(v.string(), v.nonEmpty(), v.maxLength(1024)),
  type: v.literal('public-key'),
  response: v.looseObject({}),
  clientExtensionResults: v.optional(v.looseObject({})),
});

const verifyRateLimit = rateLimit({
  limit: DEFAULT_RATE_LIMIT_TWO_FACTOR_VERIFY,
  keyPrefix: 'rl:two-factor-verify',
  useIp: true,
});

const twoFactorChallengeRoutes = new Hono<{ Bindings: Env }>();
twoFactorChallengeRoutes.use('/challenge', requireAuth({ allowPendingSecondFactor: true }));
twoFactorChallengeRoutes.use('/verify/*', requireAuth({ allowPendingSecondFactor: true }));
// Verification posts change session state: only the app's own pages may send them.
twoFactorChallengeRoutes.use('/verify/*', requireTrustedWriteOrigin('two-factor verification'));

/** The session's identity, required for every write here. */
function sessionIdentity(c: Context<{ Bindings: Env }>): { sessionId: string; userId: string } {
  const auth = getAuth(c);
  if (!auth.session.id) throw errors.unauthorized('Session not found');
  return { sessionId: auth.session.id, userId: auth.user.id };
}

/** Which factors this account can answer with. */
twoFactorChallengeRoutes.get('/challenge', async (c) => {
  const auth = getAuth(c);
  const status = await getTwoFactorStatus(c.env, auth.user.id);
  return c.json({
    pending: auth.session.secondFactorPending,
    methods: {
      totp: status.totp.enabled,
      passkey: status.passkeys.length > 0,
      recoveryCode: status.recoveryCodesRemaining > 0,
    },
  });
});

/**
 * Shared code-verification flow. `check` proves the code; when it returns 'marked'
 * it has already marked the session in the same transaction that spent the factor (recovery
 * codes, which cannot be retried once spent), so only the attempt counter is cleared here.
 */
async function verifyCode(
  c: Context<{ Bindings: Env }>,
  method: Extract<SecondFactorMethod, 'totp' | 'recovery_code'>,
  check: (identity: { userId: string; sessionId: string }) => Promise<boolean | 'marked'>
): Promise<Response> {
  const { sessionId, userId } = sessionIdentity(c);
  await reserveAttempt(c.env, userId, await resolveAttemptLimits(c.env));
  const outcome = await check({ userId, sessionId });
  if (!outcome) {
    log.warn('two_factor.verify_failed', { userId, sessionId, method, action: 'rejected' });
    throw new AppError(400, INVALID_SECOND_FACTOR, 'That code did not work');
  }
  await clearFailedAttempts(c.env, userId);
  if (outcome !== 'marked') {
    await markSessionSecondFactorVerified(c.env, { sessionId, userId, method });
  }
  log.info('two_factor.verified', { userId, sessionId, method });
  return c.json({ verified: true, method });
}

// A TOTP code can be retried with the next code if the mark below fails, so it is checked and
// marked in two steps; a recovery code cannot, so it is spent and marked in one transaction.
twoFactorChallengeRoutes.post('/verify/totp', verifyRateLimit, jsonValidator(CodeSchema), (c) =>
  verifyCode(c, 'totp', ({ userId }) => verifyTotpCode(c.env, userId, c.req.valid('json').code))
);

twoFactorChallengeRoutes.post(
  '/verify/recovery-code',
  verifyRateLimit,
  jsonValidator(CodeSchema),
  (c) =>
    verifyCode(c, 'recovery_code', async (identity) =>
      (await redeemRecoveryCode(c.env, { ...identity, code: c.req.valid('json').code }))
        ? 'marked'
        : false
    )
);

twoFactorChallengeRoutes.post('/verify/passkey/options', verifyRateLimit, async (c) => {
  const { sessionId, userId } = sessionIdentity(c);
  const options: PublicKeyCredentialRequestOptionsJSON = await passkeyAuthenticationOptions(c.env, {
    sessionId,
    userId,
  });
  return c.json({ options });
});

twoFactorChallengeRoutes.post(
  '/verify/passkey',
  verifyRateLimit,
  jsonValidator(v.object({ response: PasskeyResponseSchema })),
  async (c) => {
    const { sessionId, userId } = sessionIdentity(c);
    // No guessing budget: a passkey assertion cannot be guessed, and a lock run up by someone
    // holding only the first factor must not stop the owner signing in with their passkey.
    const verified = await verifyPasskeyAssertion(c.env, {
      sessionId,
      userId,
      response: c.req.valid('json').response as unknown as AuthenticationResponseJSON,
    });
    if (!verified) {
      log.warn('two_factor.verify_failed', {
        userId,
        sessionId,
        method: 'passkey',
        action: 'rejected',
      });
      throw new AppError(400, INVALID_SECOND_FACTOR, 'The passkey could not be verified');
    }
    await clearFailedAttempts(c.env, userId);
    await markSessionSecondFactorVerified(c.env, { sessionId, userId, method: 'passkey' });
    log.info('two_factor.verified', { userId, sessionId, method: 'passkey' });
    return c.json({ verified: true, method: 'passkey' });
  }
);

export { twoFactorChallengeRoutes };
