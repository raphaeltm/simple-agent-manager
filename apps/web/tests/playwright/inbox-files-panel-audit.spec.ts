/**
 * Inbox v2 slice 2 visual audit at 375px and 1280px: the paperclip and its count, "Files in this
 * item" as a sheet on a phone and a panel on desktop, with many files, long names, missing and
 * refused files; showing the message a file came from; the "New since your reply" line; the
 * "With the agent" line; the file count on list rows; both themes; and a 320px phone.
 */
import { expect, type Locator, type Page, test } from '@playwright/test';

import {
  assertNoClippedOverflow,
  assertNoOverflow,
  assertNoScrollingGlassPanes,
  screenshot,
  seedTheme,
} from './audit-helpers';
import { expectOpenedAt, fileState, setupInboxFileMocks } from './inbox-files-updates-fixtures';

// The service worker would answer a file's preview read itself, past the route mocks.
test.use({ serviceWorkers: 'block' });

async function openItem(page: Page, ref: string, filter?: string, more = 0) {
  await setupInboxFileMocks(page, fileState(more));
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

/**
 * The contrast of an element's text against the first opaque-enough colour behind it, with the
 * pane's own translucent fill composited over the void's base colour.
 */
async function contrastOnPane(target: Locator): Promise<number> {
  return target.evaluate((element) => {
    const parse = (value: string) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d', { willReadFrequently: true })!;
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
      return { r: r!, g: g!, b: b!, a: a! / 255 };
    };
    const layers: { r: number; g: number; b: number; a: number }[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
      const fill = parse(getComputedStyle(node).backgroundColor);
      if (fill.a > 0) layers.push(fill);
      if (fill.a >= 0.99) break;
    }
    // Furthest back first; the page itself is the base when nothing behind is opaque.
    let back = parse(getComputedStyle(document.documentElement).backgroundColor);
    if (back.a < 0.99) back = parse(getComputedStyle(document.body).backgroundColor);
    for (const layer of layers.reverse())
      back = {
        r: layer.r * layer.a + back.r * (1 - layer.a),
        g: layer.g * layer.a + back.g * (1 - layer.a),
        b: layer.b * layer.a + back.b * (1 - layer.a),
        a: 1,
      };
    const ink = parse(getComputedStyle(element).color);
    const text = {
      r: ink.r * ink.a + back.r * (1 - ink.a),
      g: ink.g * ink.a + back.g * (1 - ink.a),
      b: ink.b * ink.a + back.b * (1 - ink.a),
    };
    const luminance = ({ r, g, b }: { r: number; g: number; b: number }) => {
      const channel = (value: number) => {
        const unit = value / 255;
        return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const [light, dark] = [luminance(text), luminance(back)].sort((a, b) => b - a) as [
      number,
      number,
    ];
    return (light + 0.05) / (dark + 0.05);
  });
}

/** The item's scroller is at the turn with this key (`expectOpenedAt`). */
const expectShownAt = (page: Page, entryKey: string) =>
  expectOpenedAt(page, page.locator(`[data-entry-key="${entryKey}"]`));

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
      await expect(rows.nth(2)).toContainText('Added in an update');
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
      // What is behind the list is dimmed with the scrim every SAM sheet uses.
      const scrim = page.locator('.sam-scrim');
      await expect(scrim).toHaveCount(1);
      expect(await scrim.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe(
        'rgba(0, 0, 0, 0)'
      );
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
      // The keyboard continues from the message, and a screen reader hears where it is.
      await expect(turn).toBeFocused();
      await expect(page.getByTestId('inbox-jump-status')).toHaveText(
        'Showing the message with End of the thread.'
      );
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
      // Thirty at a time: each row reads its file, so the list never asks for all of them at once.
      await expect(panel.getByTestId('inbox-files-row')).toHaveCount(30);
      await expect(panel.getByTestId('inbox-files-count')).toHaveText('37+');
      await expect(panel.getByTestId('inbox-files-truncated')).toBeVisible();
      // The heading and the note stay put; the rows scroll between them.
      const list = panel.getByRole('list');
      expect(
        await list.evaluate((element) => element.scrollHeight > element.clientHeight + 100)
      ).toBe(true);
      await expectPanelFits(page);
      await check(page, `inbox-files-reach-many-top-${viewport.label}`);
      const more = panel.getByTestId('inbox-files-more');
      await more.scrollIntoViewIfNeeded();
      await expect(more).toHaveText('Show more files (7)');
      expect((await more.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await check(page, `inbox-files-reach-many-more-${viewport.label}`);
      await more.click();
      await expect(panel.getByTestId('inbox-files-row')).toHaveCount(37);
      await expect(more).toHaveCount(0);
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
      await expect(panel.getByTestId('inbox-files-row')).toHaveCount(30);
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
      await expect(status).toHaveText(
        'With the agent. It has not responded to the latest reply yet.'
      );
      await expect(status).toHaveAttribute('data-tone', 'working');
      await status.scrollIntoViewIfNeeded();
      await expect(status).toBeInViewport();
      // The agent has done nothing since the reply: no line for it.
      await expect(page.getByTestId('inbox-new-since')).toHaveCount(0);
      await expect(page.getByTestId('inbox-reply').last()).toContainText('The spreadsheet.');
      await check(page, `inbox-files-reach-with-agent-${viewport.label}`);
    });

    for (const theme of ['dark', 'light'] as const)
      test(`a reply that may not have been delivered ends the conversation with a warning (${theme})`, async ({
        page,
      }) => {
        await seedTheme(page, theme);
        await openItem(page, 'ask:undelivered', 'archived');
        const status = page.getByTestId('inbox-thread-status');
        await expect(status).toHaveText(
          'Reply delivery not confirmed. Open the chat to check before resending.'
        );
        await expect(status).toHaveAttribute('data-tone', 'problem');
        await status.scrollIntoViewIfNeeded();
        // Readable on the pane in this theme: at least 4.5:1 against what is behind it.
        expect(await contrastOnPane(status)).toBeGreaterThanOrEqual(4.5);
        await check(page, `inbox-files-reach-undelivered-${theme}-${viewport.label}`);
      });

    test('light theme: the "With the agent" line and the reply line are readable', async ({
      page,
    }) => {
      await seedTheme(page, 'light');
      await openItem(page, 'ask:with-agent', 'archived');
      const status = page.getByTestId('inbox-thread-status');
      await status.scrollIntoViewIfNeeded();
      expect(await contrastOnPane(status)).toBeGreaterThanOrEqual(4.5);
      await check(page, `inbox-files-reach-with-agent-light-${viewport.label}`);
      await openItem(page, 'ask:dec24');
      const line = page.getByTestId('inbox-new-since');
      await expect(line).toBeVisible();
      expect(await contrastOnPane(line.getByText('New since your reply'))).toBeGreaterThanOrEqual(
        4.5
      );
    });

    test('an item with no files has no paperclip, and its row no file count', async ({ page }) => {
      await openItem(page, 'ask:no-files');
      // The item is read and on screen: the paperclip is absent, not late.
      await expect(page.getByText('Either works for the team')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Next item' })).toBeVisible();
      await expect(page.getByTestId('inbox-files-button')).toHaveCount(0);
      await check(page, `inbox-files-reach-no-files-${viewport.label}`);
      if (viewport.isMobile) await page.getByRole('button', { name: 'Back to inbox' }).click();
      const row = page
        .getByTestId('inbox-row')
        .filter({ hasText: 'A question with nothing attached' });
      await expect(row).toBeVisible();
      await expect(row).not.toContainText(/\d\+? files?/);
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
    await expect(panel.getByTestId('inbox-files-row')).toHaveCount(30);
    await expectPanelFits(page);
    await check(page, 'inbox-files-reach-many-320');
    await panel.getByTestId('inbox-files-more').click();
    await expect(panel.getByTestId('inbox-files-row')).toHaveCount(37);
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

  test('the top bar fits in a long inbox: the place gives way before a control does', async ({
    page,
  }) => {
    // Twelve items ahead of this one: its place and the total both take two digits.
    await openItem(page, 'ask:dec24', undefined, 12);
    const place = page.getByLabel(/^Item \d+ of \d+$/);
    await expect(place).toHaveText(/^\d\d\/\d\d$/);
    const controls = async () => {
      const viewport = page.viewportSize()!;
      const boxes = [
        (await page.getByTestId('inbox-files-button').boundingBox())!,
        ...(await Promise.all(
          ['Back to inbox', 'Previous item', 'Next item', 'Archive: close it', 'Open chat'].map(
            async (name) => (await page.getByRole('button', { name }).boundingBox())!
          )
        )),
      ];
      for (const box of boxes) {
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      }
      // Side by side on one row, none over another.
      const row = [...boxes].sort((a, b) => a.x - b.x);
      for (let index = 1; index < row.length; index += 1)
        expect(row[index]!.x).toBeGreaterThanOrEqual(row[index - 1]!.x + row[index - 1]!.width - 1);
    };
    await controls();
    // No room for the place here: it is still read out, and takes no space.
    expect((await place.boundingBox())!.width).toBeLessThanOrEqual(1);
    await check(page, 'inbox-files-reach-item-320-long-inbox');

    // A phone of ordinary width shows it, between the two arrows.
    await page.setViewportSize({ width: 375, height: 667 });
    const shown = (await place.boundingBox())!;
    expect(shown.width).toBeGreaterThan(20);
    expect(shown.x + shown.width).toBeLessThanOrEqual(
      (await page.getByRole('button', { name: 'Next item' }).boundingBox())!.x + 1
    );
    await controls();
    await check(page, 'inbox-files-reach-item-375-long-inbox');
  });
});
