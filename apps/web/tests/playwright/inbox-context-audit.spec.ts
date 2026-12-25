/**
 * Visual audit for an inbox item's Context drawn by the chat's renderer (inbox v2 slice 5), at
 * 375px and 1280px.
 *
 * Mock and stress data: a reply with a list, an eight-column table, a code block with a
 * 160-character line and a 220-character unbroken link; a message SAM delivered; a prompt SAM
 * injected; a message sent with a file; a reply the server cut; a message whose stored details
 * were left out; a reply sent from the inbox; 40 messages; an item with one message and nothing
 * since.
 */
import { expect, type Page, test } from '@playwright/test';
import { buildSamNotice, SAM_NOTICE_METADATA_KEY } from '@simple-agent-manager/shared';

import { assertNoClippedOverflow, assertNoOverflow, screenshot } from './audit-helpers';
import {
  generatedFileList,
  type InboxMockState,
  KIND_ITEMS,
  setupInboxMocks,
} from './inbox-fixtures';

// The service worker would answer a sent file's read itself, past the route mocks.
test.use({ serviceWorkers: 'block' });

const REF = 'ask:q-vat';
const NOW = Date.now();
const MIN = 60_000;

const LONG_LINK = `https://example.com/reports/${'quarterly-billing-export-'.repeat(8)}final`;
const REMOTE_PICTURE = 'https://images.example.com/rates-by-region.png';

const RICH_REPLY = [
  'Checkout, webhooks and the plans table are **merged on staging**. What I compared:',
  '',
  '- the *reverse-charge* path for EU business customers',
  '- the fallback when the VAT number cannot be validated',
  '',
  '| Country | Rate | Reverse charge | Validated | Invoices | Refunds | Disputes | Notes |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  '| Germany | 19% | yes | 412 | 1,204 | 18 | 2 | VIES was slow twice |',
  '| France | 20% | yes | 388 | 1,077 | 11 | 0 | none |',
  '',
  '```ts',
  `const rate = await resolveVatRate({ country, customerType, validatedAt, fallback: 'standard', source: 'vies', retries: 3, timeoutMs: 8_000, cache: true });`,
  '```',
  '',
  `The export is at ${LONG_LINK}`,
  '',
  // A picture on another site: it stays a link and is never requested.
  `![Rates by region](${REMOTE_PICTURE})`,
].join('\n');

const csv = { uploadId: 'U-CSV', filename: 'vat-rates.csv', size: 561, contentType: 'text/csv' };
const chart = {
  uploadId: 'U-CHART',
  filename: 'rates-chart.png',
  size: 412,
  contentType: 'image/png',
};
const CHART_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#14532d"/><rect x="80" y="120" width="90" height="200" fill="#4ade80"/><rect x="230" y="60" width="90" height="260" fill="#86efac"/><rect x="380" y="180" width="90" height="140" fill="#22c55e"/></svg>';

const WITH_PICTURE = {
  before: [
    {
      id: 'p1',
      role: 'user',
      content: `Here is the chart I mean.${generatedFileList([chart])}`,
      createdAt: NOW - 12 * MIN,
      truncated: false,
      origin: null,
      toolMetadata: { attachments: [chart] },
    },
    {
      id: 'p2',
      role: 'assistant',
      content: 'Thanks. The middle bar is the one that changes.',
      createdAt: NOW - 10 * MIN,
      truncated: false,
      origin: null,
    },
  ],
  since: { messages: [], activityCount: 0, truncated: false },
};

