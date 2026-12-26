/**
 * Visual audit for files a person sent (inbox v2 slice 4), at 375px and 1280px: under their
 * reply in the inbox and under their message in the chat, opened again in the viewer, a file
 * that is gone, and a recording in the Library preview.
 *
 * Mock and stress data: a reply written in Markdown with a long unbroken link and a picture
 * from another site; a picture, a
 * tall phone screenshot, a three-page PDF, a video, a recording, a CSV with a 70-character
 * name, an archive, and a file whose copy is gone (404); a reply with 20 files; a message that
 * was only files.
 */
import { expect, type Page, test } from '@playwright/test';

import {
  assertNoClippedOverflow,
  assertNoOverflow,
  makeIdleSessionState,
  makeMockProject,
  makeMockUser,
  screenshot,
  setupSleepingChatMocks,
} from './audit-helpers';
import { buildPdf, WEBM_CLIP } from './fixtures/file-card-media';
import {
  conversation,
  file,
  FILE_CONVERSATIONS,
  FILES,
  fileState,
  item,
  picture,
  response,
  setupInboxFileMocks,
} from './inbox-files-updates-fixtures';
import { generatedFileList, INBOX_USER } from './inbox-fixtures';

// The service worker would answer a picture's read itself, past the route mocks. Full Chromium
// rather than the default headless shell, which has no PDF viewer and downloads PDFs instead.
test.use({ channel: 'chromium', serviceWorkers: 'block' });

const CHROMIUM_PDF_VIEWER = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai';

/** One second of silence: a recording the browser can really play. */
function wav(seconds: number): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(rate * seconds, 128);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

interface Sent {
  uploadId: string;
  filename: string;
  size: number;
  contentType: string;
}
const sent = (uploadId: string, filename: string, size: number, contentType: string): Sent => ({
  uploadId,
  filename,
  size,
  contentType,
});

const PICTURE = sent('u-chart', 'retry-graph-week-46.png', 240_000, 'image/png');
const PHONE = sent('u-phone', 'IMG_2041.png', 1_900_000, 'image/png');
const PDF = sent('u-pdf', 'inbox-v2-proposal.pdf', 2_560_000, 'application/pdf');
const VIDEO = sent('u-video', 'walkthrough.webm', 6_600_000, 'video/webm');
const AUDIO = sent('u-audio', 'voice-memo.wav', 1_100_000, 'audio/wav');
const CSV = sent(
  'u-csv',
  'a-very-long-attachment-file-name-from-the-ops-export-2026-11-19.csv',
  1_800_000,
  'text/csv'
);
const ZIP = sent('u-zip', 'logs.zip', 9_400_000, 'application/zip');
const GONE = sent('u-gone', 'old-screenshot.png', 310_000, 'image/png');
const MIXED = [PICTURE, PHONE, PDF, VIDEO, AUDIO, CSV, ZIP, GONE];
const MANY = Array.from({ length: 20 }, (_, index) =>
  index % 3 === 0
    ? sent(`u-many-${index}`, `screenshot-${index + 1}.png`, 180_000 + index, 'image/png')
    : sent(`u-many-${index}`, `export-part-${index + 1}.csv`, 40_000 * (index + 1), 'text/csv')
);

/** What the kept copy of each upload id answers with. */
const BODIES: Record<string, { type: string; body: string | Buffer }> = {
  'u-chart': { type: 'image/svg+xml', body: picture(1200, 700, '#1f6f5b', 'Retries, week 46') },
  'u-phone': { type: 'image/svg+xml', body: picture(750, 1624, '#3b4f8f', 'Phone') },
  'u-pdf': { type: 'application/pdf', body: buildPdf(3, 'Inbox v2 proposal') },
  'u-video': { type: 'video/webm', body: WEBM_CLIP },
  'u-audio': { type: 'audio/wav', body: wav(1) },
};

async function mockSentFiles(page: Page) {
  await page.route('**/api/projects/*/sessions/*/attachments/*', (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split('/').pop()!;
    const head = route.request().method() === 'HEAD';
    if (id === GONE.uploadId) return route.fulfill({ status: 404, body: head ? '' : '{}' });
    const found =
      BODIES[id] ??
      (id.startsWith('u-many-')
        ? { type: 'image/svg+xml', body: picture(400, 300, '#7a4b2a', id.slice(7)) }
        : null);
    if (url.searchParams.has('download')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/octet-stream',
        headers: { 'Content-Disposition': 'attachment' },
        body: head ? '' : 'file',
      });
    }
    if (!found) return route.fulfill({ status: 400, body: head ? '' : '{}' });
    return route.fulfill({ status: 200, contentType: found.type, body: head ? '' : found.body });
  });
}

