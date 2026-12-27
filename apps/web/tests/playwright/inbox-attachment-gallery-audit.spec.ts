/**
 * One gallery per inbox conversation, at 375px and 1280px: an open file pages with the arrow
 * keys (or the buttons) to every other file of the conversation, across the agent's ask, the
 * person's replies, pictures in the text, and turns not loaded yet. The page underneath follows,
 * so closing leaves the reader at the file they got to.
 */
import { expect, type Page, test } from '@playwright/test';

import { assertNoClippedOverflow, assertNoOverflow, screenshot } from './audit-helpers';
import {
  conversation,
  file,
  FILE_CONVERSATION_PAGES,
  FILE_CONVERSATIONS,
  fileState,
  item,
  picture,
  reply,
  response,
  setupInboxFileMocks,
} from './inbox-files-updates-fixtures';
import { INBOX_USER } from './inbox-fixtures';

test.use({ serviceWorkers: 'block' });

const REF = 'ask:gallery';
const LONG = Array.from(
  { length: 14 },
  (_, index) => `Paragraph ${index + 1}: what changed in this round, and why it matters.`
).join('\n\n');
const SENT = {
  uploadId: 'u-mine',
  filename: 'my-sketch.png',
  size: 9000,
  contentType: 'image/png',
};
const OLDER = 'gallery-older';

const GALLERY = item({
  ref: REF,
  title: 'Four branches combined',
  body: LONG,
  links: [file('FWIDE', 'Ask picture'), file('FCSV', 'Ask export')],
});

FILE_CONVERSATIONS[REF] = conversation({
  replies: [{ ...reply('r-new', 'Nice. Show me the rest.', 30), userId: INBOX_USER.user.id }],
  responses: [
    response('c-text', `${LONG}\n\n![In the text](library:FTALL)\n\n${LONG}`, 60),
    response('c-last', LONG, 10, [file('FWIDE', 'Last one'), file('FTALL', 'Last two')]),
  ],
  nextUpdateCursor: OLDER,
  hasMore: true,
});
// An earlier page of the conversation, loaded only when somebody asks for it.
FILE_CONVERSATION_PAGES[OLDER] = conversation({
  replies: [
    { ...reply('r-old', 'Like this sketch', 90), userId: INBOX_USER.user.id, attachments: [SENT] },
  ],
});

async function open(page: Page) {
  const state = fileState();
  state.items = [GALLERY as never, ...state.items];
  await setupInboxFileMocks(page, state);
  await page.route('**/api/projects/*/sessions/*/attachments/*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      body: route.request().method() === 'HEAD' ? '' : picture(900, 600, '#7a4b2a', 'My sketch'),
    })
  );
  await page.route('**/api/projects/*/library/*/comments', (route) =>
    route.fulfill({ json: { comments: [] } })
  );
  await page.goto(`/inbox?${new URLSearchParams({ item: REF, project: 'p-billing' })}`);
  await expect(page.getByRole('link', { name: 'Open Last one' })).toBeVisible();
}

const dialog = (page: Page) => page.getByRole('dialog');

/** Nothing of the open viewer runs off the side, also where a clipping parent would hide it. */
async function assertViewerFits(page: Page) {
  await expect(dialog(page)).toBeVisible();
  await assertNoOverflow(page);
  await assertNoClippedOverflow(page);
}

