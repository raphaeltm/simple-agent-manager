import { expect, type Page, type Route, test } from '@playwright/test';

import { assertNoOverflow, makeMockUser, screenshot, seedTheme } from './audit-helpers';

const LONG = 'A passkey name that is deliberately far too long to fit on one line '
  .repeat(3)
  .trim();
const LONG_EMAIL =
  'dana.reyes.with.a.remarkably.long.mailbox.name+two-factor-audit@very-long-subdomain.example.com';

function sessionFor(options: { twoFactor: boolean; verified: boolean; role?: string }) {
  const base = makeMockUser({
    email: LONG_EMAIL,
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

function passkeys(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `pk-${i}`,
    name:
      i === 0 ? LONG : i === 1 ? '🔑 <script>alert(1)</script> & “Work” key' : `Device ${i + 1}`,
    createdAt: Date.UTC(2026, 10, 1 + i),
    lastUsedAt: i % 3 === 0 ? null : Date.UTC(2026, 11, 1 + i),
    backedUp: i % 2 === 0,
  }));
}

interface MockOptions {
  session: ReturnType<typeof sessionFor>;
  status?: Record<string, unknown> | 'error';
  stepUpOnDelete?: boolean;
  verifyFails?: boolean;
  adminUsers?: unknown[];
}

