/**
 * Inbox v2 slice 2 visual audit at 375px and 1280px: the paperclip and its count, "Files in this
 * item" as a sheet on a phone and a panel on desktop, with many files, long names, missing and
 * refused files; showing the message a file came from; the "New since your reply" line; the
 * "With the agent" line; the file count on list rows; both themes; and a 320px phone.
 */
import { expect, type Page, test } from '@playwright/test';

import {
  assertNoClippedOverflow,
  assertNoOverflow,
  assertNoScrollingGlassPanes,
  screenshot,
  seedTheme,
} from './audit-helpers';
import { fileState, setupInboxFileMocks } from './inbox-files-updates-fixtures';

// The service worker would answer a file's preview read itself, past the route mocks.
test.use({ serviceWorkers: 'block' });

async function openItem(page: Page, ref: string, filter?: string) {
  await setupInboxFileMocks(page, fileState());
  const query = new URLSearchParams({ item: ref, project: 'p-billing' });
  if (filter) query.set('filter', filter);
  await page.goto(`/inbox?${query.toString()}`);
  await expect(page.getByTestId('inbox-conversation')).toBeVisible();
}

async function check(page: Page, name: string) {
  await assertNoOverflow(page);
  await assertNoClippedOverflow(page);
  await assertNoScrollingGlassPanes(page);
  await screenshot(page, name);
}

async function openFiles(page: Page) {
  await page.getByTestId('inbox-files-button').click();
  const panel = page.getByTestId('inbox-files-panel');
  await expect(panel).toBeVisible();
  return panel;
}

/** The panel and everything in it is on screen: nothing wider than the panel, nothing off it. */
async function expectPanelFits(page: Page) {
  const viewport = page.viewportSize()!;
  const panel = page.getByTestId('inbox-files-panel');
  const box = (await panel.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
  const sideways = await panel.evaluate((root) =>
    [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))]
      .filter((element) => element.scrollWidth > element.clientWidth + 1)
      .filter((element) => getComputedStyle(element).overflowX !== 'visible')
      .map((element) => element.className.toString().slice(0, 80))
  );
  // A name cut with an ellipsis clips by design; nothing else may hold content wider than itself.
  expect(
    await panel.evaluate(
      (root) =>
        Array.from(root.querySelectorAll<HTMLElement>('*')).filter((element) => {
          const rect = element.getBoundingClientRect();
          const frame = root.getBoundingClientRect();
          return rect.width > 0 && (rect.left < frame.left - 1 || rect.right > frame.right + 1);
        }).length
    ),
    `elements outside the panel; clipping containers: ${sideways.join(' | ')}`
  ).toBe(0);
}

