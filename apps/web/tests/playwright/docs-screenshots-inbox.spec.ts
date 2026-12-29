/**
 * Documentation screenshots for the Inbox guide (slice C), from the real Inbox page and quick
 * view with mocked API data (`inbox-fixtures.ts`, ordinary items only).
 *
 * Write the committed images with:
 *   DOCS_SHOTS=1 npx playwright test docs-screenshots-inbox --project="Desktop (1280x800)"
 */
import { expect, test } from '@playwright/test';

import { assertNoOverflow } from './audit-helpers';
import { docsShot, opaqueBackdrop } from './docs-shot';
import { DEC24, setupInboxFileMocks } from './inbox-files-updates-fixtures';
import { KIND_ITEMS, PROJECTS, setupInboxMocks } from './inbox-fixtures';

/** The fictional, readable items (no stress cases) the docs show. */
const DOCS_ITEMS = KIND_ITEMS.filter((item) => item.ref !== 'ask:long');

const DAY = 24 * 3_600_000;
const BILLING = PROJECTS[0]!;
const INFRA = PROJECTS.find((project) => project.id === 'p-infra')!;
const RESULT = KIND_ITEMS.find((item) => item.kind === 'result')!;

/** Results from finished agents, a few days old: what "Clear many at once" clears. */
const FINISHED_RESULTS = [
  ['Nightly dependency check', 'Three minor updates are ready, and every test passes'],
  ['Flaky checkout test', 'The flaky checkout test was a time zone bug; the fix is in PR #412'],
  ['Backup drill', 'The staging database backup restored cleanly in four minutes'],
  ['Weekly cost report', 'Compute cost is down 18% from last week'],
  ['Invoice PDF export', 'Invoice PDFs now show the VAT line; PR #415 is ready'],
  ['Node pool audit', 'No idle servers were left running this week'],
  ['Pricing page rewrite', 'The German pricing page is translated, with a preview link'],
  ['Uptime report', 'Uptime was 99.97% this month, inside the error budget'],
].map(([topic, title], i) => {
  const project = i % 3 === 2 ? INFRA : BILLING;
  return {
    ...RESULT,
    ref: `ask:done-${i}`,
    stackKey: `ask:done-${i}`,
    sessionId: `s-done-${i}`,
    projectId: project.id,
    projectName: project.name,
    topic,
    title,
    body: 'Details are in the linked pull request.',
    createdAt: new Date(Date.now() - (i + 2) * DAY).toISOString(),
  };
});

const BATCH_ITEMS = [...DOCS_ITEMS, ...FINISHED_RESULTS];

test.describe('docs: inbox on a desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

  test('the inbox: list beside the open item', async ({ page }) => {
    await setupInboxMocks(page, { items: DOCS_ITEMS, answered: [], archived: [] });
    await page.goto('/inbox');
    await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible();
    await docsShot(page, 'inbox-desktop');
  });

  test('a Problem SAM filed, with its fix as the button', async ({ page }) => {
    await setupInboxMocks(page, { items: DOCS_ITEMS, answered: [], archived: [] });
    const params = new URLSearchParams({ item: 'ask:err-1', project: 'p-billing' });
    await page.goto(`/inbox?${params.toString()}`);
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await assertNoOverflow(page);
    await docsShot(page, 'inbox-problem');
  });

  test('the quick view behind the inbox icon', async ({ page }) => {
    await setupInboxMocks(page, { items: DOCS_ITEMS, answered: [], archived: [] });
    await page.goto('/projects/p-billing/ideas');
    await page.getByRole('button', { name: /^Inbox, \d+ need/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Inbox quick view' });
    await expect(dialog.getByRole('button', { name: 'Allow once' })).toBeVisible();
    await docsShot(page, 'inbox-quick-view', dialog);
  });

  test('clearing many: everything selected, with what Archive will do', async ({ page }) => {
    await setupInboxMocks(page, { items: BATCH_ITEMS, answered: [], archived: [] });
    await page.goto('/inbox');
    await page.getByRole('button', { name: /^Select all \d+$/ }).click();
    const summary = page.getByTestId('inbox-selection-summary');
    await expect(summary.getByTestId('inbox-paused-note')).toBeVisible();
    await expect(summary.getByRole('checkbox', { name: /Also archive/ })).toBeVisible();
    await assertNoOverflow(page);
    await docsShot(page, 'inbox-batch-selected');
  });
});

test.describe('docs: files in an inbox item', () => {
  // The service worker would answer a file's preview read itself, past the route mocks.
  test.use({ viewport: { width: 1280, height: 540 }, isMobile: false, serviceWorkers: 'block' });

  test('every file in an item, in one list', async ({ page }) => {
    const items = [DEC24, ...DOCS_ITEMS] as typeof DOCS_ITEMS;
    await setupInboxFileMocks(page, { items, answered: [], archived: [] });
    const params = new URLSearchParams({ item: DEC24.ref, project: 'p-billing' });
    await page.goto(`/inbox?${params.toString()}`);
    await page.getByTestId('inbox-files-button').click();
    const panel = page.getByTestId('inbox-files-panel');
    await expect(panel.getByText('inbox-v2-proposal.pdf').first()).toBeVisible();
    await assertNoOverflow(page);
    await page.mouse.move(2, 2);
    await opaqueBackdrop(page);
    await docsShot(page, 'inbox-files', panel);
  });
});

test.describe('docs: inbox on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true });

  test('a question opened full screen', async ({ page }) => {
    await setupInboxMocks(page, { items: DOCS_ITEMS, answered: [], archived: [] });
    const params = new URLSearchParams({ item: 'ask:q-vat', project: 'p-billing' });
    await page.goto(`/inbox?${params.toString()}`);
    await expect(page.getByRole('button', { name: 'Include VAT' })).toBeVisible();
    await docsShot(page, 'inbox-item-mobile');
  });

  test('the Filters sheet', async ({ page }) => {
    await setupInboxMocks(page, { items: BATCH_ITEMS, answered: [], archived: [] });
    await page.goto('/inbox');
    await page
      .getByRole('region', { name: 'Inbox list' })
      .getByRole('button', { name: 'Filters' })
      .click();
    const sheet = page.getByRole('dialog', { name: 'Filters' });
    await expect(sheet.getByRole('button', { name: /^Show \d+ items?$/ })).toBeVisible();
    await docsShot(page, 'inbox-batch-filters-mobile');
  });

  test('clearing many: results selected, with the selection bar', async ({ page }) => {
    await setupInboxMocks(page, { items: BATCH_ITEMS, answered: [], archived: [] });
    await page.goto('/inbox');
    const list = page.getByRole('region', { name: 'Inbox list' });
    await list.getByRole('button', { name: 'Filters' }).click();
    const sheet = page.getByRole('dialog', { name: 'Filters' });
    await sheet
      .getByRole('region', { name: 'Type' })
      .getByRole('button', { name: /Results/ })
      .click();
    await sheet.getByRole('button', { name: /^Show \d+ items?$/ }).click();
    await list.getByRole('button', { name: 'Select', exact: true }).click();
    await list.getByRole('button', { name: /^Select all \d+$/ }).click();
    const bar = page.getByTestId('inbox-selection-bar');
    await expect(bar.getByRole('button', { name: 'Archive 9' })).toBeVisible();
    await assertNoOverflow(page);
    await docsShot(page, 'inbox-batch-selected-mobile');
  });
});
