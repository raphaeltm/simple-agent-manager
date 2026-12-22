/**
 * Step-up: require a recent second factor before a sensitive action.
 *
 * Use after `requireAuth()` on any route that should ask "prove it's you again" — today the
 * two-factor management routes and the superadmin reset; later, whichever settings are chosen.
 * Passes when the user has no second factor (there is nothing to prove), or when this session
 * proved a real factor (authenticator code, passkey, recovery code) within
 * `security.twoFactorStepUpMaxAgeSeconds`. A session created from a credential (token-login, CLI
 * device flow, agent sign-in) never satisfies it: answer is 403 SECOND_FACTOR_STEP_UP_REQUIRED,
 * which the web app turns into a verification prompt and a retry.
 *
 * Cost: no I/O when the user has no second factor; otherwise one cached admin-setting read.
 */
import type { Context, MiddlewareHandler, Next } from 'hono';

import type { Env } from '../env';
import { resolveStepUpMaxAgeMs } from '../services/two-factor/config';
import {
  hasRecentSecondFactor,
  SECOND_FACTOR_STEP_UP_REQUIRED,
} from '../services/two-factor/session-state';
import { AppError, errors } from './error';

export function requireRecentSecondFactor(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    const auth = c.get('auth');
    if (!auth) throw errors.unauthorized('Authentication required');
    if (auth.user.twoFactorEnabled) {
      const maxAgeMs = await resolveStepUpMaxAgeMs(c.env);
      if (!hasRecentSecondFactor(true, auth.session.secondFactor, maxAgeMs)) {
        throw new AppError(
          403,
          SECOND_FACTOR_STEP_UP_REQUIRED,
          'Verify your second factor again to continue'
        );
      }
    }
    await next();
  };
}
