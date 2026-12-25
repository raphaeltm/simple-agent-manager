/**
 * Inbox visual audit (slice C, spec idea 01M7G03ZCQ6TM6CMEYDRKQ8ST9 section 4.1) at 375px and
 * 1280px with stress data: 40 items across 4 projects, a three-line title, a 12-step task, a
 * 10-option question, an expiring permission, the empty inbox, and every item kind opened.
 */
import { expect, type Page, test } from '@playwright/test';

import {
  assertNoClippedOverflow,
  assertNoOverflow,
  assertNoScrollingGlassPanes,
  expectThemePoll,
  screenshot,
  seedTheme,
} from './audit-helpers';
import {
  ARCHIVED_HISTORY,
  type InboxMockState,
  KIND_ITEMS,
  MANY_ITEMS,
  setupInboxMocks,
} from './inbox-fixtures';

function state(items = MANY_ITEMS, extra: Partial<InboxMockState> = {}): InboxMockState {
  return { items, answered: [], archived: [], ...extra };
}

async function openInbox(page: Page, mock: InboxMockState, path = '/inbox') {
  await setupInboxMocks(page, mock);
  await page.goto(path);
  await expect(page.getByTestId('inbox-page')).toBeVisible();
}

/**
 * The reply composer is pinned at the bottom of the item: its bottom edge meets the pane's, and
 * the shell's main area has no scrollable overflow that could drag it up or off-screen.
 */
async function expectComposerPinned(page: Page) {
  const area = page.getByTestId('inbox-reply-area');
  await expect(area).toBeVisible();
  const box = (await area.boundingBox())!;
  const pane = (await page.getByRole('region', { name: 'Inbox item' }).boundingBox())!;
  expect(Math.abs(box.y + box.height - (pane.y + pane.height))).toBeLessThanOrEqual(2);
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
  const mainOverflow = await page.evaluate(() => {
    const main = document.querySelector('#main-content');
    return main ? main.scrollHeight - main.clientHeight : 0;
  });
  expect(mainOverflow).toBeLessThanOrEqual(1);
}

/**
 * The Archived list renders in the server's order (newest activity first) and each handled row
 * says when it was handled: the top row "Answered 4m ago" (5m once a minute of the run has
 * passed), then the item waiting on the agent after your reply, then the stack by its newest
 * member, and last "Archived 8d ago". Fixture times are fixed when the module loads, so a slow
 * run adds minutes ("2h 5m ago"); the patterns allow that drift.
 */
async function expectArchiveNewestFirst(page: Page) {
  const rows = page.getByTestId('inbox-row');
  await expect(rows.first()).toContainText('Review the archive sort fix before it ships');
  await expect(rows.first()).toContainText(/Answered \d+m ago/);
  await expect(rows.nth(1)).toContainText('Should the export include archived rows?');
  await expect(rows.nth(1)).toContainText(/Replied \d+m ago/);
  await expect(rows.nth(2)).toContainText('Move staging database');
  await expect(rows.nth(2)).toContainText(/Archived 2h( \d+m)? ago/);
  await expect(rows.last()).toContainText('Weekly cost report');
  await expect(rows.last()).toContainText(/Archived 8d( \d+h)? ago/);
}

/** The pinned Archived chip, on screen at load with no scrolling of the chip row. */
async function expectArchivedChipOnScreen(page: Page, viewportWidth: number) {
  const chip = page
    .getByRole('group', { name: 'Inbox filters' })
    .getByRole('button', { name: 'Archived', exact: true });
  await expect(chip).toBeVisible();
  const box = await chip.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewportWidth);
  // A real hit test: nothing (the scroller, a fade) covers the chip's centre.
  const hit = await page.evaluate(
    ({ x, y }) =>
      document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label') ?? null,
    { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 }
  );
  expect(hit).toBe('Archived');
  return chip;
}

/** Kinds answered only by a reply (a free-text question) or not at all yet (a human task). */
const NO_CONTROLS = new Set(['task', 'question-long']);

/**
 * Scrolls the inbox list with the wheel, as a user does, and asserts the content moved while
 * the pane itself did not. The pane's rim and frost are pinned to the pane's own scroll origin,
 * so a pane that scrolls carries them away with the list (the rim's bottom edge then crosses
 * the middle of the list).
 */
