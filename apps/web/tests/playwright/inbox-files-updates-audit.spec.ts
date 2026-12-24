/**
 * Inbox v2 slice 1 visual audit at 375px and 1280px: file cards on the ask, on a response and on
 * an update note; the update note itself; where an item opens after a reply, also while the
 * files above it are still loading; long names, missing, refused and unreadable files, pictures
 * of every shape, many links, many edits; both themes; and a 320px phone.
 */
import { expect, type Locator, type Page, test } from '@playwright/test';

import { assertNoClippedOverflow, assertNoOverflow, screenshot, seedTheme } from './audit-helpers';
import { fileState, setupInboxFileMocks } from './inbox-files-updates-fixtures';

// The service worker would answer a file's preview read itself, past the route mocks.
test.use({ serviceWorkers: 'block' });

async function openItem(page: Page, ref: string, options: { libraryDelayMs?: number } = {}) {
  await setupInboxFileMocks(page, fileState(), options);
  await page.goto(`/inbox?${new URLSearchParams({ item: ref, project: 'p-billing' }).toString()}`);
  await expect(page.getByTestId('inbox-conversation')).toBeVisible();
}

async function check(page: Page, name: string) {
  await assertNoOverflow(page);
  await assertNoClippedOverflow(page);
  await screenshot(page, name);
}

/**
 * The item is open at `turn`: its top is at the top of the item's scroller, or the scroller is
 * at its end because what follows the turn is shorter than the screen (the turn then starts
 * lower down, never above the top). Measured, because "in the viewport" is also true of a turn
 * that has drifted halfway down.
 */
