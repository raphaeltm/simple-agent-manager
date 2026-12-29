/**
 * Mock session, status and API routes for two-factor sign-in, shared by
 * `two-factor-audit.spec.ts` (stress cases) and `docs-screenshots-security.spec.ts` (the
 * documentation images).
 */
import type { Page, Route } from '@playwright/test';

import { makeMockUser } from './audit-helpers';

export const LONG_EMAIL =
  'dana.reyes.with.a.remarkably.long.mailbox.name+two-factor-audit@very-long-subdomain.example.com';

export function sessionFor(options: {
  twoFactor: boolean;
  verified: boolean;
  role?: string;
  email?: string;
}) {
  const base = makeMockUser({
    email: options.email ?? LONG_EMAIL,
    name: 'Dana Reyes',
    role: options.role ?? 'user',
    sessionId: 'session-2fa',
    userId: 'user-2fa',
  });
  return {
    user: { ...base.user, twoFactorEnabled: options.twoFactor },
    session: {
      ...base.session,
      ...(options.verified
        ? { twoFactorVerifiedAt: '2026-12-18T12:00:00.000Z', twoFactorMethod: 'totp' }
        : {}),
    },
  };
}

export interface MockOptions {
  session: ReturnType<typeof sessionFor>;
  status?: Record<string, unknown> | 'error';
  stepUpOnDelete?: boolean;
  verifyFails?: boolean;
  adminUsers?: unknown[];
}

export async function json(route: Route, status: number, body: unknown) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

export async function setupMocks(page: Page, options: MockOptions) {
  // Keep the first-run onboarding modal from covering the surface under test.
  await page.addInitScript((userId) => {
    window.localStorage.setItem(`sam-onboarding-wizard-dismissed-${userId}`, 'true');
  }, options.session.user.id);
  let stepUpPending = options.stepUpOnDelete ?? false;
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === '/api/auth/get-session') return json(route, 200, options.session);
    if (path === '/api/dashboard/active-tasks') return json(route, 200, { tasks: [] });
    if (path === '/api/trial-status') return json(route, 200, { isTrial: false });
    if (path === '/api/projects') return json(route, 200, { projects: [], total: 0 });
    if (path === '/api/credentials' || path === '/api/github/installations') {
      return json(route, 200, []);
    }
    if (path === '/api/credentials/agent') return json(route, 200, { credentials: [] });
    if (path === '/api/notifications/unread-count') return json(route, 200, { count: 0 });
    if (path === '/api/notifications') {
      return json(route, 200, { notifications: [], unreadCount: 0, nextCursor: null });
    }
    if (path === '/api/two-factor/challenge') {
      return json(route, 200, {
        pending: !options.session.session.twoFactorVerifiedAt,
        methods: { totp: true, passkey: true, recoveryCode: true },
      });
    }
    if (path.startsWith('/api/two-factor/verify/')) {
      if (options.verifyFails) {
        return json(route, 400, {
          error: 'INVALID_SECOND_FACTOR',
          message: 'That code did not work',
        });
      }
      stepUpPending = false;
      return json(route, 200, { verified: true });
    }
    if (path === '/api/two-factor' && method === 'GET') {
      if (options.status === 'error') {
        return json(route, 500, {
          error: 'INTERNAL_ERROR',
          message: 'Security settings failed to load',
        });
      }
      return json(route, 200, options.status);
    }
    if (path === '/api/two-factor/totp/setup') {
      return json(route, 200, {
        secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
        uri: 'otpauth://totp/SAM%20(example.com):dana%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=SAM%20(example.com)&digits=6&period=30',
      });
    }
    if (path === '/api/two-factor/recovery-codes') {
      return json(route, 200, {
        recoveryCodes: [
          'abcde-fghjk',
          'mnpqr-stuvw',
          'xyz23-45678',
          '9abcd-efghj',
          'kmnpq-rstuv',
          'wxyz2-34567',
          '89abc-defgh',
          'jkmnp-qrstu',
          'vwxyz-23456',
          '789ab-cdefg',
        ],
      });
    }
    if (path.startsWith('/api/two-factor/passkeys/') && method === 'DELETE') {
      if (stepUpPending) {
        return json(route, 403, {
          error: 'SECOND_FACTOR_STEP_UP_REQUIRED',
          message: 'Verify your second factor again to continue',
        });
      }
      return json(route, 200, { success: true });
    }
    if (path === '/api/admin/users') return json(route, 200, { users: options.adminUsers ?? [] });
    if (path === '/api/admin/signup-approval') {
      return json(route, 200, {
        config: { requireApproval: true, source: 'runtime', updatedAt: null, updatedBy: null },
      });
    }
    return json(route, 200, {});
  });
}

export const OFF_STATUS = {
  enabled: false,
  totp: { enabled: false },
  passkeys: [],
  recoveryCodesRemaining: 0,
  session: { method: null, verifiedAt: null, recentlyVerified: false },
};
