/**
 * Inbox v2 slice 1 visual audit at 375px and 1280px: file cards on the ask, on a response and on
 * an update note; the update note itself; where an item opens after a reply; long names, missing
 * and unreadable files, pictures of every shape, many links, many edits; both themes.
 */
import { expect, type Page, test } from '@playwright/test';

import { assertNoClippedOverflow, assertNoOverflow, screenshot, seedTheme } from './audit-helpers';
import { fileState, setupInboxFileMocks } from './inbox-files-updates-fixtures';

// The service worker would answer a file's preview read itself, past the route mocks.
test.use({ serviceWorkers: 'block' });

async function openItem(page: Page, ref: string) {
  await setupInboxFileMocks(page, fileState());
  await page.goto(`/inbox?${new URLSearchParams({ item: ref, project: 'p-billing' }).toString()}`);
  await expect(page.getByTestId('inbox-conversation')).toBeVisible();
}

async function check(page: Page, name: string) {
  await assertNoOverflow(page);
  await assertNoClippedOverflow(page);
  await screenshot(page, name);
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
      await expect(note).toBeInViewport();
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
      await expect(ask.getByTestId('inbox-file-card-unavailable')).toContainText(
        'No longer in the library'
      );
      await expect(ask.getByRole('link', { name: 'Open Unreadable' })).toBeVisible();
      await expect(ask.getByTestId('inbox-file-card')).toHaveCount(6);
      const note = page.getByTestId('inbox-update').first();
      await expect(note).toContainText(
        'Changed the title and the text. Added 2 files and 1 link. Removed 3 links.'
      );
      await expect(page.getByTestId('inbox-update').last()).toContainText(
        'Nothing you can see changed.'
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

    test('many edits: only the recent ones, said plainly, controls on the newest', async ({
      page,
    }) => {
      await openItem(page, 'ask:many-updates');
      await expect(page.getByTestId('inbox-update')).toHaveCount(32);
      await expect(page.getByTestId('inbox-updates-truncated')).toContainText(
        'Only its most recent edits are shown.'
      );
      await expect(page.getByTestId('inbox-answer-controls')).toHaveCount(1);
      const newest = page.getByTestId('inbox-update').last();
      await expect(newest.getByRole('button', { name: 'Looks good' })).toBeVisible();
      // Nobody has replied: the item opens at the newest agent turn.
      await expect(newest).toBeInViewport();
      await check(page, `inbox-files-many-updates-${viewport.label}`);
    });
  });
}