async function json(route: Route, status: number, body: unknown) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function setupMocks(page: Page, options: MockOptions) {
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

const ENABLED_STATUS = {
  enabled: true,
  totp: { enabled: true },
  passkeys: passkeys(12),
  recoveryCodesRemaining: 1,
  session: { method: 'totp', verifiedAt: Date.UTC(2026, 11, 18), recentlyVerified: true },
};
const OFF_STATUS = {
  enabled: false,
  totp: { enabled: false },
  passkeys: [],
  recoveryCodesRemaining: 0,
  session: { method: null, verifiedAt: null, recentlyVerified: false },
};

test.describe('Two-factor sign-in challenge', () => {
  test('pending session shows the challenge, not the app', async ({ page }) => {
    await setupMocks(page, { session: sessionFor({ twoFactor: true, verified: false }) });
    await page.goto('/dashboard');
    await expect(page.getByRole('heading', { name: 'Two-factor verification' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Use a passkey' })).toBeVisible();
    await expect(page.getByLabel('Code from your authenticator app')).toBeVisible();
    await expect(page.getByRole('navigation')).toHaveCount(0);
    await screenshot(page, 'two-factor-challenge', { scopeToProject: true });
    await assertNoOverflow(page);
  });

  test('wrong code shows an error and recovery-code mode switches the field', async ({ page }) => {
    await setupMocks(page, {
      session: sessionFor({ twoFactor: true, verified: false }),
      verifyFails: true,
    });
    await page.goto('/dashboard');
    await page.getByLabel('Code from your authenticator app').fill('000000');
    await page.getByRole('button', { name: 'Verify' }).click();
    await expect(page.getByText('That code did not work')).toBeVisible();
    await screenshot(page, 'two-factor-challenge-error', { scopeToProject: true });
    await page.getByRole('button', { name: 'Lost your device? Use a recovery code' }).click();
    await expect(page.getByLabel('Recovery code')).toBeVisible();
    await screenshot(page, 'two-factor-challenge-recovery', { scopeToProject: true });
    await assertNoOverflow(page);
  });
});

test.describe('Settings → Security', () => {
  test('off: nothing enrolled', async ({ page }) => {
    await setupMocks(page, {
      session: sessionFor({ twoFactor: false, verified: false }),
      status: OFF_STATUS,
    });
    await page.goto('/settings/security');
    await expect(page.getByRole('heading', { name: 'Two-factor authentication' })).toBeVisible();
    await expect(
      page.getByLabel('Two-factor authentication').getByText('Off', { exact: true })
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Set up', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Recovery codes' })).toHaveCount(0);
    await screenshot(page, 'two-factor-settings-off', { scopeToProject: true });
    await assertNoOverflow(page);
  });

  test('on: authenticator, many passkeys with long names, last recovery code', async ({ page }) => {
    await setupMocks(page, {
      session: sessionFor({ twoFactor: true, verified: true }),
      status: ENABLED_STATUS,
    });
    await page.goto('/settings/security');
    await expect(
      page.getByLabel('Two-factor authentication').getByText('On', { exact: true })
    ).toBeVisible();
    await expect(
      page.getByRole('list', { name: 'Registered passkeys' }).getByRole('listitem')
    ).toHaveCount(12);
    await expect(page.getByText(LONG)).toBeVisible();
    await expect(page.getByText('<script>alert(1)</script>', { exact: false })).toBeVisible();
    await expect(page.getByText('You are running out of recovery codes.')).toBeVisible();
    await screenshot(page, 'two-factor-settings-on', { scopeToProject: true });
    await assertNoOverflow(page);
  });

  test('error loading status', async ({ page }) => {
    await setupMocks(page, {
      session: sessionFor({ twoFactor: true, verified: true }),
      status: 'error',
    });
    await page.goto('/settings/security');
    await expect(page.getByText('Security settings failed to load')).toBeVisible();
    await screenshot(page, 'two-factor-settings-error', { scopeToProject: true });
    await assertNoOverflow(page);
  });

  test('authenticator setup dialog shows a QR code and the key', async ({ page }) => {
    await setupMocks(page, {
      session: sessionFor({ twoFactor: false, verified: false }),
      status: OFF_STATUS,
    });
    await page.goto('/settings/security');
    await page.getByRole('button', { name: 'Set up', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Set up an authenticator app' });
    await expect(dialog.getByRole('img', { name: 'Authenticator setup QR code' })).toBeVisible();
    await expect(
      dialog.getByRole('link', { name: 'Open in an authenticator app' })
    ).toHaveAttribute('href', /^otpauth:\/\/totp\//);
    await dialog.getByText('Can’t scan? Enter this key').click();
    await expect(dialog.getByText('JBSW Y3DP EHPK 3PXP')).toBeVisible();
    await screenshot(page, 'two-factor-totp-setup', { scopeToProject: true });
    await assertNoOverflow(page);
  });

  test('new recovery codes are shown once', async ({ page }) => {
    await setupMocks(page, {
      session: sessionFor({ twoFactor: true, verified: true }),
      status: ENABLED_STATUS,
    });
    await page.goto('/settings/security');
    await page.getByRole('button', { name: 'Generate new codes' }).click();
    // Regenerating invalidates the saved set, so it is confirmed first.
    await page.getByRole('dialog').getByRole('button', { name: 'Generate new codes' }).click();
    const dialog = page.getByRole('dialog', { name: 'Save your recovery codes' });
    await expect(
      dialog.getByRole('list', { name: 'Recovery codes' }).getByRole('listitem')
    ).toHaveCount(10);
    await screenshot(page, 'two-factor-recovery-codes', { scopeToProject: true });
    await assertNoOverflow(page);
  });

  test('removing a passkey asks for a fresh second factor, then retries', async ({ page }) => {
    await setupMocks(page, {
      session: sessionFor({ twoFactor: true, verified: true }),
      status: ENABLED_STATUS,
      stepUpOnDelete: true,
    });
    await page.goto('/settings/security');
    await page.getByRole('button', { name: 'Remove passkey Device 3' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    const stepUp = page.getByRole('dialog', { name: 'Confirm it’s you' });
    await expect(stepUp).toBeVisible();
    await screenshot(page, 'two-factor-step-up', { scopeToProject: true });
    await assertNoOverflow(page);
    await stepUp.getByLabel('Code from your authenticator app').fill('123456');
    const retried = page.waitForRequest(
      (req) => req.method() === 'DELETE' && req.url().endsWith('/api/two-factor/passkeys/pk-2')
    );
    await stepUp.getByRole('button', { name: 'Verify' }).click();
    await retried;
    await expect(page.getByText('Passkey removed')).toBeVisible();
  });
});

test.describe('Admin → Users two-factor reset', () => {
  test('2FA badge and Reset 2FA control', async ({ page }) => {
    await setupMocks(page, {
      session: sessionFor({ twoFactor: false, verified: false, role: 'superadmin' }),
      adminUsers: [
        {
          id: 'user-2fa',
          email: LONG_EMAIL,
          name: 'Dana Reyes',
          avatarUrl: null,
          role: 'superadmin',
          status: 'active',
          twoFactorEnabled: false,
          createdAt: '2026-07-01T00:00:00.000Z',
        },
        {
          id: 'member-long',
          email: 'member.with.an.exceptionally.long.address+2fa@example-subdomain.example.com',
          name: 'Member With A Very Long Display Name That Must Wrap Cleanly On Phones',
          avatarUrl: null,
          role: 'user',
          status: 'active',
          twoFactorEnabled: true,
          createdAt: '2026-07-02T00:00:00.000Z',
        },
        {
          id: 'other-admin',
          email: 'other.superadmin@example.com',
          name: 'Other Superadmin',
          avatarUrl: null,
          role: 'superadmin',
          status: 'active',
          twoFactorEnabled: true,
          createdAt: '2026-07-03T00:00:00.000Z',
        },
      ],
    });
    await page.goto('/admin/users');
    await expect(page.getByRole('button', { name: 'Reset 2FA' })).toHaveCount(2);
    await screenshot(page, 'two-factor-admin-users', { scopeToProject: true });
    await assertNoOverflow(page);
    await page.getByRole('button', { name: 'Reset 2FA' }).first().click();
    await expect(page.getByText('Reset two-factor authentication?')).toBeVisible();
    await screenshot(page, 'two-factor-admin-reset-confirm', { scopeToProject: true });
  });
});

test.describe('Two-factor surfaces in the light theme', () => {
  test('challenge', async ({ page }) => {
    await seedTheme(page, 'light');
    await setupMocks(page, { session: sessionFor({ twoFactor: true, verified: false }) });
    await page.goto('/dashboard');
    await expect(page.getByRole('heading', { name: 'Two-factor verification' })).toBeVisible();
    await screenshot(page, 'two-factor-challenge-light', { scopeToProject: true });
    await assertNoOverflow(page);
  });

  test('Security settings', async ({ page }) => {
    await seedTheme(page, 'light');
    await setupMocks(page, {
      session: sessionFor({ twoFactor: true, verified: true }),
      status: ENABLED_STATUS,
    });
    await page.goto('/settings/security');
    await expect(page.getByRole('heading', { name: 'Passkeys' })).toBeVisible();
    await screenshot(page, 'two-factor-settings-light', { scopeToProject: true });
    await assertNoOverflow(page);
  });
});
