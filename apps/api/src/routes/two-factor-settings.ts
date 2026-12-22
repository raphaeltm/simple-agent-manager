/**
 * Managing second factors: `/api/two-factor` (status), `/totp/*`, `/passkeys/*`,
 * `/recovery-codes`.
 *
 * Middleware is attached per route, never with `use('/*')`: this router shares `/api/two-factor`
 * with the challenge routes, which pending sessions must still reach (rules/06, Hono scoping).
 *
 * Every change needs a fully signed-in, approved, non-agent session from the app's own origin
 * (body-less POSTs are CORS-simple, so a same-site workspace page could otherwise send them) and,
 * once the account has a second factor, a recent one (`requireRecentSecondFactor`): a stolen
 * session must not be able to add its own factor or strip the owner's. Adding the first factor
 * marks the current session as verified with it, so turning two-factor on never locks out the
 * session that did it. Every change is emailed to the account owner.
 */
import type { RegistrationResponseJSON } from '@simplewebauthn/server';
import { type Context, Hono } from 'hono';
import * as v from 'valibot';

import type { Env } from '../env';
import { requireTrustedWriteOrigin } from '../lib/browser-write-origin';
import { log } from '../lib/logger';
import {
  getAuth,
  rejectAgentSignInSession,
  requireApproved,
  requireAuth,
} from '../middleware/auth';
import { AppError, errors } from '../middleware/error';
import { requireRecentSecondFactor } from '../middleware/two-factor';
import { jsonValidator } from '../schemas/_validator';
import {
  requestWaitUntil,
  scheduleSecurityAlert,
  type TwoFactorChange,
} from '../services/security-alerts';
import {
  clearFailedAttempts,
  reserveAttempt,
  resolveAttemptLimits,
} from '../services/two-factor/attempts';
import { resolveStepUpMaxAgeMs } from '../services/two-factor/config';
import {
  completeFactorEnrollment,
  confirmTotpSetup,
  getTwoFactorStatus,
  issueRecoveryCodes,
  passkeyProof,
  removePasskey,
  removeTotp,
  startTotpSetup,
} from '../services/two-factor/factors';
import {
  passkeyRegistrationOptions,
  prepareRegisteredPasskey,
} from '../services/two-factor/passkeys';
import { hasRecentSecondFactor } from '../services/two-factor/session-state';
import { INVALID_SECOND_FACTOR, PasskeyResponseSchema } from './two-factor-challenge';

const signedIn = [requireAuth(), requireApproved()] as const;
const writeOrigin = requireTrustedWriteOrigin('two-factor change');
const changing = [
  requireAuth(),
  requireApproved(),
  rejectAgentSignInSession(),
  writeOrigin,
  requireRecentSecondFactor(),
] as const;
// No step-up for confirming a setup: it only finishes what `/totp/setup` started behind step-up,
// it needs the secret that call returned, and asking again would stack a second prompt on the
// setup dialog. It spends the guessing budget instead.
const confirming = [
  requireAuth(),
  requireApproved(),
  rejectAgentSignInSession(),
  writeOrigin,
] as const;

const twoFactorSettingsRoutes = new Hono<{ Bindings: Env }>();

function sessionIdentity(c: Context<{ Bindings: Env }>): { sessionId: string; userId: string } {
  const auth = getAuth(c);
  if (!auth.session.id) throw errors.unauthorized('Session not found');
  return { sessionId: auth.session.id, userId: auth.user.id };
}

function alertOwner(c: Context<{ Bindings: Env }>, change: TwoFactorChange): void {
  scheduleSecurityAlert(c.env, requestWaitUntil(c), {
    kind: 'two-factor-changed',
    userId: getAuth(c).user.id,
    change,
  });
}

/** Responses that carry a secret or recovery codes must never be stored by a cache. */
function noStore(c: Context<{ Bindings: Env }>): void {
  c.header('Cache-Control', 'no-store');
}

twoFactorSettingsRoutes.get('/', ...signedIn, async (c) => {
  const auth = getAuth(c);
  const status = await getTwoFactorStatus(c.env, auth.user.id);
  const maxAgeMs = await resolveStepUpMaxAgeMs(c.env);
  return c.json({
    ...status,
    session: {
      method: auth.session.secondFactor.method,
      verifiedAt: auth.session.secondFactor.verifiedAtMs,
      recentlyVerified:
        status.enabled && hasRecentSecondFactor(true, auth.session.secondFactor, maxAgeMs),
    },
  });
});

