/**
 * Inbox batch triage visual audit (task 2026-12-07-inbox-batch-triage) at every configured
 * viewport, with the inbox fixtures' stress data (40 items over 4 projects, a three-line title
 * with a long URL) plus a pile of finished results so the quick cleanups show: the filter row,
 * an open filter menu, the phone filter sheet, a grouped list, a selection with its summary
 * (desktop pane, phone bar and sheet), the archive receipt with Undo, the no-match state, and
 * both themes.
 */
import { expect, type Page, test } from '@playwright/test';

import { assertNoOverflow, screenshot, seedTheme } from './audit-helpers';
import { type InboxMockState, MANY_ITEMS, PROJECTS, setupInboxMocks } from './inbox-fixtures';

const DAY = 24 * 3_600_000;
const RESULTS = Array.from({ length: 8 }, (_, i) => ({
  ...MANY_ITEMS[MANY_ITEMS.length - 1]!,
  ref: `ask:result-${i}`,
  kind: 'result',
  stackKey: `ask:result-${i}`,
  projectId: PROJECTS[i % PROJECTS.length]!.id,
  projectName: PROJECTS[i % PROJECTS.length]!.name,
  topic: `Nightly job ${i}`,
  title:
    i === 0
      ? 'Weekly cost report is ready, with every Durable Object namespace broken down by duration and requests'
      : `Result ${i}: finished and opened a pull request`,
  blocking: false,
  agentState: 'finished',
  createdAt: new Date(Date.now() - (i + 2) * DAY).toISOString(),
  answerSpec: { type: 'acknowledge' },
}));

function state(): InboxMockState {
  return { items: [...MANY_ITEMS, ...RESULTS], answered: [], archived: [] };
}

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 768;

async function openInbox(page: Page, theme: 'dark' | 'light' = 'dark') {
  await seedTheme(page, theme);
  await setupInboxMocks(page, state());
  await page.goto('/inbox');
  await expect(page.getByTestId('inbox-batch-filters')).toBeVisible();
}

const listPane = (page: Page) => page.getByRole('region', { name: 'Inbox list' });