for (const viewport of [
  { label: 'mobile', width: 375, height: 667, isMobile: true },
  { label: 'desktop', width: 1280, height: 800, isMobile: false },
] as const) {
  test.describe(`Inbox attachment gallery — ${viewport.label}`, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: viewport.isMobile,
      hasTouch: viewport.isMobile,
    });

    test('the left arrow reaches every earlier file and closing shows where', async ({ page }) => {
      await open(page);
      const scroller = page.getByTestId('inbox-item-scroll');
      const last = page.getByRole('link', { name: 'Open Last one' });
      await last.click();
      await expect(dialog(page)).toHaveAccessibleName('desktop-item-with-files.png');
      // Six files: the older page with the sketch was read because a file is open.
      await expect(dialog(page).getByText('5 of 6')).toBeVisible();
      const before = await scroller.evaluate((element) => element.scrollTop);
      await screenshot(page, `gallery-open-${viewport.label}`);

      await page.keyboard.press('ArrowLeft');
      await expect(dialog(page).getByText('4 of 6')).toBeVisible();
      await expect(dialog(page)).toHaveAccessibleName('mobile-end-of-thread.png');

      // From the agent's file to one the person sent: another viewer, the same list.
      await page.keyboard.press('ArrowLeft');
      await expect(dialog(page)).toHaveAccessibleName('my-sketch.png');
      await expect(dialog(page).getByText('3 of 6')).toBeVisible();
      await expect(dialog(page)).toHaveCount(1);
      await assertViewerFits(page);
      await screenshot(page, `gallery-sent-${viewport.label}`);

      await page.keyboard.press('Escape');
      await expect(dialog(page)).toHaveCount(0);
      const sketch = page.getByRole('button', { name: /^Open my-sketch\.png/ });
      await expect(sketch).toBeInViewport({ ratio: 1 });
      await expect(sketch).toBeFocused();
      await expect(last).not.toBeInViewport();
      expect(await scroller.evaluate((element) => element.scrollTop)).toBeLessThan(before);
      await assertNoOverflow(page);
      await screenshot(page, `gallery-landed-${viewport.label}`);
    });

    test('the ends stop, the buttons page, and one Back closes', async ({ page }) => {
      await open(page);
      const url = page.url();
      await page.getByRole('link', { name: 'Open Last two' }).click();
      await expect(dialog(page).getByText('6 of 6')).toBeVisible();
      await assertViewerFits(page);
      await expect(dialog(page).getByRole('button', { name: 'Next attachment' })).toBeDisabled();
      await page.keyboard.press('ArrowRight');
      await expect(dialog(page).getByText('6 of 6')).toBeVisible();

      const previous = dialog(page).getByRole('button', { name: 'Previous attachment' });
      for (const place of [5, 4, 3, 2, 1]) {
        await previous.click();
        await expect(dialog(page).getByText(`${place} of 6`)).toBeVisible();
      }
      await expect(previous).toBeDisabled();
      await page.goBack();
      await expect(dialog(page)).toHaveCount(0);
      expect(page.url()).toBe(url);
      await expect(page.getByRole('link', { name: 'Open Ask picture' })).toBeInViewport();
    });

    test('the arrows still page after a click on the picture, and not while typing', async ({
      page,
    }) => {
      await open(page);
      await page.getByRole('link', { name: 'Open Last one' }).click();
      await expect(dialog(page).getByText('5 of 6')).toBeVisible();
      await dialog(page).getByAltText('desktop-item-with-files.png').click();
      await page.keyboard.press('ArrowLeft');
      await expect(dialog(page).getByText('4 of 6')).toBeVisible();

      await dialog(page).getByRole('button', { name: 'Show comments' }).click();
      // An empty box: nothing is held back for unsent text, the box just keeps its arrow keys.
      const box = dialog(page).getByRole('textbox').first();
      await assertViewerFits(page);
      await box.press('ArrowLeft');
      await box.press('ArrowRight');
      await expect(box).toBeFocused();
      await expect(dialog(page).getByText('4 of 6')).toBeVisible();
    });

    test('a reload keeps the open file, its place and the paging', async ({ page }) => {
      await open(page);
      await page.getByRole('link', { name: 'Open Last two' }).click();
      await expect(dialog(page).getByText('6 of 6')).toBeVisible();
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await expect(dialog(page)).toHaveAccessibleName('mobile-end-of-thread.png');
      await expect(dialog(page).getByText('4 of 6')).toBeVisible();
      await page.reload();
      await expect(dialog(page)).toHaveAccessibleName('mobile-end-of-thread.png');
      // The same picture is in the text and in the last message: whichever card it is found by,
      // the place is one of that file's and the neighbours are its neighbours.
      await expect(dialog(page).getByText(/^(4|6) of 6$/)).toBeVisible();
      await assertViewerFits(page);
      await page.keyboard.press('ArrowLeft');
      await expect(dialog(page)).not.toHaveAccessibleName('mobile-end-of-thread.png');
      await expect(dialog(page).getByText(/^(3|5) of 6$/)).toBeVisible();
    });

    test('a reload keeps the place of a file from an older page', async ({ page }) => {
      await open(page);
      await page.getByRole('link', { name: 'Open Last one' }).click();
      await expect(dialog(page).getByText('5 of 6')).toBeVisible();
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await expect(dialog(page).getByText('3 of 6')).toBeVisible();
      // The item arrives after the viewer is open: its title must not take the focus from it.
      await page.route('**/inbox/**', async (route) => {
        await new Promise((done) => setTimeout(done, 700));
        await route.fallback();
      });
      await page.reload();
      await expect(dialog(page)).toHaveAccessibleName('my-sketch.png');
      await expect(dialog(page).getByText('3 of 6')).toBeVisible();
      await assertViewerFits(page);
      await page.keyboard.press('ArrowRight');
      await expect(dialog(page).getByText('4 of 6')).toBeVisible();
      // A new viewer listens for keys once it has taken the focus, a moment after it is drawn.
      await expect(dialog(page)).toBeFocused();
      await page.keyboard.press('ArrowLeft');
      await expect(dialog(page).getByText('3 of 6')).toBeVisible();
      await expect(dialog(page)).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('button', { name: /^Open my-sketch\.png/ })).toBeFocused();
    });

    test('Enter on a paging button can be pressed again and again', async ({ page }) => {
      await open(page);
      await page.getByRole('link', { name: 'Open Last two' }).click();
      const previous = dialog(page).getByRole('button', { name: 'Previous attachment' });
      await assertViewerFits(page);
      await previous.focus();
      for (const place of [5, 4, 3, 2, 1]) {
        await page.keyboard.press('Enter');
        await expect(dialog(page).getByText(`${place} of 6`)).toBeVisible();
        await expect(previous).toBeFocused();
      }
    });

    test('quick presses each move one file', async ({ page }) => {
      await open(page);
      await page.getByRole('link', { name: 'Open Last two' }).click();
      await expect(dialog(page).getByText('6 of 6')).toBeVisible();
      for (let presses = 0; presses < 4; presses += 1) await page.keyboard.press('ArrowLeft');
      await expect(dialog(page).getByText('2 of 6')).toBeVisible();
      await assertViewerFits(page);
      await page.keyboard.press('Escape');
      await expect(dialog(page)).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'Open Ask export' })).toBeInViewport();
    });

    test('a half-written comment is never paged away', async ({ page }) => {
      await open(page);
      await page.getByRole('link', { name: 'Open Last one' }).click();
      await dialog(page).getByRole('button', { name: 'Show comments' }).click();
      const box = dialog(page).getByRole('textbox').first();
      await box.fill('Not posted yet');

      const notice = dialog(page).getByText('Post or clear your comment first');
      await dialog(page).getByRole('button', { name: 'Previous attachment' }).click();
      await expect(notice).toBeVisible();
      await expect(box).toBeFocused();
      await expect(box).toHaveValue('Not posted yet');
      await expect(dialog(page).getByText('5 of 6')).toBeVisible();
      await assertViewerFits(page);
      await screenshot(page, `gallery-unsent-${viewport.label}`);

      // The arrow keys too, once focus has left the box.
      await dialog(page).focus();
      await page.keyboard.press('ArrowLeft');
      await expect(notice).toBeVisible();
      await expect(box).toBeFocused();
      await expect(dialog(page).getByText('5 of 6')).toBeVisible();

      await box.fill('');
      await expect(notice).toBeHidden();
      await dialog(page).getByRole('button', { name: 'Previous attachment' }).click();
      await expect(dialog(page).getByText('4 of 6')).toBeVisible();
    });

    test('a file the person sent opens in the same window as the agent’s', async ({ page }) => {
      await open(page);
      await page.getByRole('link', { name: 'Open Last one' }).click();
      await expect(dialog(page).getByText('5 of 6')).toBeVisible();
      const agents = await dialog(page).boundingBox();
      const next = dialog(page).getByRole('button', { name: 'Next attachment' });
      const agentsNext = await next.boundingBox();
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await expect(dialog(page)).toHaveAccessibleName('my-sketch.png');
      await expect(dialog(page).getByAltText('my-sketch.png')).toBeVisible();
      await assertViewerFits(page);
      await expect.poll(() => dialog(page).boundingBox()).toEqual(agents);
      // The buttons stay under the pointer or thumb while paging across both kinds.
      await expect.poll(() => next.boundingBox()).toEqual(agentsNext);
      await expect(
        dialog(page).getByRole('link', { name: 'Download my-sketch.png' })
      ).toBeVisible();
    });

    test('closing without paging leaves the page where it was', async ({ page }) => {
      await open(page);
      const link = page.getByRole('link', { name: 'Open Last one' });
      await link.click();
      await expect(dialog(page).getByText('5 of 6')).toBeVisible();
      await assertViewerFits(page);
      const top = (await link.boundingBox())!.y;
      await dialog(page).getByRole('button', { name: 'Close preview' }).click();
      await expect(dialog(page)).toHaveCount(0);
      expect(Math.abs((await link.boundingBox())!.y - top)).toBeLessThanOrEqual(2);
      await expect(link).not.toHaveAttribute('data-gallery-landed');
    });
  });
}
