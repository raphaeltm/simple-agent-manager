/**
 * Documentation screenshot for "Approve commands for a chat"
 * (apps/www/src/content/docs/docs/guides/secret-execution.md): the chat's Commands panel with a
 * set of commands waiting for review.
 *
 * Stress cases (long arguments, markup, many runs, unavailable runtimes) live in
 * `approved-commands-audit.spec.ts`.
 *
 * Write the committed image with:
 *   DOCS_SHOTS=1 npx playwright test docs-screenshots-commands --project="Desktop (1280x800)"
 */
import { expect, test } from '@playwright/test';

import { NOW, openCommands, view } from './approved-commands-fixtures';
import { assertNoOverflow, seedTheme } from './audit-helpers';
import { docsShot, opaqueBackdrop } from './docs-shot';

const REVIEW = {
  id: '01REVDOCS00000000000000001',
  agent: 'Careful Builder',
  createdAt: new Date(NOW - 300_000).toISOString(),
  commands: [
    { name: 'test-export', argv: ['pnpm', 'test'], requires: [], timeoutMs: 300_000 },
    {
      name: 'build',
      argv: ['pnpm', 'build'],
      setupArgv: ['pnpm', 'install', '--frozen-lockfile'],
      requires: ['test-export'],
      timeoutMs: 600_000,
    },
    {
      name: 'check-sample',
      argv: ['node', 'scripts/check-sample.mjs', '--limit', '20'],
      requires: ['test-export', 'build'],
      timeoutMs: 120_000,
      secretName: 'READER_KEY',
    },
  ],
};

test('docs: commands waiting for review', async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) < 500, 'desktop capture');
  await seedTheme(page, 'dark');
  await page.setViewportSize({ width: 1280, height: 1000 });
  const drawer = await openCommands(page, {
    view: view({ active: null, pending: REVIEW, eligibility: {}, runs: [] }),
  });
  await expect(drawer.getByText('Waiting on you')).toBeVisible();
  await expect(drawer.getByLabel(/Value for/)).toBeAttached();
  await assertNoOverflow(page);
  await opaqueBackdrop(page, 'dark');
  await page.mouse.move(2, 2);
  await docsShot(page, 'approved-commands', drawer);
});
