/**
 * Visual audit for an inbox item's Context drawn by the chat's renderer (inbox v2 slice 5), at
 * 375px and 1280px.
 *
 * Mock and stress data: a reply with a list, an eight-column table, a code block with a
 * 160-character line and a 220-character unbroken link; a message SAM delivered; a prompt SAM
 * injected; a message sent with a file; a reply the server cut; 40 messages; an item with one
 * message and nothing since.
 */
import { buildSamNotice, SAM_NOTICE_METADATA_KEY } from '@simple-agent-manager/shared';
import { expect, type Page, test } from '@playwright/test';

import { assertNoClippedOverflow, assertNoOverflow, screenshot } from './audit-helpers';
import {
  generatedFileList,
  type InboxMockState,
  KIND_ITEMS,
  setupInboxMocks,
} from './inbox-fixtures';

const REF = 'ask:q-vat';
const NOW = Date.now();
const MIN = 60_000;

const LONG_LINK = `https://example.com/reports/${'quarterly-billing-export-'.repeat(8)}final`;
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
].join('\n');

const csv = { uploadId: 'U-CSV', filename: 'vat-rates.csv', size: 561, contentType: 'text/csv' };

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

async function openContext(page: Page, context: unknown) {
  await setupInboxMocks(page, state(context));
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
      const body = await openContext(page, RICH);

      // The person's message is their bubble, with its file as a card and no path list.
      await expect(body.locator('.glass-msg-user')).toHaveCount(1);
      await expect(body.locator('.glass-msg-user')).toContainText('Ship the Stripe billing flow');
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
      await expect(body.getByTestId('inbox-context-cut')).toHaveCount(1);
      await expect(body.getByRole('link', { name: 'Read it in the chat' })).toHaveAttribute(
        'href',
        /\/projects\/p-billing\/chat\//
      );
      await expect(body.getByTestId('inbox-context-tool-runs')).toHaveText('41 tool runs and more');

      await assertNoOverflow(page);
      await assertNoClippedOverflow(page);
      await expectTurnsInsidePanel(page);
      await screenshot(page, 'inbox-context-rich');
      await body.getByText('Show system context').scrollIntoViewIfNeeded();
      await screenshot(page, 'inbox-context-sam-messages');
      // The wide table and the long code line scroll inside their own boxes.
      await body.getByRole('table').scrollIntoViewIfNeeded();
      await screenshot(page, 'inbox-context-table');
      await body.getByTestId('inbox-context-tool-runs').scrollIntoViewIfNeeded();
      await screenshot(page, 'inbox-context-since');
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
