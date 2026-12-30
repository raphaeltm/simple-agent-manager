/**
 * Inbox v2 slice 3 visual audit at 375px and 1280px: a file shows as what it is. Pictures and
 * videos as pictures, neighbours in a grid, a PDF with its first page drawn in the browser, and
 * Library pictures placed in the text. Each claim is measured in the page, not read off the DOM:
 * a grid by its coordinates, a cover and a frame by their decoded pixels, "nothing loads until
 * it is on screen" and "nothing loads from another site" by the requests the page made.
 */
import { expect, type Locator, type Page, test } from '@playwright/test';

import { assertNoClippedOverflow, assertNoOverflow, screenshot, seedTheme } from './audit-helpers';
import { WEBM_CLIP_SECONDS } from './fixtures/file-card-media';
import { openFileCardItem, TRACKER_HOST, watchRequests } from './inbox-file-card-fixtures';

// The service worker would answer a file's preview read itself, past the route mocks.
test.use({ serviceWorkers: 'block' });

async function check(page: Page, name: string) {
  await assertNoOverflow(page);
  await assertNoClippedOverflow(page);
  await screenshot(page, name);
}

const box = async (locator: Locator) => (await locator.boundingBox())!;

/**
 * Scrolls up to something above where the item opened, the way a reader does: a key press
 * first. An opened item holds its opening turn in place while pictures above it load, until
 * the reader touches the page (`holdOpeningTurn`); a scripted scroll alone is not a touch, and
 * the hold would take the page back.
 */
async function readerScrollsTo(page: Page, locator: Locator) {
  // Navigation can finish before the SPA mounts its opening-turn scroll hold.
  await expect(locator).toBeVisible();
  await page.keyboard.press('Shift');
  await locator.scrollIntoViewIfNeeded();
}

type Rect = { x: number; y: number; width: number; height: number };

/** Several elements measured in one pass, so a scroll between two reads cannot skew them. */
async function boxesAtOnce(page: Page, locators: Locator[]): Promise<Rect[]> {
  const handles = await Promise.all(locators.map((locator) => locator.elementHandle()));
  return page.evaluate(
    (elements) =>
      elements.map((element) => {
        const rect = element!.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }),
    handles
  );
}

/** The element is inside the conversation column: nothing pushed it sideways. */
async function expectInsideThread(page: Page, locator: Locator) {
  const thread = await box(page.getByTestId('inbox-conversation'));
  for (const element of await locator.all()) {
    const rect = await box(element);
    expect(rect.x).toBeGreaterThanOrEqual(thread.x - 1);
    expect(rect.x + rect.width).toBeLessThanOrEqual(thread.x + thread.width + 1);
  }
}

/** A picture that really decoded, not an element that merely exists. */
const expectDrawn = (image: Locator) =>
  expect
    .poll(() => image.evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);

