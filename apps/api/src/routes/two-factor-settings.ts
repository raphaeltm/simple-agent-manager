/**
 * Managing second factors: `/api/two-factor` (status), `/totp/*`, `/passkeys/*`,
 * `/recovery-codes`.
 *
 * Middleware is attached per route, never with `use('/*')`: this router shares `/api/two-factor`
 * with the challenge routes, which pending sessions must still reach (rules/06, Hono scoping).
 *
 * Every change needs a fully signed-in, approved, non-agent session, and, once the account has a
 * second factor, a recent one (`requireRecentSecondFactor`): a stolen session must not be able to
 * add its own factor or strip the owner's. Adding the first factor marks the current session as
 * verified with it, so turning two-factor on never locks out the session that did it.
 */
import type { RegistrationResponseJSON } from '@simplewebauthn/server';
import { type Context, Hono } from 'hono';
import * as v from 'valibot';

import type { Env } from '../env';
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
import { resolveStepUpMaxAgeMs } from '../services/two-factor/config';
import {
  afterFactorAdded,
  confirmTotpSetup,
  getTwoFactorStatus,
  issueRecoveryCodes,
  markSessionSecondFactorVerified,
  refreshTwoFactorEnabled,
  removeTotp,
  startTotpSetup,
} from '../services/two-factor/factors';
import {
  deletePasskey,
  passkeyRegistrationOptions,
  registerPasskey,
} from '../services/two-factor/passkeys';
import {
  hasRecentSecondFactor,
  type SecondFactorMethod,
} from '../services/two-factor/session-state';
import { INVALID_SECOND_FACTOR, PasskeyResponseSchema } from './two-factor-challenge';

const signedIn = [requireAuth(), requireApproved()] as const;
const changing = [
  requireAuth(),
  requireApproved(),
  rejectAgentSignInSession(),
  requireRecentSecondFactor(),
] as const;

const twoFactorSettingsRoutes = new Hono<{ Bindings: Env }>();

function sessionIdentity(c: Context<{ Bindings: Env }>): { sessionId: string; userId: string } {
  const auth = getAuth(c);
  if (!auth.session.id) throw errors.unauthorized('Session not found');
  return { sessionId: auth.session.id, userId: auth.user.id };
}

/**
 * After a factor is added: turn two-factor on, mark this session verified with the factor it just
 * proved, and hand back recovery codes when this was the first factor.
 */
async function completeFactorAdded(
  c: Context<{ Bindings: Env }>,
  method: SecondFactorMethod
): Promise<string[] | null> {
  const { sessionId, userId } = sessionIdentity(c);
  const recoveryCodes = await afterFactorAdded(c.env, userId);
  await markSessionSecondFactorVerified(c.env, { sessionId, userId, method });
  log.info('two_factor.factor_added', { userId, sessionId, method });
  return recoveryCodes;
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
  return c.json(setup);
});

twoFactorSettingsRoutes.post(
  '/totp/confirm',
  ...changing,
  jsonValidator(v.object({ code: v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(32)) })),
  async (c) => {
    const { userId } = sessionIdentity(c);
    if (!(await confirmTotpSetup(c.env, userId, c.req.valid('json').code))) {
      throw new AppError(400, INVALID_SECOND_FACTOR, 'That code did not work');
    }
    return c.json({ recoveryCodes: await completeFactorAdded(c, 'totp') });
  }
);

twoFactorSettingsRoutes.delete('/totp', ...changing, async (c) => {
  const { userId } = sessionIdentity(c);
  await removeTotp(c.env, userId);
  log.info('two_factor.factor_removed', { userId, method: 'totp' });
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
    const { id } = await registerPasskey(c.env, {
      sessionId,
      userId,
      name: body.name,
      response: body.response as unknown as RegistrationResponseJSON,
    });
    return c.json({ id, recoveryCodes: await completeFactorAdded(c, 'passkey') }, 201);
  }
);

twoFactorSettingsRoutes.delete('/passkeys/:passkeyId', ...changing, async (c) => {
  const { userId } = sessionIdentity(c);
  await deletePasskey(c.env, userId, c.req.param('passkeyId'));
  await refreshTwoFactorEnabled(c.env, userId);
  log.info('two_factor.factor_removed', { userId, method: 'passkey' });
  return c.json({ success: true });
});

twoFactorSettingsRoutes.post('/recovery-codes', ...changing, async (c) => {
  const auth = getAuth(c);
  if (!auth.user.twoFactorEnabled) {
    throw errors.badRequest('Turn on two-factor authentication first');
  }
  const recoveryCodes = await issueRecoveryCodes(c.env, auth.user.id);
  log.info('two_factor.recovery_codes_regenerated', { userId: auth.user.id });
  return c.json({ recoveryCodes });
});

export { twoFactorSettingsRoutes };