const MARKDOWN_REPLY = `**Use the second layout**, with two changes:

- keep the legend under the chart
- drop the *weekly* toggle

Raw log line: https://logs.example.com/a/very/long/unbroken/path/segment/that/should/never/push/the/layout/sideways
Second line, typed right under the first.

![a picture from another site](https://elsewhere.example/pixel.png)`;

const SENT_ITEM = item({
  ref: 'ask:sent',
  sessionId: 's-sent',
  title: 'Which layout should the retry report use?',
  body: 'Two layouts are in the Library. Tell me which one to build out.',
});
const AUDIO_ITEM = item({
  ref: 'ask:audio',
  sessionId: 's-audio',
  title: 'The narration for the walkthrough is ready',
  body: 'Listen to the take and tell me if the pace is right.',
});
Object.assign(FILES, {
  FAUDIO: {
    filename: 'narration-take-3.wav',
    mimeType: 'audio/wav',
    sizeBytes: 1_100_000,
    body: wav(1),
  },
});
const personReply = (id: string, content: string, minutes: number, attachments: Sent[]) => ({
  id,
  content,
  createdAt: Date.now() - minutes * 60_000,
  userId: INBOX_USER.user.id,
  attachments,
});
FILE_CONVERSATIONS['ask:sent'] = conversation({
  replies: [
    personReply('r-mixed', `${MARKDOWN_REPLY}${generatedFileList(MIXED)}`, 30, MIXED),
    personReply('r-many', `All twenty exports are here.${generatedFileList(MANY)}`, 12, MANY),
    personReply('r-files-only', generatedFileList([PICTURE]), 4, [PICTURE]),
  ],
  responses: [response('c-sent', 'Thanks. I will build the second layout.', 20)],
});
FILE_CONVERSATIONS['ask:audio'] = conversation({
  responses: [response('c-audio', 'Take 3 is the cleanest.', 8, [file('FAUDIO', 'Narration')])],
});

async function openInboxItem(page: Page, ref: string) {
  const state = fileState();
  state.items = [SENT_ITEM, AUDIO_ITEM, ...state.items];
  await setupInboxFileMocks(page, state);
  await mockSentFiles(page);
  await page.goto(`/inbox?${new URLSearchParams({ item: ref, project: 'p-billing' }).toString()}`);
  await expect(page.getByTestId('inbox-conversation')).toBeVisible();
}

const CHAT_USER = makeMockUser({
  email: 'test@example.com',
  name: 'Test User',
  sessionId: 'session-test-1',
  userId: 'user-test-1',
});
const CHAT_SESSION = {
  id: 's-sent',
  projectId: 'proj-test-1',
  taskId: 'task-s-sent',
  topic: 'Retry report layout',
  status: 'active',
  workspaceId: null,
  nodeId: null,
  branch: 'sam/retry-report',
  startedAt: Date.parse('2026-01-15T10:00:00Z'),
  lastMessageAt: Date.parse('2026-01-15T10:40:00Z'),
  createdAt: Date.parse('2026-01-15T10:00:00Z'),
  updatedAt: Date.parse('2026-01-15T10:40:00Z'),
  stoppedAt: null,
  viewerAccess: 'owner',
};
let clock = Date.parse('2026-01-15T10:00:00Z');
function message(
  id: string,
  role: 'user' | 'assistant',
  content: string,
  toolMetadata: Record<string, unknown> | null = null
) {
  clock += 60_000;
  return {
    id,
    sessionId: 's-sent',
    role,
    content,
    toolMetadata,
    createdAt: clock,
    sequence: clock,
  };
}
const CHAT_MESSAGES = [
  message('m1', 'user', generatedFileList(MANY), { userId: 'user-test-1', attachments: MANY }),
  message('a1', 'assistant', 'All twenty parts are in the workspace.'),
  message('m2', 'user', `Build the retry report from these.${generatedFileList(MIXED)}`, {
    userId: 'user-test-1',
    attachments: MIXED,
  }),
  message('a2', 'assistant', 'Got them. The proposal and the graph are enough to start.'),
];