async function expectListScrollsInsideFixedPane(page: Page, name: string) {
  const pane = page.getByRole('region', { name: 'Inbox list' });
  await expect(pane).toBeVisible();
  const box = (await pane.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 900);
  const scrollOf = () =>
    pane.evaluate((el) => ({
      pane: el.scrollTop,
      // Whatever scrolled: the pane itself or a scroller inside it.
      any: Math.max(
        el.scrollTop,
        ...Array.from(el.querySelectorAll<HTMLElement>('*')).map((child) => child.scrollTop)
      ),
    }));
  // Liveness: the list did scroll, so the pane staying at 0 is not a list that never moved.
  await expect.poll(async () => (await scrollOf()).any).toBeGreaterThan(100);
  expect((await scrollOf()).pane, 'the pane scrolled, carrying its rim and frost away').toBe(0);
  await assertNoScrollingGlassPanes(page);
  await screenshot(page, name);
}

const KIND_REFS: { name: string; ref: string; project: string }[] = KIND_ITEMS.map((item) => ({
  name:
    String(item.kind) +
    (item.ref === 'ask:q-regions' ? '-ten-options' : item.ref === 'ask:long' ? '-long' : ''),
  ref: item.ref,
  project: item.projectId,
}));

test.describe('Inbox — Mobile', () => {
  test.use({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true });

  test('list with 40 items across 4 projects', async ({ page }) => {
    await openInbox(page, state());
    await expect(
      page.getByRole('button', { name: /Allow running the invoices migration/ })
    ).toBeVisible();
    await expect(page.getByText('3 from')).toBeVisible();
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'inbox-list-many');
  });

  test('list scrolls inside its pane; the rim stays on the pane', async ({ page }) => {
    await openInbox(page, state());
    await expectListScrollsInsideFixedPane(page, 'inbox-list-scrolled');
  });

  test('active chip scrolls into view', async ({ page }) => {
    await openInbox(page, state(), '/inbox?filter=updates');
    const chip = page.getByRole('button', { name: /^Updates/ });
    await expect(chip).toHaveAttribute('aria-pressed', 'true');
    const box = await chip.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(375);
    await expect(page.getByText('PR #93 opened: tax totals')).toBeVisible();
    await expect(page.getByText('Input needed (an inbox item, not an update)')).toHaveCount(0);
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'inbox-updates');
  });

  test('Archived chip: on screen at load, one tap opens the archive newest first', async ({
    page,
  }) => {
    await openInbox(page, state(MANY_ITEMS, { history: ARCHIVED_HISTORY }));
    const chip = await expectArchivedChipOnScreen(page, 375);
    await chip.click();
    await expect(chip).toHaveAttribute('aria-pressed', 'true');
    await expectArchiveNewestFirst(page);
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'inbox-archived-mobile');

    // The selected chip is still on screen after a reload of the Archived view.
    await page.reload();
    const reloaded = await expectArchivedChipOnScreen(page, 375);
    await expect(reloaded).toHaveAttribute('aria-pressed', 'true');
    await expectArchiveNewestFirst(page);
  });

  test('Archived chip is on screen at tablet width too', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await openInbox(page, state(MANY_ITEMS, { history: ARCHIVED_HISTORY }));
    const chip = await expectArchivedChipOnScreen(page, 768);
    await chip.click();
    await expectArchiveNewestFirst(page);
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'inbox-archived-tablet');
  });

  test('empty inbox', async ({ page }) => {
    await openInbox(page, state([]));
    await expect(page.getByText('Nothing needs you')).toBeVisible();
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'inbox-empty');
  });

  test('list error state', async ({ page }) => {
    await openInbox(page, state(MANY_ITEMS, { listStatus: 500 }));
    await expect(page.getByText(/Could not load the inbox/)).toBeVisible();
    await screenshot(page, 'inbox-error');
  });

  for (const kind of KIND_REFS) {
    test(`item opened: ${kind.name}`, async ({ page }) => {
      const params = new URLSearchParams({ item: kind.ref, project: kind.project });
      await openInbox(page, state(), `/inbox?${params.toString()}`);
      await expect(page.getByTestId('inbox-item-body')).toBeVisible();
      if (NO_CONTROLS.has(kind.name)) {
        // No empty control strip: the composer is the way to answer.
        await expect(page.getByTestId('inbox-answer-controls')).toHaveCount(0);
      } else {
        // The controls sit inside the ask, the agent's first message.
        await expect(
          page.getByTestId('inbox-ask').getByTestId('inbox-answer-controls')
        ).toBeVisible();
      }
      await expectComposerPinned(page);
      await assertNoOverflow(page);
      await assertNoClippedOverflow(page);
      await screenshot(page, `inbox-item-${kind.name}`);
    });
  }

  test('answering moves straight to the next item with a receipt', async ({ page }) => {
    const mock = state();
    const params = new URLSearchParams({ item: 'ask:q-vat', project: 'p-billing' });
    await openInbox(page, mock, `/inbox?${params.toString()}`);
    await expect(page.getByTestId('inbox-stack-counter')).toHaveText(/1 of 3 in this group/);
    await page.getByRole('button', { name: 'Include VAT' }).click();
    await expect(page.getByTestId('inbox-receipt')).toContainText('Sent “Include VAT”');
    await expect(page.getByTestId('inbox-stack-counter')).toHaveText(/1 of 2 in this group/);
    await expect(
      page.getByRole('heading', { name: 'Add the Stripe live webhook secret' })
    ).toBeVisible();
    expect(mock.answered).toEqual(['ask:q-vat']);
    await screenshot(page, 'inbox-after-answer');
  });

  test('archive shows Undo', async ({ page }) => {
    const params = new URLSearchParams({ item: 'ask:review-1', project: 'p-billing' });
    await openInbox(page, state(), `/inbox?${params.toString()}`);
    await page.getByRole('button', { name: /Archive/ }).click();
    await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'inbox-archive-undo');
  });

  test('project inbox', async ({ page }) => {
    await openInbox(page, state(), '/projects/p-billing/inbox');
    await expect(
      page.getByRole('button', { name: /Allow running the invoices migration/ })
    ).toBeVisible();
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'inbox-project');
  });
});