/** A video that has a frame to show. */
const expectFrame = (video: Locator) =>
  expect.poll(() => video.evaluate((el) => (el as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);

for (const viewport of [
  { label: 'mobile', width: 375, height: 667, isMobile: true },
  { label: 'desktop', width: 1280, height: 800, isMobile: false },
] as const) {
  test.describe(`Inbox file cards — ${viewport.label}`, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: viewport.isMobile,
      hasTouch: viewport.isMobile,
    });

    test('every kind of file on one item: cover, frame, grid, card', async ({ page }) => {
      await openFileCardItem(page, 'ask:media');
      const ask = page.getByTestId('inbox-ask');

      // The PDF: its first page, drawn in the browser, and how many pages it has.
      // The item opens at the agent's response, below; the reader scrolls up to the ask.
      const pdf = ask.getByRole('link', { name: 'Open The proposal' });
      await readerScrollsTo(page, pdf);
      await expectDrawn(pdf.getByTestId('file-pdf-cover'));
      await expect(pdf.getByTestId('file-facts')).toHaveText('PDF · 3 pages · 2.4 MB');
      const cover = await box(pdf.getByTestId('file-pdf-cover'));
      // A page, taller than wide.
      expect(cover.height).toBeGreaterThan(cover.width);

      // The video and the two pictures follow one another: they share the two columns.
      const grid = ask.getByTestId('inbox-file-list');
      const tiles = grid.getByTestId('inbox-file-cell').getByTestId('inbox-file-tile');
      await expect(tiles).toHaveCount(3);
      await tiles.nth(2).scrollIntoViewIfNeeded();
      const [first, second, third] = await Promise.all([0, 1, 2].map((i) => box(tiles.nth(i))));
      expect(Math.abs(first!.y - second!.y)).toBeLessThanOrEqual(1);
      expect(second!.x).toBeGreaterThan(first!.x + first!.width - 1);
      expect(Math.abs(first!.width - second!.width)).toBeLessThanOrEqual(1);
      // The third wraps under the first.
      expect(third!.y).toBeGreaterThan(first!.y + first!.height - 1);
      expect(Math.abs(third!.x - first!.x)).toBeLessThanOrEqual(1);

      const video = grid.getByTestId('file-video-frame');
      await expectFrame(video);
      await expect(grid.getByTestId('file-video-length')).toHaveText(`0:0${WEBM_CLIP_SECONDS}`);
      // A frame, never a player: paused, silent, without controls.
      expect(
        await video.evaluate((el) => {
          const v = el as HTMLVideoElement;
          return { paused: v.paused, muted: v.muted, controls: v.controls };
        })
      ).toEqual({ paused: true, muted: true, controls: false });
      await expectDrawn(grid.getByRole('img', { name: 'Desktop' }));
      await expectDrawn(grid.getByRole('img', { name: 'Phone' }));

      // Tapping the frame opens the existing preview, which is where the video plays.
      await tiles.nth(0).click();
      const player = page.getByRole('dialog', { name: 'walkthrough.webm' }).locator('video');
      await expect(player).toHaveAttribute('controls', '');
      await expectFrame(player);
      await player.evaluate((el) => (el as HTMLVideoElement).play());
      await expect
        .poll(() => player.evaluate((el) => (el as HTMLVideoElement).currentTime))
        .toBeGreaterThan(0);
      await page.getByRole('button', { name: 'Close preview' }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);

      // A type that cannot be drawn stays a card.
      await expect(ask.getByRole('link', { name: 'Open Raw numbers' })).toContainText(
        'CSV · 3.8 MB'
      );

      await expectInsideThread(page, ask.getByTestId('inbox-file-tile'));
      await expectInsideThread(page, ask.getByTestId('inbox-file-card'));
      await pdf.scrollIntoViewIfNeeded();
      await check(page, `inbox-file-card-media-ask-${viewport.label}`);

      // A picture alone keeps its own shape and is not stretched across the column.
      const response = page.getByTestId('inbox-response').last();
      await response.scrollIntoViewIfNeeded();
      const alone = response.getByTestId('inbox-file-tile');
      await expectDrawn(alone.getByRole('img', { name: 'The chart' }));
      const aloneBox = await box(alone);
      expect(aloneBox.height).toBeLessThanOrEqual(212);
      expect(Math.abs(aloneBox.width - aloneBox.height)).toBeLessThanOrEqual(4);
      await expect(response.getByRole('link', { name: 'Open Summary' })).toContainText(
        'PDF · 1 page · 47 KB'
      );
      await check(page, `inbox-file-card-media-response-${viewport.label}`);
    });

    test('a picture in the text shows in place; one from another site is never loaded', async ({
      page,
    }) => {
      const requests = watchRequests(page);
      await openFileCardItem(page, 'ask:media');
      const ask = page.getByTestId('inbox-ask');

      const embed = ask.getByTestId('markdown-embed-tile');
      await expect(embed).toHaveAccessibleName('Open The failure, on a phone');
      await readerScrollsTo(page, embed);
      await expectDrawn(embed.getByRole('img'));
      // Between the paragraphs, with its caption under it.
      const [before, after, tile, caption] = (await boxesAtOnce(page, [
        ask.getByText('This is what you saw on 24 December:'),
        ask.getByText(/^The proposal fixes it in five slices/),
        embed,
        ask.locator('figcaption', { hasText: 'The failure, on a phone' }),
      ])) as [Rect, Rect, Rect, Rect];
      expect(tile.y).toBeGreaterThanOrEqual(before.y + before.height - 1);
      expect(caption.y).toBeGreaterThanOrEqual(tile.y + tile.height - 1);
      expect(after.y).toBeGreaterThanOrEqual(caption.y + caption.height - 1);
      // A tall phone screenshot is capped, not shown at 1400px, and keeps its own shape
      // instead of being stretched across the column.
      expect(tile.height).toBeLessThanOrEqual(212);
      expect(tile.width).toBeLessThan(tile.height);

      // The other site's image is a link the reader may follow, and nothing was asked of it.
      const link = ask.getByRole('link', { name: 'a status badge' });
      await expect(link).toHaveAttribute('href', `https://${TRACKER_HOST}/badge.png?reader=1`);
      await expect(link).toHaveAttribute('target', '_blank');
      expect(requests.to(TRACKER_HOST)).toEqual([]);

      // The picture opens over the inbox, and closing it returns to the item.
      await embed.click();
      const dialog = page.getByRole('dialog', { name: 'mobile-end-of-thread.png' });
      await expect(dialog).toBeVisible();
      await screenshot(page, `inbox-file-card-embed-preview-${viewport.label}`);
      await dialog.getByRole('button', { name: 'Close preview' }).click();
      await expect(dialog).toBeHidden();
      await expect(embed).toBeVisible();
      expect(requests.to(TRACKER_HOST)).toEqual([]);
    });

    test('pictures in a response: a pair in a grid, a video, a document, missing files', async ({
      page,
    }) => {
      await openFileCardItem(page, 'ask:embeds');
      const response = page.getByTestId('inbox-response').last();

      // Two alone in one paragraph share a grid: side by side, same size.
      const pair = response.getByTestId('markdown-embeds').first();
      const tiles = pair.getByTestId('markdown-embed-tile');
      await expect(tiles).toHaveCount(2);
      await expectDrawn(tiles.nth(0).getByRole('img'));
      await expectDrawn(tiles.nth(1).getByRole('img'));
      const [left, right] = await Promise.all([box(tiles.nth(0)), box(tiles.nth(1))]);
      expect(Math.abs(left.y - right.y)).toBeLessThanOrEqual(1);
      expect(right.x).toBeGreaterThan(left.x + left.width - 1);
      await expect(pair.locator('figcaption')).toHaveText(['Before', 'After']);

      const video = response.getByTestId('file-video-frame');
      await expectFrame(video);
      // A video alone has a 16:9 box whatever its own size (this clip is 96 by 54): room for
      // the play mark and the length, and nothing moves when the frame arrives. 320 less its
      // border.
      const frame = await box(video);
      expect(frame.width).toBeGreaterThanOrEqual(Math.min(318, viewport.width - 140));
      expect(Math.abs(frame.width / frame.height - 16 / 9)).toBeLessThan(0.05);
      // A document placed in the text is a card with its cover.
      const proposal = response.getByRole('link', { name: 'Open The proposal' });
      await proposal.scrollIntoViewIfNeeded();
      await expectDrawn(proposal.getByTestId('file-pdf-cover'));
      await expect(proposal.getByTestId('file-facts')).toHaveText('PDF · 3 pages · 2.4 MB');

      // A deleted file and one that is not the reader's say which.
      const missing = response.getByTestId('markdown-embed-card-unavailable');
      await expect(missing).toHaveCount(2);
      await expect(missing.first()).toContainText('No longer in the library');
      await expect(missing.last()).toContainText('Not available to you');

      await expectInsideThread(page, response.getByTestId('markdown-embed-tile'));
      await expectInsideThread(page, response.locator('figcaption'));
      await pair.scrollIntoViewIfNeeded();
      await check(page, `inbox-file-card-embeds-${viewport.label}`);
      await missing.last().scrollIntoViewIfNeeded();
      await check(page, `inbox-file-card-embeds-end-${viewport.label}`);
    });

    test('a PDF below the fold costs nothing until the reader scrolls to it', async ({ page }) => {
      const requests = watchRequests(page);
      await openFileCardItem(page, 'ask:late-pdf');
      const response = page.getByTestId('inbox-response').last();
      await expect(response).toContainText('Paragraph 28');
      const card = response.getByRole('link', { name: 'Open The proposal' });
      // The card is there, with its facts, and far below the screen.
      await expect(card.getByTestId('file-facts')).toHaveText('PDF · 2.4 MB');
      expect((await box(card)).y).toBeGreaterThan(viewport.height + 200);
      await page.waitForTimeout(500);
      expect(requests.pdfEngine()).toEqual([]);
      expect(requests.previewsOf('FPDF3')).toEqual([]);

      await card.scrollIntoViewIfNeeded();

      await expectDrawn(card.getByTestId('file-pdf-cover'));
      await expect(card.getByTestId('file-facts')).toHaveText('PDF · 3 pages · 2.4 MB');
      // The file was read once, and the engine arrived as its own chunk with its worker.
      expect(requests.previewsOf('FPDF3')).toHaveLength(1);
      expect(requests.pdfEngine().length).toBeGreaterThanOrEqual(2);
      await check(page, `inbox-file-card-late-pdf-${viewport.label}`);
    });

    test('an item without a PDF never loads the PDF engine', async ({ page }) => {
      const requests = watchRequests(page);
      await openFileCardItem(page, 'ask:late-pictures');
      const ask = page.getByTestId('inbox-ask');
      await ask.scrollIntoViewIfNeeded();
      await expectDrawn(ask.getByRole('img', { name: 'Desktop rendering' }));
      await expect(ask.getByTestId('inbox-file-list').getByTestId('inbox-file-tile')).toHaveCount(
        2
      );
      await page.waitForTimeout(500);
      expect(requests.pdfEngine()).toEqual([]);
    });

    test('too large or damaged: each stays a card that opens, and nothing large is read', async ({
      page,
    }) => {
      const requests = watchRequests(page);
      await openFileCardItem(page, 'ask:fallbacks');
      const ask = page.getByTestId('inbox-ask');

      // The last one is a video until its bytes turn out not to play, once it is on screen.
      await ask
        .getByRole('link', { name: /Open (video )?A video this browser cannot play/ })
        .scrollIntoViewIfNeeded();
      // A picture or frame that will not draw is tried once more after a pause, then is a card.
      await expect(ask.getByTestId('inbox-file-card')).toHaveCount(5);
      await expect(ask.getByTestId('inbox-file-tile')).toHaveCount(0);
      await expect(ask.getByRole('link', { name: 'Open Full-resolution scan' })).toContainText(
        'PNG · 23 MB'
      );
      await expect(ask.getByRole('link', { name: 'Open Full screen recording' })).toContainText(
        'Video · 46 MB'
      );
      // The damaged PDF was read (it is small) and could not be drawn: its icon stays.
      await expect.poll(() => requests.previewsOf('FPDFBAD').length).toBe(1);
      await expect(
        ask.getByRole('link', { name: 'Open Damaged export' }).getByTestId('file-thumb')
      ).toHaveAttribute('data-still', 'icon');
      await page.waitForTimeout(400);
      // Nothing above the ceiling was read for its card.
      expect(requests.previewsOf('FBIGPIC')).toEqual([]);
      expect(requests.previewsOf('FBIGVID')).toEqual([]);
      expect(requests.previewsOf('FLONG')).toEqual([]);
      await expect(ask.locator('img, video')).toHaveCount(0);

      await expectInsideThread(page, ask.getByTestId('inbox-file-card'));
      await check(page, `inbox-file-card-fallbacks-${viewport.label}`);

      await ask.getByRole('link', { name: 'Open Full-resolution scan' }).click();
      await expect(page.getByRole('dialog', { name: 'full-resolution-scan.png' })).toBeVisible();
    });

    test('the files list reads nothing but each file’s facts', async ({ page }) => {
      await openFileCardItem(page, 'ask:media');
      await expect(page.getByTestId('inbox-ask').getByTestId('inbox-file-tile')).toHaveCount(3);
      await page.getByTestId('inbox-files-button').click();
      const panel = page.getByTestId('inbox-files-panel');
      await expect(panel.getByTestId('inbox-files-row')).toHaveCount(7);
      await expect(panel.getByRole('link', { name: 'Open Walkthrough' })).toContainText('Video');
      // Rows are cards with typed icons: no picture, frame or cover inside the list.
      await expect(panel.getByTestId('inbox-file-card')).toHaveCount(7);
      await expect(panel.locator('img, video')).toHaveCount(0);
      await check(page, `inbox-file-card-files-list-${viewport.label}`);
    });

    test('light theme: covers, frames, the grid and pictures in the text', async ({ page }) => {
      await seedTheme(page, 'light');
      await openFileCardItem(page, 'ask:media');
      const ask = page.getByTestId('inbox-ask');
      const embed = ask.getByTestId('markdown-embed-tile');
      await readerScrollsTo(page, embed);
      await expectDrawn(embed.getByRole('img'));
      const cover = ask.getByRole('link', { name: 'Open The proposal' });
      await cover.scrollIntoViewIfNeeded();
      await expectDrawn(cover.getByTestId('file-pdf-cover'));
      await ask.getByTestId('inbox-file-list').scrollIntoViewIfNeeded();
      await expectFrame(ask.getByTestId('file-video-frame'));
      await cover.scrollIntoViewIfNeeded();
      await check(page, `inbox-file-card-media-ask-light-${viewport.label}`);
    });

    test('light theme: pictures in a response and missing files', async ({ page }) => {
      await seedTheme(page, 'light');
      await openFileCardItem(page, 'ask:embeds');
      const response = page.getByTestId('inbox-response').last();
      await expect(response.getByTestId('markdown-embed-tile')).toHaveCount(4);
      await expect(response.getByTestId('markdown-embed-card-unavailable')).toHaveCount(2);
      await response.scrollIntoViewIfNeeded();
      await check(page, `inbox-file-card-embeds-light-${viewport.label}`);
    });
  });
}

test.describe('Inbox file cards — 320px phone', () => {
  test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });

  test('the grid, the cover and a long caption fit the narrowest phone', async ({ page }) => {
    await openFileCardItem(page, 'ask:media');
    const ask = page.getByTestId('inbox-ask');
    const tiles = ask.getByTestId('inbox-file-list').getByTestId('inbox-file-tile');
    await expect(tiles).toHaveCount(3);
    const [first, second] = await Promise.all([box(tiles.nth(0)), box(tiles.nth(1))]);
    expect(Math.abs(first.y - second.y)).toBeLessThanOrEqual(1);
    await expectInsideThread(page, tiles);
    await check(page, 'inbox-file-card-media-ask-narrow');

    await openFileCardItem(page, 'ask:embeds');
    const response = page.getByTestId('inbox-response').last();
    await expect(response.getByTestId('markdown-embed-tile')).toHaveCount(4);
    await expectInsideThread(page, response.locator('figcaption'));
    await response.scrollIntoViewIfNeeded();
    await check(page, 'inbox-file-card-embeds-narrow');
  });
});