async function openChat(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem('sam-onboarding-wizard-dismissed-user-test-1', 'true');
  });
  await setupSleepingChatMocks(page, {
    user: CHAT_USER,
    project: makeMockProject(),
    session: CHAT_SESSION,
    messages: CHAT_MESSAGES,
    state: makeIdleSessionState(),
  });
  await mockSentFiles(page);
  await page.goto('/projects/proj-test-1/chat/s-sent');
  await expect(page.getByTestId('sent-attachments').first()).toBeVisible({ timeout: 10_000 });
}

async function check(page: Page, name: string) {
  await assertNoOverflow(page);
  await assertNoClippedOverflow(page);
  await screenshot(page, name);
}

/** Every card of a list sits inside the element that holds the conversation. */
async function expectCardsInside(page: Page, holder: ReturnType<Page['locator']>) {
  const box = (await holder.boundingBox())!;
  for (const card of await page
    .getByTestId('sent-attachment')
    .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect))) {
    expect(card.left).toBeGreaterThanOrEqual(box.x - 1);
    expect(card.right).toBeLessThanOrEqual(box.x + box.width + 1);
  }
}

for (const viewport of [
  { label: 'mobile', width: 375, height: 667, isMobile: true },
  { label: 'desktop', width: 1280, height: 800, isMobile: false },
] as const) {
  test.describe(`Sent attachments — ${viewport.label}`, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: viewport.isMobile,
      hasTouch: viewport.isMobile,
    });

    test('an inbox reply shows its Markdown and its files as cards', async ({ page }) => {
      const outside: string[] = [];
      page.on('request', (request) => {
        if (request.url().includes('elsewhere.example')) outside.push(request.url());
      });
      await openInboxItem(page, 'ask:sent');
      const replies = page.getByTestId('inbox-reply');
      await expect(replies).toHaveCount(3);
      const mixed = replies.first();
      await mixed.scrollIntoViewIfNeeded();
      await expect(mixed.getByText('Use the second layout')).toBeVisible();
      await expect(
        mixed.getByRole('listitem').filter({ hasText: 'keep the legend' })
      ).toBeVisible();
      await expect(page.getByText(/Attached Files/)).toHaveCount(0);
      // A picture from another site is a link the reader may follow, never loaded for them.
      await expect(mixed.getByRole('link', { name: 'a picture from another site' })).toBeVisible();
      expect(outside).toEqual([]);
      await expect(mixed.getByTestId('sent-attachment')).toHaveCount(MIXED.length);
      // The picture and the PDF's cover are drawn from the kept copies.
      await expect(
        mixed.getByRole('button', { name: /^Open retry-graph-week-46\.png/ }).locator('img')
      ).toBeVisible();
      await expect(mixed.getByTestId('file-pdf-cover')).toBeVisible({ timeout: 15_000 });
      await expect(mixed.getByText('PDF · 3 pages · 2.4 MB')).toBeVisible();
      await expectCardsInside(page, page.getByTestId('inbox-conversation'));
      await check(page, `sent-inbox-reply-mixed-${viewport.label}`);

      await replies.nth(1).scrollIntoViewIfNeeded();
      await expect(replies.nth(1).getByTestId('sent-attachment')).toHaveCount(20);
      await expectCardsInside(page, page.getByTestId('inbox-conversation'));
      await check(page, `sent-inbox-reply-many-${viewport.label}`);
      // A reply that was only files has no empty bubble.
      await expect(replies.nth(2).getByTestId('inbox-reply-text')).toHaveCount(0);
      await expect(replies.nth(2).getByTestId('sent-attachment')).toHaveCount(1);
    });

    test('a sent file opens again: picture, PDF, video, recording, download, gone', async ({
      page,
    }) => {
      // One walk through six files, with five full-page screenshots and the browser's PDF
      // viewer: 12.6 s to 15.2 s on a CI runner, against the 15 s default.
      test.setTimeout(45_000);
      await openInboxItem(page, 'ask:sent');
      const mixed = page.getByTestId('inbox-reply').first();
      await mixed.getByRole('button', { name: /^Open retry-graph-week-46\.png/ }).click();
      const viewer = page.getByTestId('sent-attachment-viewer');
      await expect(viewer.getByRole('heading', { name: PICTURE.filename })).toBeVisible();
      await expect(viewer.getByAltText(PICTURE.filename)).toBeVisible();
      // The whole conversation is one gallery: this reply's files, then the two later replies'.
      await expect(viewer.getByText(`1 of ${MIXED.length + MANY.length + 1}`)).toBeVisible();
      await check(page, `sent-viewer-picture-${viewport.label}`);

      // Pictures come first, then the other files, and the viewer pages in that order.
      const next = viewer.getByRole('button', { name: 'Next attachment' });
      await next.click();
      await expect(viewer.getByAltText(PHONE.filename)).toBeVisible();
      await next.click();
      await expect(viewer.getByText('No longer available')).toBeVisible();
      // Liveness beside the absence: the frame names the file, and the rest still open.
      await expect(viewer.getByRole('heading', { name: GONE.filename })).toBeVisible();
      await expect(viewer.getByTestId('sent-attachment-download')).toHaveCount(0);
      await check(page, `sent-viewer-gone-${viewport.label}`);
      await next.click();
      await expect(viewer.getByTitle(`Preview of ${PDF.filename}`)).toBeVisible();
      // The frame is the browser's own PDF viewer, and the loading mark is gone.
      await expect
        .poll(() => page.frames().some((frame) => frame.url().startsWith(CHROMIUM_PDF_VIEWER)), {
          timeout: 15_000,
        })
        .toBe(true);
      await expect(viewer.getByRole('status', { name: 'Loading' })).toHaveCount(0);
      await page.waitForTimeout(1_000);
      await check(page, `sent-viewer-pdf-${viewport.label}`);
      await next.click();
      await expect(viewer.getByTestId('video-preview')).toBeVisible();
      await next.click();
      await expect(viewer.getByTestId('audio-preview')).toBeVisible();
      await check(page, `sent-viewer-audio-${viewport.label}`);
      await next.click();
      // The long CSV name wraps in the header; the file is a download.
      await expect(viewer.getByRole('heading', { name: CSV.filename })).toBeVisible();
      await expect(viewer.getByText('Download it to open it.')).toBeVisible();
      // One download on the screen, in the body, at a size a thumb can hit.
      const download = viewer.getByRole('link', { name: `Download ${CSV.filename}` });
      await expect(download).toHaveCount(1);
      const box = await download.boundingBox();
      expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(44);
      await check(page, `sent-viewer-download-${viewport.label}`);
      await viewer.getByRole('button', { name: 'Close preview' }).click();
      await expect(viewer).toHaveCount(0);
    });

    test('a chat message shows its files under it, not the agent’s list of paths', async ({
      page,
    }) => {
      await openChat(page);
      const log = page.getByRole('log', { name: 'Conversation' });
      const mixed = page.getByRole('list', { name: 'Files sent with this message' }).last();
      await expect(page.getByText('Build the retry report from these.')).toBeVisible();
      await expect(page.getByText(/Attached Files/)).toHaveCount(0);
      await expect(mixed.getByTestId('sent-attachment')).toHaveCount(MIXED.length);
      await mixed.scrollIntoViewIfNeeded();
      await expect(mixed.getByTestId('file-pdf-cover')).toBeVisible({ timeout: 15_000 });
      await expect(
        mixed.getByRole('button', { name: /^Open retry-graph-week-46\.png/ }).locator('img')
      ).toBeVisible();
      await expectCardsInside(page, log);
      await check(page, `sent-chat-message-mixed-${viewport.label}`);

      await mixed.getByRole('button', { name: /^Open walkthrough\.webm/ }).click();
      const viewer = page.getByTestId('sent-attachment-viewer');
      await expect(viewer.getByTestId('video-preview')).toBeVisible();
      await check(page, `sent-chat-viewer-video-${viewport.label}`);
      await viewer.getByRole('button', { name: 'Close preview' }).click();

      // The earlier message was only files: twenty of them, and no empty bubble. The list of
      // messages draws what is near the screen, so scroll back to it.
      const firstOfMany = page.getByRole('button', { name: /^Open screenshot-1\.png/ });
      await log.hover();
      for (let turn = 0; turn < 12 && !(await firstOfMany.isVisible()); turn += 1) {
        await page.mouse.wheel(0, -500);
        await page.waitForTimeout(150);
      }
      await expect(firstOfMany).toBeVisible();
      const many = page.getByRole('list', { name: 'Files sent with this message' }).first();
      await expect(many.getByTestId('sent-attachment')).toHaveCount(20);
      await expectCardsInside(page, log);
      await check(page, `sent-chat-message-many-${viewport.label}`);
    });

    test('a recording in the Library plays in the preview', async ({ page }) => {
      await openInboxItem(page, 'ask:audio');
      await page
        .getByRole('link', { name: /^Open Narration/ })
        .first()
        .click();
      await expect(page.getByTestId('audio-preview')).toBeVisible();
      await check(page, `library-audio-preview-${viewport.label}`);
    });
  });
}