test.describe('Inbox — Desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

  test('list beside the first item', async ({ page }) => {
    await openInbox(page, state());
    await expect(
      page.getByRole('heading', { name: 'Allow running the invoices migration on staging' })
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible();
    const list = await page.getByRole('region', { name: 'Inbox list' }).boundingBox();
    const item = await page.getByRole('region', { name: 'Inbox item' }).boundingBox();
    expect(list!.x + list!.width).toBeLessThanOrEqual(item!.x);
    await expectComposerPinned(page);
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'inbox-desktop-list');
  });

  for (const kind of KIND_REFS) {
    test(`item opened: ${kind.name}`, async ({ page }) => {
      const params = new URLSearchParams({ item: kind.ref, project: kind.project });
      await openInbox(page, state(), `/inbox?${params.toString()}`);
      await expect(page.getByTestId('inbox-item-body')).toBeVisible();
      if (NO_CONTROLS.has(kind.name)) {
        // No empty control strip: the composer is the way to answer.
        await expect(page.getByTestId('inbox-answer-controls')).toHaveCount(0);
      } else {
        // The controls sit inside the ask, the agent's first message.
        await expect(
          page.getByTestId('inbox-ask').getByTestId('inbox-answer-controls')
        ).toBeVisible();
      }
      await expectComposerPinned(page);
      await assertNoOverflow(page);
      await assertNoClippedOverflow(page);
      await screenshot(page, `inbox-desktop-item-${kind.name}`);
    });
  }

  test('list scrolls inside its pane; the rim stays on the pane', async ({ page }) => {
    await openInbox(page, state());
    await expectListScrollsInsideFixedPane(page, 'inbox-desktop-list-scrolled');
  });

  test('the Archived chip opens the archive, newest activity first', async ({ page }) => {
    await openInbox(page, state(MANY_ITEMS, { history: ARCHIVED_HISTORY }));
    const chip = page
      .getByRole('group', { name: 'Inbox filters' })
      .getByRole('button', { name: 'Archived', exact: true });
    await expect(chip).toBeVisible();
    await chip.click();
    await expect(chip).toHaveAttribute('aria-pressed', 'true');
    await expectArchiveNewestFirst(page);
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'inbox-desktop-archived');
  });

  test('header is one row; the purpose sits behind ?', async ({ page }) => {
    await openInbox(page, state(), '/projects/p-billing/inbox');
    const header = page
      .locator('header')
      .filter({ has: page.getByRole('group', { name: 'Inbox filters' }) });
    const title = await page.getByRole('heading', { level: 1, name: 'Inbox' }).boundingBox();
    const help = page.getByRole('button', { name: 'About the inbox' });
    const helpBox = await help.boundingBox();
    const chips = await page.getByRole('group', { name: 'Inbox filters' }).boundingBox();
    const archived = await page
      .getByRole('group', { name: 'Inbox filters' })
      .getByRole('button', { name: 'Archived', exact: true })
      .boundingBox();
    const headerBox = await header.boundingBox();
    const centre = (b: { y: number; height: number }) => b.y + b.height / 2;
    // Title, ? and the chips (Archived last) share one row, left to right.
    for (const box of [helpBox!, chips!, archived!]) {
      expect(Math.abs(centre(box) - centre(title!))).toBeLessThanOrEqual(4);
    }
    expect(title!.x + title!.width).toBeLessThanOrEqual(helpBox!.x + 1);
    expect(helpBox!.x + helpBox!.width).toBeLessThanOrEqual(chips!.x + 1);
    // At 1280px every chip, Archived included, is visible without scrolling the row: each
    // chip's right edge sits inside the scroller's visible box (clipped chips report beyond it).
    expect(archived!.x + archived!.width).toBeLessThanOrEqual(chips!.x + chips!.width + 1);
    const group = page.getByRole('group', { name: 'Inbox filters' });
    const scroller = await group.locator('> div').first().boundingBox();
    const chipButtons = group.locator('> div').first().getByRole('button');
    expect(await chipButtons.count()).toBeGreaterThanOrEqual(5);
    for (const chip of await chipButtons.all()) {
      const box = await chip.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(scroller!.x + scroller!.width + 1);
    }
    expect(headerBox!.height).toBeLessThanOrEqual(72);
    await expect(page.getByText(/What your agents need from you/)).toHaveCount(0);
    await screenshot(page, 'inbox-desktop-header');

    await help.click();
    const note = page.getByRole('note');
    await expect(note).toHaveText(/What your agents need from you in /);
    // Paints over the panes below: a real hit test at the note's centre lands on the note.
    const noteBox = await note.boundingBox();
    const hit = await page.evaluate(
      ({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('[role="note"]')),
      { x: noteBox!.x + noteBox!.width / 2, y: noteBox!.y + noteBox!.height / 2 }
    );
    expect(hit).toBe(true);
    await assertNoOverflow(page);
    await screenshot(page, 'inbox-desktop-help-open');
    await page.keyboard.press('Escape');
    await expect(note).toHaveCount(0);
    await expect(help).toBeFocused();
  });

  test('narrow desktop: chips scroll inside the one-row header', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 700 });
    await openInbox(page, state(), '/projects/p-billing/inbox');
    const title = await page.getByRole('heading', { level: 1, name: 'Inbox' }).boundingBox();
    const chips = await page.getByRole('group', { name: 'Inbox filters' }).boundingBox();
    expect(
      Math.abs(title!.y + title!.height / 2 - (chips!.y + chips!.height / 2))
    ).toBeLessThanOrEqual(4);
    expect(chips!.x + chips!.width).toBeLessThanOrEqual(800);
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'inbox-narrow-desktop-header');
  });

  for (const width of [800, 1024]) {
    test(`from Overview at ${width}px: back is icon-only and the row still holds`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 700 });
      await openInbox(page, state(), '/projects/p-billing/inbox?from=overview');
      const back = page.getByRole('button', { name: 'Back to Overview' });
      await expect(back).toBeVisible();
      const backBox = await back.boundingBox();
      const title = await page.getByRole('heading', { level: 1, name: 'Inbox' }).boundingBox();
      const chips = await page.getByRole('group', { name: 'Inbox filters' }).boundingBox();
      const centre = (b: { y: number; height: number }) => b.y + b.height / 2;
      for (const box of [backBox!, chips!]) {
        expect(Math.abs(centre(box) - centre(title!))).toBeLessThanOrEqual(4);
      }
      // Icon-only below lg: the label costs no width there.
      expect(backBox!.width).toBeLessThanOrEqual(width < 1024 ? 44 : 200);
      // At least two whole chips stay visible beside the title, inside the scroller's box.
      const scrollerLocator = page
        .getByRole('group', { name: 'Inbox filters' })
        .locator('> div')
        .first();
      const scroller = await scrollerLocator.boundingBox();
      for (const index of [0, 1]) {
        const box = await scrollerLocator.getByRole('button').nth(index).boundingBox();
        expect(box!.x + box!.width).toBeLessThanOrEqual(scroller!.x + scroller!.width + 1);
      }
      expect(chips!.x + chips!.width).toBeLessThanOrEqual(width);
      await assertNoOverflow(page);
      await assertNoClippedOverflow(page);
      await screenshot(page, `inbox-from-overview-header-${width}`);
    });
  }

  test('light theme: header and the open ? note', async ({ page }) => {
    await seedTheme(page, 'light');
    await openInbox(page, state(), '/projects/p-billing/inbox');
    await expectThemePoll(page, 'light');
    await page.getByRole('button', { name: 'About the inbox' }).click();
    await expect(page.getByRole('note')).toBeVisible();
    await assertNoOverflow(page);
    await screenshot(page, 'inbox-desktop-help-open-light');
  });

  test('context expanded', async ({ page }) => {
    const params = new URLSearchParams({ item: 'ask:q-vat', project: 'p-billing' });
    await openInbox(page, state(), `/inbox?${params.toString()}`);
    await page.getByRole('button', { name: /Context/ }).click();
    await expect(page.getByText(/Ship the Stripe billing flow/)).toBeVisible();
    await screenshot(page, 'inbox-desktop-context');
  });

  test('empty inbox', async ({ page }) => {
    await openInbox(page, state([]));
    await expect(page.getByText('Nothing needs you')).toBeVisible();
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'inbox-desktop-empty');
  });

  test('quick view with one-tap answers', async ({ page }) => {
    await setupInboxMocks(page, state());
    await page.goto('/projects/p-billing/ideas');
    await page.getByRole('button', { name: /^Inbox, \d+ need/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Inbox quick view' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Allow once' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Looks good' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Got it' })).toBeVisible();
    // A 10-option question is never one tap.
    await expect(dialog.getByRole('button', { name: 'Falkenstein (fsn1)' })).toHaveCount(0);
    const box = await dialog.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(1280);
    expect(box!.y + box!.height).toBeLessThanOrEqual(800);
    await screenshot(page, 'inbox-desktop-quick-view');
    await dialog.getByRole('button', { name: 'Got it' }).scrollIntoViewIfNeeded();
    await screenshot(page, 'inbox-desktop-quick-view-result');
  });

  test('nav items show counts', async ({ page }) => {
    await setupInboxMocks(page, state());
    await page.goto('/projects/p-billing/ideas');
    const projectNav = page.getByRole('navigation', { name: 'Project navigation' });
    await expect(projectNav.getByRole('link', { name: /^Inbox, \d+$/ })).toBeVisible();
    await screenshot(page, 'inbox-desktop-nav');
  });
});