/** `turn` starts at the top of the item's scroller, or the scroller is at its end. */
async function expectShownAt(page: Page, entryKey: string) {
  await expect
    .poll(async () => {
      const scroller = page.getByTestId('inbox-item-scroll');
      const turn = page.locator(`[data-entry-key="${entryKey}"]`);
      const [top, turnTop, atEnd] = await Promise.all([
        scroller.evaluate((element) => element.getBoundingClientRect().top),
        // The "New since your reply" line comes into view with the turn it sits above.
        turn.evaluate((element) => {
          const before = element.previousElementSibling;
          return (before?.hasAttribute('data-new-since') ? before : element).getBoundingClientRect()
            .top;
        }),
        scroller.evaluate(
          (element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2
        ),
      ]);
      return atEnd ? turnTop >= top - 24 : Math.abs(turnTop - top) <= 24;
    })
    .toBe(true);
}

for (const viewport of [
  { label: 'mobile', width: 375, height: 667, isMobile: true },
  { label: 'desktop', width: 1280, height: 800, isMobile: false },
] as const) {
  test.describe(`Inbox files in reach — ${viewport.label}`, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: viewport.isMobile,
      hasTouch: viewport.isMobile,
    });

    test('the paperclip counts the item’s files and opens them, newest first', async ({ page }) => {
      await openItem(page, 'ask:dec24');
      const button = page.getByTestId('inbox-files-button');
      await expect(button).toHaveAccessibleName('Files in this item, 4');
      await expect(button).toBeEnabled();
      // A real target for a thumb.
      const target = (await button.boundingBox())!;
      expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44);
      // What is new since the reader's reply starts under its own line.
      await expect(page.getByTestId('inbox-new-since')).toHaveCount(1);
      await expect(page.getByTestId('inbox-new-since')).toContainText('New since your reply');
      await check(page, `inbox-files-reach-item-${viewport.label}`);

      const panel = await openFiles(page);
      const rows = panel.getByTestId('inbox-files-row');
      await expect(rows).toHaveCount(4);
      await expect(rows.nth(0)).toContainText('In a response');
      await expect(rows.nth(2)).toContainText('Added by an edit');
      await expect(rows.nth(2)).toContainText('inbox-v2-proposal.pdf');
      await expect(panel.getByTestId('inbox-files-truncated')).toHaveCount(0);
      await expectPanelFits(page);
      // A sheet across the bottom on a phone, a panel at the right edge on desktop.
      const box = (await panel.boundingBox())!;
      if (viewport.isMobile) {
        expect(box.width).toBeGreaterThanOrEqual(viewport.width - 1);
        expect(Math.round(box.y + box.height)).toBe(viewport.height);
      } else {
        expect(Math.round(box.width)).toBe(400);
        expect(box.x + box.width).toBeGreaterThan(viewport.width - 24);
      }
      for (const jump of await panel.getByRole('button', { name: /in the conversation$/ }).all()) {
        const size = (await jump.boundingBox())!;
        expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(44);
      }
      await check(page, `inbox-files-reach-panel-${viewport.label}`);

      // Escape closes it and the paperclip has focus again.
      await page.keyboard.press('Escape');
      await expect(panel).toHaveCount(0);
      await expect(button).toBeFocused();
    });

    test('the arrow shows the message a file came from', async ({ page }) => {
      await openItem(page, 'ask:dec24');
      const panel = await openFiles(page);
      await panel
        .getByRole('button', { name: 'Show End of the thread in the conversation' })
        .click();
      await expect(panel).toHaveCount(0);
      const turn = page.locator('[data-entry-key="response:c-1"]');
      await expect(turn).toHaveAttribute('data-jump-highlight', 'true');
      await expectShownAt(page, 'response:c-1');
      await check(page, `inbox-files-reach-jump-response-${viewport.label}`);
      // The mark is for a moment only.
      await expect(turn).not.toHaveAttribute('data-jump-highlight', 'true', { timeout: 6_000 });

      // A file the request carries, shown where the agent added it.
      await (
        await openFiles(page)
      )
        .getByRole('button', { name: 'Show Proposal (PDF) in the conversation' })
        .click();
      await expect(page.locator('[data-entry-key="update:u-1"]')).toHaveAttribute(
        'data-jump-highlight',
        'true'
      );
      await expectShownAt(page, 'update:u-1');
      await check(page, `inbox-files-reach-jump-update-${viewport.label}`);
    });

    test('a file opens from the list, over the conversation', async ({ page }) => {
      await openItem(page, 'ask:dec24');
      const panel = await openFiles(page);
      await panel.getByRole('link', { name: 'Open Proposal (PDF)' }).click();
      await expect(panel).toHaveCount(0);
      await expect(page.getByRole('dialog', { name: 'inbox-v2-proposal.pdf' })).toBeVisible();
      await screenshot(page, `inbox-files-reach-preview-${viewport.label}`);
    });

    test('many files, long names, missing and refused ones: the list scrolls inside the panel', async ({
      page,
    }) => {
      await openItem(page, 'ask:many-files');
      const button = page.getByTestId('inbox-files-button');
      await expect(button).toHaveAccessibleName('Files in this item, 37+');
      const panel = await openFiles(page);
      await expect(panel.getByTestId('inbox-files-row')).toHaveCount(37);
      await expect(panel.getByTestId('inbox-files-count')).toHaveText('37+');
      await expect(panel.getByTestId('inbox-files-truncated')).toBeVisible();
      // The heading and the note stay put; the rows scroll between them.
      const list = panel.getByRole('list');
      expect(
        await list.evaluate((element) => element.scrollHeight > element.clientHeight + 100)
      ).toBe(true);
      await expectPanelFits(page);
      await check(page, `inbox-files-reach-many-top-${viewport.label}`);
      // The request's own files are the oldest: a deleted one and a refused one say so.
      await expect(panel.getByTestId('inbox-file-card-unavailable')).toHaveCount(2);
      await list.evaluate((element) => element.scrollTo(0, element.scrollHeight));
      await expect(panel.getByTestId('inbox-file-card-unavailable').first()).toBeInViewport();
      await expect(panel.getByRole('heading', { name: /Files in this item/ })).toBeInViewport();
      await expect(panel.getByTestId('inbox-files-truncated')).toBeInViewport();
      await expectPanelFits(page);
      await check(page, `inbox-files-reach-many-end-${viewport.label}`);
    });

    test('light theme: the list of files, the reply line and a marked turn', async ({ page }) => {
      await seedTheme(page, 'light');
      await openItem(page, 'ask:many-files');
      const panel = await openFiles(page);
      await expect(panel.getByTestId('inbox-files-row')).toHaveCount(37);
      await expectPanelFits(page);
      await check(page, `inbox-files-reach-many-light-${viewport.label}`);
      await panel
        .getByRole('button', { name: /in the conversation$/ })
        .first()
        .click();
      await expect(page.locator('[data-jump-highlight]')).toHaveCount(1);
      await expect(page.getByTestId('inbox-new-since')).toHaveCount(1);
      await check(page, `inbox-files-reach-jump-light-${viewport.label}`);
    });

    test('an item with the agent says so at the end of its conversation', async ({ page }) => {
      await openItem(page, 'ask:with-agent', 'archived');
      const status = page.getByTestId('inbox-thread-status');
      await expect(status).toHaveText('With the agent. It has not responded yet.');
      await status.scrollIntoViewIfNeeded();
      await expect(status).toBeInViewport();
      // The agent has done nothing since the reply: no line for it.
      await expect(page.getByTestId('inbox-new-since')).toHaveCount(0);
      await expect(page.getByTestId('inbox-reply').last()).toContainText('The spreadsheet.');
      await check(page, `inbox-files-reach-with-agent-${viewport.label}`);
    });

    test('list rows say how many files an item has', async ({ page }) => {
      await setupInboxFileMocks(page, fileState());
      // On a phone the list is the page; on desktop it sits beside the first item.
      await page.goto('/inbox?project=p-billing');
      const rows = page.getByTestId('inbox-row');
      await expect(rows.filter({ hasText: 'Review the Inbox v2 proposal' })).toContainText(
        '4 files'
      );
      await expect(rows.filter({ hasText: 'Everything from the design review' })).toContainText(
        '37+ files'
      );
      await expect(rows.filter({ hasText: 'An item the agent keeps editing' })).toContainText(
        /1 file(?!s)/
      );
      await check(page, `inbox-files-reach-rows-${viewport.label}`);
    });
  });
}

test.describe('Inbox files in reach — small phone (320px)', () => {
  test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });

  test('the sheet of files fits, with long names and unavailable files', async ({ page }) => {
    await openItem(page, 'ask:many-files');
    const panel = await openFiles(page);
    await expect(panel.getByTestId('inbox-files-row')).toHaveCount(37);
    await expectPanelFits(page);
    await check(page, 'inbox-files-reach-many-320');
    await panel.getByTestId('inbox-file-card-unavailable').first().scrollIntoViewIfNeeded();
    await expect(panel.getByTestId('inbox-file-card-unavailable').first()).toBeInViewport();
    await expectPanelFits(page);
    await check(page, 'inbox-files-reach-many-end-320');
  });

  test('the top bar keeps every control with the paperclip in it', async ({ page }) => {
    await openItem(page, 'ask:dec24');
    await expect(page.getByTestId('inbox-files-button')).toBeVisible();
    for (const name of ['Back to inbox', 'Previous item', 'Next item', 'Open chat'])
      await expect(page.getByRole('button', { name })).toBeVisible();
    await check(page, 'inbox-files-reach-item-320');
  });
});
