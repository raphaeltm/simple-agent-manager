/**
 * Documentation screenshots for the "Two-factor authentication" guide
 * (apps/www/src/content/docs/docs/guides/two-factor-authentication.md): Settings → Security with
 * two-factor on, and the check that follows a sign-in.
 *
 * Stress cases (many passkeys, long names, errors) live in `two-factor-audit.spec.ts`.
 *
 * Write the committed images with:
 *   DOCS_SHOTS=1 npx playwright test docs-screenshots-security --project="Desktop (1280x800)"
 */
import { expect, test } from '@playwright/test';

import { assertNoOverflow, seedTheme } from './audit-helpers';
import { docsShot } from './docs-shot';
import { sessionFor, setupMocks } from './two-factor-fixtures';

const EMAIL = 'dana@example.com';
const passkey = (id: string, name: string, day: number) => ({
  id,
  name,
  createdAt: Date.UTC(2026, 11, day),
  lastUsedAt: Date.UTC(2026, 11, day + 5),
  backedUp: true,
});

test.beforeEach(async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) < 500, 'desktop captures');
  await seedTheme(page, 'dark');
});

test('docs: Settings → Security with two-factor on', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await setupMocks(page, {
    session: sessionFor({ twoFactor: true, verified: true, email: EMAIL }),
    status: {
      enabled: true,
      totp: { enabled: true },
      passkeys: [passkey('pk-phone', 'My phone', 22), passkey('pk-laptop', 'Work laptop', 23)],
      recoveryCodesRemaining: 10,
      session: { method: 'totp', verifiedAt: Date.UTC(2026, 11, 28), recentlyVerified: true },
    },
  });
  await page.goto('/settings/security');
  const passkeys = page.getByRole('list', { name: 'Registered passkeys' });
  await expect(passkeys.getByRole('listitem')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Generate new codes' })).toBeVisible();
  await assertNoOverflow(page);
  await docsShot(page, 'security-settings', page.locator('#main-content'));
});

test('docs: the second check after signing in', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 620 });
  await setupMocks(page, {
    session: sessionFor({ twoFactor: true, verified: false, email: EMAIL }),
  });
  await page.goto('/dashboard');
  await expect(page.getByRole('heading', { name: 'Two-factor verification' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Use a passkey' })).toBeVisible();
  await assertNoOverflow(page);
  await docsShot(page, 'two-factor-challenge');
});