function messages(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `many-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content:
      index % 2 === 0
        ? `Question ${index / 2 + 1}: does the rate for region ${index} look right?`
        : `Yes. Region ${index - 1} uses the **standard** rate, checked against the table.`,
    createdAt: NOW - (count - index) * MIN,
    truncated: false,
    origin: null,
    ...(index % 2 === 0 ? { toolMetadata: null } : {}),
  }));
}

const RICH = {
  before: [
    {
      id: 'c1',
      role: 'user',
      content: `Ship the Stripe billing flow this week. The rates are attached.${generatedFileList([csv])}`,
      createdAt: NOW - 40 * MIN,
      truncated: false,
      origin: null,
      toolMetadata: { attachments: [csv] },
    },
    {
      id: 'c2',
      role: 'user',
      content: 'Reminder from SAM: call get_instructions before you start.',
      createdAt: NOW - 39 * MIN,
      truncated: false,
      origin: 'system',
      toolMetadata: null,
    },
    {
      id: 'c3',
      role: 'assistant',
      content: RICH_REPLY,
      createdAt: NOW - 30 * MIN,
      truncated: false,
      origin: null,
    },
    {
      id: 'c4',
      role: 'user',
      content:
        'Human response to ask 01MAP2HKFQS7JTTZG5WHFWB95G in session 1baf75a6: Staging first',
      createdAt: NOW - 25 * MIN,
      truncated: false,
      origin: null,
      toolMetadata: {
        kind: 'durable_prompt_delivery',
        [SAM_NOTICE_METADATA_KEY]: buildSamNotice({
          type: 'inbox.answer',
          headline: 'Your earlier question was answered: Staging first',
          severity: 'info',
          refs: [],
        }),
      },
    },
    {
      // What the chat stored beside this one was too large to return: never drawn as a bubble.
      id: 'c4b',
      role: 'user',
      content: 'Human response to ask 01MAP2HKFQS7JTTZG5WHFWB95G: a very long answer',
      createdAt: NOW - 22 * MIN,
      truncated: false,
      origin: null,
      toolMetadata: null,
      toolMetadataOmitted: true,
    },
    {
      id: 'c5',
      role: 'assistant',
      content: `${'The staging run finished and every invoice matched. '.repeat(30)}`,
      createdAt: NOW - 20 * MIN,
      truncated: true,
      origin: null,
    },
  ],
  since: {
    messages: [
      {
        id: 'c5b',
        role: 'user',
        content: 'Staging first, then tell me what the refunds look like.',
        createdAt: NOW - 8 * MIN,
        truncated: false,
        origin: null,
        toolMetadata: {
          kind: 'durable_prompt_delivery',
          source: 'inbox_reply',
          inboxRef: 'ask:q-earlier',
          inboxTitle: 'Which environment should the billing run use first?',
        },
      },
      {
        id: 'c6',
        role: 'assistant',
        content: 'While waiting I re-ran the **refund** cases: all 29 pass.',
        createdAt: NOW - 5 * MIN,
        truncated: false,
        origin: null,
      },
    ],
    activityCount: 41,
    truncated: true,
  },
};

function state(context: unknown): InboxMockState {
  return {
    items: [...KIND_ITEMS],
    answered: [],
    archived: [],
    replied: [],
    contexts: { [REF]: context },
  };
}

async function openContext(
  page: Page,
  context: unknown,
  // Routes added here win over the fixture's catch-all: the last one registered answers.
  moreRoutes?: (page: Page) => Promise<void>
) {
  await setupInboxMocks(page, state(context));
  await moreRoutes?.(page);
  await page.goto(`/inbox?${new URLSearchParams({ item: REF, project: 'p-billing' }).toString()}`);
  await expect(page.getByTestId('inbox-conversation')).toBeVisible();
  // Folded, the chat's messages are not on the page.
  await expect(page.getByTestId('inbox-context-messages')).toHaveCount(0);
  await page.getByRole('button', { name: /^Context/ }).click();
  const body = page.getByTestId('inbox-context-messages');
  await expect(body).toBeVisible();
  return body;
}

/** No turn of the open Context is wider than the Context panel it sits in. */
async function expectTurnsInsidePanel(page: Page) {
  const overflow = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="inbox-context-messages"]');
    if (!panel) return ['no panel'];
    const edge = panel.getBoundingClientRect();
    return [...panel.querySelectorAll('[data-testid="inbox-context-turn"]')]
      .map((turn) => turn.getBoundingClientRect())
      .filter((box) => box.left < edge.left - 1 || box.right > edge.right + 1)
      .map((box) => `turn ${Math.round(box.left)}..${Math.round(box.right)}`);
  });
  expect(overflow).toEqual([]);
}

for (const viewport of [
  { label: 'mobile', width: 375, height: 667, isMobile: true },
  { label: 'desktop', width: 1280, height: 800, isMobile: false },
] as const) {
  test.describe(`Inbox Context — ${viewport.label}`, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: viewport.isMobile,
      hasTouch: viewport.isMobile,
    });

    test('messages around the ask are drawn as the chat draws them', async ({ page }) => {
      // Six screenshots of a long page: slower than the 15 s default on a CI runner.
      test.setTimeout(45_000);
      const toOtherSites: string[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).hostname.endsWith('example.com')) {
          toOtherSites.push(request.url());
        }
      });
      const body = await openContext(page, RICH);

      // The person's message is their bubble, with its file as a card and no path list.
      await expect(body.locator('.glass-msg-user')).toHaveCount(2);
      await expect(body.locator('.glass-msg-user').first()).toContainText(
        'Ship the Stripe billing flow'
      );
      // A reply sent from the inbox names the item it was about, as in the chat.
      await expect(
        body.getByRole('link', { name: /^Open the inbox item: Which environment/ })
      ).toBeVisible();
      await expect(body.getByRole('button', { name: /^Open vat-rates\.csv/ })).toBeVisible();
      await expect(body.getByText(/workspaces\/\.private/)).toHaveCount(0);
      // What SAM wrote to the agent is not drawn as the reader's own words.
      await expect(
        body.getByText('Your earlier question was answered: Staging first')
      ).toBeVisible();
      await expect(body.getByText('Show system context')).toBeVisible();
      await expect(body.getByText(/Reminder from SAM/)).toBeHidden();
      // The reply is markdown: a list, a table and a code block.
      await expect(body.getByRole('table')).toBeVisible();
      await expect(body.getByRole('listitem').filter({ hasText: 'reverse-charge' })).toBeVisible();
      await expect(body.locator('pre').filter({ hasText: 'resolveVatRate' })).toBeVisible();
      await expect(body.getByText('| --- |')).toHaveCount(0);
      // The cut reply says so and points at the chat.
      const cut = body.getByTestId('inbox-context-cut');
      await expect(cut).toHaveCount(1);
      await expect(cut.getByRole('link', { name: 'Read it in the chat' })).toHaveAttribute(
        'href',
        /\/projects\/p-billing\/chat\//
      );
      // A message that cannot be told apart safely is a plain line, not anyone's bubble.
      await expect(body.getByText('This message can’t be shown here.')).toBeVisible();
      await expect(body.getByText(/a very long answer/)).toHaveCount(0);
      await expect(body.getByTestId('inbox-context-tool-runs')).toHaveText('At least 41 tool runs');
      await expect(body.getByTestId('inbox-context-more')).toContainText(
        'More happened since it asked.'
      );
      // A picture on another site is a link; opening Context asked that site for nothing.
      await expect(body.getByRole('link', { name: 'Rates by region' })).toHaveAttribute(
        'href',
        REMOTE_PICTURE
      );
      await expect(body.locator(`img[src="${REMOTE_PICTURE}"]`)).toHaveCount(0);
      expect(toOtherSites).toEqual([]);
      // Reading back only: a message's own actions stay in the chat.
      await expect(body.getByRole('button', { name: 'Copy message' })).toHaveCount(0);
      await expect(body.getByRole('button', { name: 'Message info' })).toHaveCount(0);
      // On a phone the open panel takes the width under the agent's avatar too.
      const panel = await body.boundingBox();
      const title = await page
        .getByTestId('inbox-ask')
        .getByRole('heading', { level: 2 })
        .boundingBox();
      if (viewport.isMobile) expect(panel!.x).toBeLessThan(title!.x - 30);
      else expect(Math.abs(panel!.x - title!.x)).toBeLessThan(4);

      await assertNoOverflow(page);
      await assertNoClippedOverflow(page);
      await expectTurnsInsidePanel(page);
      await screenshot(page, 'inbox-context-rich');
      // Centred, so the folded prompt above the reply and the notice under it are both in view
      // where the reply is short enough, and the capture is not the one above again.
      await body
        .getByText('Your earlier question was answered: Staging first')
        .evaluate((element) => element.scrollIntoView({ block: 'center' }));
      await screenshot(page, 'inbox-context-sam-messages');
      // The wide table and the long code line scroll inside their own boxes.
      await body.getByRole('table').scrollIntoViewIfNeeded();
      await screenshot(page, 'inbox-context-table');
      await cut.evaluate((element) => element.scrollIntoView({ block: 'center' }));
      await screenshot(page, 'inbox-context-cut');
      await body.getByTestId('inbox-context-tool-runs').scrollIntoViewIfNeeded();
      await screenshot(page, 'inbox-context-since');
    });

    test('a picture sent with a message opens from the Context', async ({ page }) => {
      const body = await openContext(page, WITH_PICTURE, (target) =>
        target.route('**/api/projects/*/sessions/*/attachments/*', (route) =>
          route.fulfill({
            status: 200,
            // A drawn picture stands in for the PNG's bytes.
            contentType: 'image/svg+xml',
            body: route.request().method() === 'HEAD' ? '' : CHART_SVG,
          })
        )
      );

      const tile = body.getByRole('button', { name: /^Open rates-chart\.png/ });
      await tile.scrollIntoViewIfNeeded();
      // The tile's picture is decorative (the button carries the name), so it has no img role.
      await expect(tile.locator('img')).toBeVisible();
      await screenshot(page, 'inbox-context-picture');
      await tile.click();
      const viewer = page.getByTestId('sent-attachment-viewer');
      await expect(viewer.getByRole('heading', { name: chart.filename })).toBeVisible();
      await expect(viewer.getByAltText(chart.filename)).toBeVisible();
      await assertNoOverflow(page);
      await screenshot(page, 'inbox-context-picture-open');
    });

    test('forty messages', async ({ page }) => {
      const body = await openContext(page, {
        before: messages(40),
        since: { messages: [], activityCount: 0, truncated: false },
      });

      await expect(body.getByTestId('inbox-context-turn')).toHaveCount(40);
      await expect(body.getByText('Nothing yet.')).toBeVisible();
      await assertNoOverflow(page);
      await assertNoClippedOverflow(page);
      await expectTurnsInsidePanel(page);
      await screenshot(page, 'inbox-context-many');
      // Forty messages down, the Context folds from its end and focus returns to its button.
      const hide = body.getByRole('button', { name: 'Hide context' });
      await hide.scrollIntoViewIfNeeded();
      await screenshot(page, 'inbox-context-end');
      await hide.click();
      await expect(page.getByTestId('inbox-context-messages')).toHaveCount(0);
      const toggle = page.getByRole('button', { name: /^Context/ });
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(toggle).toBeFocused();
      await expect(toggle).toBeInViewport();
    });

    test('one message and nothing since', async ({ page }) => {
      const body = await openContext(page, {
        before: messages(1),
        since: { messages: [], activityCount: 0, truncated: false },
      });

      await expect(body.getByTestId('inbox-context-turn')).toHaveCount(1);
      await expect(body.getByText('Nothing yet.')).toBeVisible();
      await assertNoOverflow(page);
      await assertNoClippedOverflow(page);
      await screenshot(page, 'inbox-context-empty-since');
    });
  });
}