/** Point 4px outside the ? button's left edge, vertically centred. */
async function justOutsideHelp(page: Page) {
  const box = await page.getByRole('button', { name: 'About the inbox' }).boundingBox();
  return { x: box!.x - 4, y: box!.y + box!.height / 2 };
}

const hitsHelp = (page: Page, point: { x: number; y: number }) =>
  page.evaluate(
    ({ x, y }) =>
      Boolean(document.elementFromPoint(x, y)?.closest('button[aria-label="About the inbox"]')),
    point
  );

test.describe('Inbox — touch tablet', () => {
  test.use({ viewport: { width: 820, height: 1180 }, isMobile: false, hasTouch: true });

  test('the ? has a 44px touch target around its compact glyph', async ({ page }) => {
    await openInbox(page, state(), '/projects/p-billing/inbox');
    const point = await justOutsideHelp(page);
    expect(await hitsHelp(page, point)).toBe(true);
    await page.touchscreen.tap(point.x, point.y);
    await expect(page.getByRole('note')).toHaveText(/What your agents need from you/);
    await screenshot(page, 'inbox-tablet-help-open');
  });
});

test.describe('Inbox — mouse pointer control', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

  test('with a mouse the ? hit area stays the 32px glyph', async ({ page }) => {
    await openInbox(page, state(), '/projects/p-billing/inbox');
    // Liveness: the button itself is hit at its centre.
    const box = await page.getByRole('button', { name: 'About the inbox' }).boundingBox();
    expect(await hitsHelp(page, { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 })).toBe(
      true
    );
    expect(await hitsHelp(page, await justOutsideHelp(page))).toBe(false);
  });
});