test.describe('Inbox batch triage', () => {
  test('filters, cleanups and the list', async ({ page }) => {
    await openInbox(page);
    await expect(
      listPane(page).getByText(/^\d+ items$/)
    ).toBeVisible();
    await expect(page.getByRole('region', { name: 'Quick cleanups' })).toBeVisible();
    await assertNoOverflow(page);
    await screenshot(page, 'inbox-batch-default', { scopeToProject: true });
  });

  test('filter menu (desktop) or filter sheet (phone)', async ({ page }) => {
    await openInbox(page);
    if (isPhone(page)) {
      await listPane(page).getByRole('button', { name: 'Filters' }).click();
      const sheet = page.getByRole('dialog', { name: 'Filters' });
      await expect(sheet).toBeVisible();
      const box = (await sheet.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
      await assertNoOverflow(page);
      await screenshot(page, 'inbox-batch-filter-sheet', { scopeToProject: true });
      await sheet
        .getByRole('region', { name: 'Type' })
        .getByRole('button', { name: /Results/ })
        .click();
      await sheet.getByRole('button', { name: /^Show \d+ items?$/ }).click();
      await expect(
        listPane(page).getByRole('button', { name: 'Remove filter: Results' })
      ).toBeVisible();
    } else {
      await listPane(page)
        .getByRole('button', { name: /^Project$/ })
        .click();
      const menu = page.getByRole('menu', { name: 'Project' });
      await expect(menu).toBeVisible();
      await screenshot(page, 'inbox-batch-project-menu', { scopeToProject: true });
      await menu.getByRole('menuitemcheckbox').first().click();
      await page.keyboard.press('Escape');
    }
    await expect(listPane(page).getByText(/ of \d+ match/)).toBeVisible();
    await assertNoOverflow(page);
    await screenshot(page, 'inbox-batch-filtered', { scopeToProject: true });
  });

  test('grouped by project', async ({ page }) => {
    await openInbox(page);
    if (isPhone(page)) {
      await listPane(page).getByRole('button', { name: 'Filters' }).click();
      const sheet = page.getByRole('dialog', { name: 'Filters' });
      await sheet
        .getByRole('region', { name: 'Group by' })
        .getByRole('button', { name: 'Project' })
        .click();
      await sheet.getByRole('button', { name: /^Show/ }).click();
    } else {
      await listPane(page)
        .getByRole('button', { name: /^Group$/ })
        .click();
      await page
        .getByRole('menu', { name: 'Group' })
        .getByRole('menuitemradio', { name: 'Project' })
        .click();
    }
    await expect(
      listPane(page)
        .getByRole('button', { name: /^Archive all \d+ in / })
        .first()
    ).toBeVisible();
    await assertNoOverflow(page);
    await screenshot(page, 'inbox-batch-grouped', { scopeToProject: true });
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`a selection and what Archive will do (${theme})`, async ({ page }) => {
      await openInbox(page, theme);
      await page.getByRole('button', { name: /Results from finished agents/ }).click();
      if (isPhone(page)) {
        const bar = page.getByTestId('inbox-selection-bar');
        await expect(bar).toBeVisible();
        // The bar sits inside the viewport, edge to edge within the frame.
        const box = (await bar.boundingBox())!;
        const viewport = page.viewportSize()!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
        await assertNoOverflow(page);
        await screenshot(page, `inbox-batch-selected-${theme}`, { scopeToProject: true });
        await bar.getByRole('button', { name: /See what/ }).click();
        await expect(page.getByRole('dialog', { name: 'Selection' })).toBeVisible();
        await screenshot(page, `inbox-batch-selection-sheet-${theme}`, { scopeToProject: true });
      } else {
        const summary = page.getByTestId('inbox-selection-summary');
        await expect(summary).toBeVisible();
        await expect(summary.getByRole('button', { name: /^Archive \d+$/ })).toBeVisible();
        await assertNoOverflow(page);
        await screenshot(page, `inbox-batch-selected-${theme}`, { scopeToProject: true });
      }
    });
  }

  test('paused agents in the selection get the note, and Archive leaves a receipt with Undo', async ({
    page,
  }) => {
    await openInbox(page);
    await page
      .getByRole('group', { name: 'Inbox filters' })
      .getByRole('button', { name: /^Blocking/ })
      .click();
    if (isPhone(page))
      await listPane(page).getByRole('button', { name: 'Select', exact: true }).click();
    await listPane(page)
      .getByRole('button', { name: /^Select all \d+$/ })
      .click();
    if (isPhone(page))
      await page
        .getByTestId('inbox-selection-bar')
        .getByRole('button', { name: /^Archive/ })
        .click();
    const summary = page.getByTestId('inbox-selection-summary');
    await expect(summary.getByTestId('inbox-paused-note')).toContainText("Archiving doesn't tell");
    await assertNoOverflow(page);
    await screenshot(page, 'inbox-batch-paused-note', { scopeToProject: true });
    await summary.getByRole('button', { name: /^Archive \d+$/ }).click();
    await expect(page.getByTestId('inbox-receipt')).toContainText(/Archived \d+ items/);
    await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
    await assertNoOverflow(page);
    await screenshot(page, 'inbox-batch-archived', { scopeToProject: true });
  });

  test('nothing matches', async ({ page }) => {
    await openInbox(page);
    await page.getByRole('textbox', { name: 'Search the inbox' }).fill('zzz-no-such-item');
    await expect(listPane(page).getByText('Nothing matches these filters')).toBeVisible();
    await assertNoOverflow(page);
    await screenshot(page, 'inbox-batch-no-match', { scopeToProject: true });
    await listPane(page).getByRole('button', { name: 'Clear filters' }).click();
    await expect(
      listPane(page).getByText(/^\d+ items$/)
    ).toBeVisible();
  });
});
