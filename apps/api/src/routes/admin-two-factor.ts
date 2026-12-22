/**
 * POST /api/admin/two-factor/users/:userId/reset — superadmin recovery for a user who lost every
 * second factor and every recovery code: removes their authenticator app, passkeys and recovery
 * codes, turns two-factor off and signs out every session of the account, so they sign in with
 * their first factor and set it up again. The account owner is emailed.
 *
 * Requires a fully signed-in superadmin, refuses agent sign-in sessions, and asks the superadmin
 * for a recent second factor of their own (step-up) when they have one.
 */
import { Hono } from 'hono';

import type { Env } from '../env';
import { requireTrustedWriteOrigin } from '../lib/browser-write-origin';
import { log } from '../lib/logger';
import {
  getUserId,
  rejectAgentSignInSession,
  requireApproved,
  requireAuth,
  requireSuperadmin,
} from '../middleware/auth';
import { errors } from '../middleware/error';
import { requireRecentSecondFactor } from '../middleware/two-factor';
import { requestWaitUntil, scheduleSecurityAlert } from '../services/security-alerts';
import { resetTwoFactor } from '../services/two-factor/factors';

const adminTwoFactorRoutes = new Hono<{ Bindings: Env }>();

adminTwoFactorRoutes.post(
  '/users/:userId/reset',
  requireAuth(),
  requireApproved(),
  requireSuperadmin(),
  rejectAgentSignInSession(),
  requireTrustedWriteOrigin('two-factor reset'),
  requireRecentSecondFactor(),
  async (c) => {
    const userId = c.req.param('userId');
    const target = await c.env.DATABASE.prepare(
      "SELECT id FROM users WHERE id = ? AND status != 'system'"
    )
      .bind(userId)
      .first<{ id: string }>();
    if (!target) throw errors.notFound('User');
    await resetTwoFactor(c.env, target.id);
    log.info('two_factor.admin_reset', { userId: target.id, resetBy: getUserId(c) });
    scheduleSecurityAlert(c.env, requestWaitUntil(c), {
      kind: 'two-factor-changed',
      userId: target.id,
      change: 'reset-by-admin',
    });
    return c.json({ success: true });
  }
);

export { adminTwoFactorRoutes };