twoFactorSettingsRoutes.post('/totp/setup', ...changing, async (c) => {
  const auth = getAuth(c);
  const setup = await startTotpSetup(c.env, { id: auth.user.id, email: auth.user.email });
  noStore(c);
  return c.json(setup);
});

twoFactorSettingsRoutes.post(
  '/totp/confirm',
  ...confirming,
  jsonValidator(v.object({ code: v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(32)) })),
  async (c) => {
    const { sessionId, userId } = sessionIdentity(c);
    await reserveAttempt(c.env, userId, await resolveAttemptLimits(c.env));
    const result = await confirmTotpSetup(c.env, {
      userId,
      sessionId,
      code: c.req.valid('json').code,
    });
    if (!result) throw new AppError(400, INVALID_SECOND_FACTOR, 'That code did not work');
    await clearFailedAttempts(c.env, userId);
    log.info('two_factor.factor_added', { userId, sessionId, method: 'totp' });
    alertOwner(c, 'authenticator-added');
    noStore(c);
    return c.json({ recoveryCodes: result.recoveryCodes });
  }
);

twoFactorSettingsRoutes.delete('/totp', ...changing, async (c) => {
  const { userId } = sessionIdentity(c);
  await removeTotp(c.env, userId);
  log.info('two_factor.factor_removed', { userId, method: 'totp' });
  alertOwner(c, 'authenticator-removed');
  return c.json({ success: true });
});

twoFactorSettingsRoutes.post('/passkeys/registration-options', ...changing, async (c) => {
  const auth = getAuth(c);
  const { sessionId } = sessionIdentity(c);
  const options = await passkeyRegistrationOptions(c.env, {
    sessionId,
    user: { id: auth.user.id, email: auth.user.email, name: auth.user.name },
  });
  return c.json({ options });
});

twoFactorSettingsRoutes.post(
  '/passkeys',
  ...changing,
  jsonValidator(
    v.object({
      name: v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(64)),
      response: PasskeyResponseSchema,
    })
  ),
  async (c) => {
    const { sessionId, userId } = sessionIdentity(c);
    const body = c.req.valid('json');
    const { id, write } = await prepareRegisteredPasskey(c.env, {
      sessionId,
      userId,
      name: body.name,
      response: body.response as unknown as RegistrationResponseJSON,
    });
    const { added, recoveryCodes } = await completeFactorEnrollment(c.env, {
      userId,
      sessionId,
      method: 'passkey',
      proof: passkeyProof(userId, id),
      write,
    });
    // Not stored: the credential is already registered, the account is at its passkey limit, or
    // this session was signed out (for example by an administrator's reset) while it was in flight.
    if (!added) throw errors.conflict('This passkey could not be added. Try again.');
    log.info('two_factor.factor_added', { userId, sessionId, method: 'passkey' });
    alertOwner(c, 'passkey-added');
    noStore(c);
    return c.json({ id, recoveryCodes }, 201);
  }
);

twoFactorSettingsRoutes.delete('/passkeys/:passkeyId', ...changing, async (c) => {
  const { userId } = sessionIdentity(c);
  await removePasskey(c.env, userId, c.req.param('passkeyId'));
  log.info('two_factor.factor_removed', { userId, method: 'passkey' });
  alertOwner(c, 'passkey-removed');
  return c.json({ success: true });
});

twoFactorSettingsRoutes.post('/recovery-codes', ...changing, async (c) => {
  const auth = getAuth(c);
  if (!auth.user.twoFactorEnabled) {
    throw errors.badRequest('Turn on two-factor authentication first');
  }
  const { sessionId } = sessionIdentity(c);
  const recoveryCodes = await issueRecoveryCodes(c.env, { userId: auth.user.id, sessionId });
  log.info('two_factor.recovery_codes_regenerated', { userId: auth.user.id });
  alertOwner(c, 'recovery-codes-regenerated');
  noStore(c);
  return c.json({ recoveryCodes });
});

export { twoFactorSettingsRoutes };