async function expectOpenedAt(page: Page, turn: Locator) {
  await expect
    .poll(async () => {
      const scroller = page.getByTestId('inbox-item-scroll');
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

/** Every card and note stays inside the conversation column (nothing pushed sideways). */
async function expectInsideThread(page: Page, testId: string) {
  const thread = (await page.getByTestId('inbox-conversation').boundingBox())!;
  for (const element of await page.getByTestId(testId).all()) {
    const box = (await element.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(thread.x - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(thread.x + thread.width + 1);
  }
}

for (const viewport of [
  { label: 'mobile', width: 375, height: 667, isMobile: true },
  { label: 'desktop', width: 1280, height: 800, isMobile: false },
] as const) {
  test.describe(`Inbox files and updates — ${viewport.label}`, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: viewport.isMobile,
      hasTouch: viewport.isMobile,
    });

    test('the 24 December thread: the update note and the response carry the files', async ({
      page,
    }) => {
      await openItem(page, 'ask:dec24');
      const note = page.getByTestId('inbox-update');
      await expect(note).toContainText(
        'The agent updated this item. Changed the text. Added 2 files.'
      );
      await expect(note).toContainText('Added the PDF and the walkthrough you asked for.');
      await expect(note.getByTestId('inbox-file-card')).toHaveCount(2);
      // The item opens at the first thing the agent did since the reader's reply.
      await expectOpenedAt(page, note);
      const latest = page.getByTestId('inbox-response').last();
      await expect(latest.getByTestId('inbox-file-card')).toHaveCount(2);
      await expect(latest.getByRole('img', { name: 'Desktop item' })).toBeVisible();
      await expect(latest.getByRole('link', { name: /Slice 1/ })).toBeVisible();
      // One set of controls, on the newest agent turn.
      await expect(page.getByTestId('inbox-answer-controls')).toHaveCount(1);
      await expect(latest.getByRole('button', { name: 'Looks good' })).toBeVisible();
      // The ask's own files are cards too, with the file's real name under the agent's label.
      const ask = page.getByTestId('inbox-ask');
      await expect(ask.getByRole('link', { name: 'Open Proposal (PDF)' })).toContainText(
        'inbox-v2-proposal.pdf'
      );
      await expectInsideThread(page, 'inbox-file-card');
      await check(page, `inbox-files-dec24-opened-${viewport.label}`);
      await ask.scrollIntoViewIfNeeded();
      await check(page, `inbox-files-dec24-ask-${viewport.label}`);
      await latest.getByRole('button', { name: 'Looks good' }).scrollIntoViewIfNeeded();
      await check(page, `inbox-files-dec24-latest-${viewport.label}`);
    });

    test('a file card opens the file over the inbox', async ({ page }) => {
      await openItem(page, 'ask:dec24');
      await page
        .getByTestId('inbox-update')
        .getByRole('link', { name: 'Open Proposal (PDF)' })
        .click();
      await expect(page.getByRole('dialog', { name: 'inbox-v2-proposal.pdf' })).toBeVisible();
      await screenshot(page, `inbox-files-preview-${viewport.label}`);
    });

    test('stays at the opening turn while the pictures above it load late', async ({ page }) => {
      await openItem(page, 'ask:late-pictures', { libraryDelayMs: 900 });
      const opening = page.getByTestId('inbox-response').first();
      await expect(opening).toContainText('The phone rendering');
      // Both pictures arrive after the item opened and make the ask several hundred pixels taller.
      const ask = page.getByTestId('inbox-ask');
      await expect(ask.getByRole('img', { name: 'Desktop rendering' })).toHaveJSProperty(
        'complete',
        true
      );
      await expect(ask.getByRole('img', { name: 'Phone rendering' })).toHaveJSProperty(
        'complete',
        true
      );
      await expect
        .poll(() =>
          ask
            .getByRole('img', { name: 'Phone rendering' })
            .evaluate((image) => (image as HTMLImageElement).naturalHeight)
        )
        .toBeGreaterThan(0);
      // The scroller really is scrolled (the ask is above the fold), and the turn is at its top.
      expect(
        await page.getByTestId('inbox-item-scroll').evaluate((element) => element.scrollTop)
      ).toBeGreaterThan(100);
      await expectOpenedAt(page, opening);
      await check(page, `inbox-files-late-pictures-${viewport.label}`);
    });

    test('light theme: the note, the cards and the controls', async ({ page }) => {
      await seedTheme(page, 'light');
      await openItem(page, 'ask:dec24');
      await expect(page.getByTestId('inbox-update').getByTestId('inbox-file-card')).toHaveCount(2);
      await expect(
        page.getByTestId('inbox-response').last().getByRole('img', { name: 'Desktop item' })
      ).toBeVisible();
      await check(page, `inbox-files-dec24-light-${viewport.label}`);
    });

    test('long names, missing and unreadable files, many links', async ({ page }) => {
      await openItem(page, 'ask:stress');
      const ask = page.getByTestId('inbox-ask');
      // A file that is gone says so; one whose facts cannot be read stays a link.
      await expect(ask.getByTestId('inbox-file-card-unavailable').first()).toContainText(
        'No longer in the library'
      );
      await expect(ask.getByRole('link', { name: 'Open Unreadable' })).toBeVisible();
      // One that is not this reader's to see says that, not that it was deleted.
      await expect(ask.getByTestId('inbox-file-card-unavailable')).toHaveCount(2);
      await expect(ask.getByTestId('inbox-file-card-unavailable').last()).toContainText(
        'Not available to you'
      );
      await expect(ask.getByTestId('inbox-file-card')).toHaveCount(6);
      // A long name runs to a second line instead of being cut at the first.
      const longName = ask.getByTestId('inbox-file-card').first().locator('[title]').first();
      const lines = await longName.evaluate(
        (element) =>
          element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)
      );
      expect(Math.round(lines)).toBe(2);
      const note = page.getByTestId('inbox-update').first();
      await expect(note).toContainText(
        'Changed the title and the text. Added 2 files and 1 link. Removed 3 links.'
      );
      await expect(page.getByTestId('inbox-update').last()).toContainText(
        'No change to its title, text or links.'
      );
      for (const id of ['inbox-file-card', 'inbox-file-card-unavailable', 'inbox-update'])
        await expectInsideThread(page, id);
      await ask.scrollIntoViewIfNeeded();
      await check(page, `inbox-files-stress-ask-${viewport.label}`);
      await page.getByTestId('inbox-response').last().scrollIntoViewIfNeeded();
      await check(page, `inbox-files-stress-response-${viewport.label}`);
      await page.getByTestId('inbox-update').last().scrollIntoViewIfNeeded();
      await check(page, `inbox-files-stress-updates-${viewport.label}`);
    });

    test('light theme: long names, missing and refused files', async ({ page }) => {
      await seedTheme(page, 'light');
      await openItem(page, 'ask:stress');
      const ask = page.getByTestId('inbox-ask');
      await expect(ask.getByTestId('inbox-file-card-unavailable')).toHaveCount(2);
      await expect(ask.getByTestId('inbox-file-card')).toHaveCount(6);
      await ask.scrollIntoViewIfNeeded();
      await check(page, `inbox-files-stress-ask-light-${viewport.label}`);
      await page.getByTestId('inbox-update').first().scrollIntoViewIfNeeded();
      await check(page, `inbox-files-stress-updates-light-${viewport.label}`);
    });

    test('many edits: the recent ones first, the older ones on request, controls on the newest', async ({
      page,
    }) => {
      await openItem(page, 'ask:many-updates');
      await expect(page.getByTestId('inbox-update')).toHaveCount(20);
      await expect(page.getByTestId('inbox-answer-controls')).toHaveCount(1);
      const newest = page.getByTestId('inbox-update').last();
      await expect(newest.getByRole('button', { name: 'Looks good' })).toBeVisible();
      // Nobody has replied: the item opens at the newest agent turn.
      await expectOpenedAt(page, newest);
      // The older edits are one request away, and then there is nothing more to ask for.
      const more = page.getByRole('button', { name: 'Show more of the conversation' });
      await more.scrollIntoViewIfNeeded();
      await more.click();
      await expect(page.getByTestId('inbox-update')).toHaveCount(32);
      await expect(page.getByTestId('inbox-update').first()).toContainText('Edit 1:');
      await expect(more).toHaveCount(0);
      await expect(page.getByTestId('inbox-answer-controls')).toHaveCount(1);
      await check(page, `inbox-files-many-updates-${viewport.label}`);
    });
  });
}

test.describe('Inbox files and updates — small phone (320px)', () => {
  test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });

  test('nothing is pushed sideways by long names, cards or notes', async ({ page }) => {
    await openItem(page, 'ask:stress');
    const ask = page.getByTestId('inbox-ask');
    await expect(ask.getByTestId('inbox-file-card')).toHaveCount(6);
    for (const id of ['inbox-file-card', 'inbox-file-card-unavailable', 'inbox-update'])
      await expectInsideThread(page, id);
    await ask.scrollIntoViewIfNeeded();
    await check(page, 'inbox-files-stress-ask-320');
    await page.getByTestId('inbox-update').first().scrollIntoViewIfNeeded();
    await check(page, 'inbox-files-stress-updates-320');
  });

  test('the 24 December thread opens at the update note', async ({ page }) => {
    await openItem(page, 'ask:dec24');
    const note = page.getByTestId('inbox-update');
    await expect(note.getByTestId('inbox-file-card')).toHaveCount(2);
    await expectOpenedAt(page, note);
    await check(page, 'inbox-files-dec24-opened-320');
  });
});
