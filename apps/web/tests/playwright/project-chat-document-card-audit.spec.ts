import { expect, type Locator, type Page, type Route, test } from '@playwright/test';

import { assertNoOverflow, screenshot, setupProjectChatMocks } from './audit-helpers';
import { buildPdf, WEBM_CLIP, WEBM_CLIP_SECONDS } from './fixtures/file-card-media';

const PROJECT_ID = 'proj-doc-1';
const SESSION_ID = 'sess-doc-cards';

// 1x1 transparent PNG so the inline image thumbnail actually loads.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

const MARKDOWN_BODY = [
  '# How authentication works',
  '',
  'SAM issues a short-lived JWT on login and refreshes it via the session cookie.',
  '',
  '## Token refresh',
  '',
  'The refresh happens in a Durable Object so concurrent workspaces cannot race.',
  '',
  '- Step 1: validate the stored refresh token',
  '- Step 2: exchange it for a new access token',
  '- Step 3: persist the rotated token',
].join('\n');

const MOCK_PROJECT = {
  id: PROJECT_ID,
  name: 'Document Card Audit',
  repository: 'user/doc-card-audit',
  repoProvider: 'github',
  createdAt: '2026-07-03T00:00:00Z',
  updatedAt: '2026-07-03T00:00:00Z',
};

const MOCK_SESSION = {
  id: SESSION_ID,
  workspaceId: null,
  taskId: null,
  topic: 'Document cards',
  status: 'stopped',
  messageCount: 7,
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now() - 5_000,
  endedAt: Date.now() - 5_000,
  cleanupAt: null,
  isIdle: false,
  agentCompletedAt: null,
  agentSessionId: null,
  viewerAccess: 'owner',
  agentType: 'claude-code',
};

/** Build a completed library tool message carrying card metadata. */
function docToolMsg(opts: {
  id: string;
  sequence: number;
  toolName: string;
  rawInput: Record<string, unknown>;
  result: Record<string, unknown>;
}) {
  return {
    id: opts.id,
    sessionId: SESSION_ID,
    role: 'tool',
    content: '(tool update)',
    toolMetadata: {
      toolCallId: opts.id,
      status: 'completed',
      toolName: opts.toolName,
      rawInput: opts.rawInput,
      rawOutput: [{ type: 'text', text: JSON.stringify(opts.result) }],
    },
    createdAt: Date.now() - 40_000 + opts.sequence * 1000,
    sequence: opts.sequence,
  };
}

/**
 * Codex persists library tool calls with a `<server>/<tool>` slash title and NO
 * explicit toolName; the result JSON lives in the message content (no dedicated
 * rawOutput). This is the exact production regression shape — the card must be
 * recovered from the title + content.
 */
function codexReconstructMsg(opts: {
  id: string;
  sequence: number;
  title: string;
  content: string;
}) {
  return {
    id: opts.id,
    sessionId: SESSION_ID,
    role: 'tool',
    content: opts.content,
    toolMetadata: {
      toolCallId: opts.id,
      status: 'completed',
      title: opts.title,
      // No toolName, no rawOutput — recovered from title + content.
    },
    createdAt: Date.now() - 40_000 + opts.sequence * 1000,
    sequence: opts.sequence,
  };
}

const LONG_CAPTION =
  'This is the auth flow explainer written last week. Section 3 (token refresh) is the part that answers your question about why concurrent workspaces were racing on the refresh token — the rest is background context you can skim.';

const MOCK_MESSAGES = [
  {
    id: 'msg-user-1',
    sessionId: SESSION_ID,
    role: 'user',
    content: 'Can you write up how auth works and show me the diagram?',
    toolMetadata: null,
    createdAt: Date.now() - 50_000,
    sequence: 1,
  },
  docToolMsg({
    id: 'md-1',
    sequence: 2,
    toolName: 'mcp__sam-mcp__upload_to_library',
    rawInput: { filePath: '/docs/how-auth-works.md' },
    result: {
      fileId: 'md-1',
      filename: 'how-auth-works.md',
      mimeType: 'text/markdown',
      sizeBytes: 2048,
    },
  }),
  docToolMsg({
    id: 'img-1',
    sequence: 3,
    toolName: 'mcp__sam-mcp__display_from_library',
    rawInput: { fileId: 'img-1', caption: 'The auth sequence diagram' },
    result: {
      fileId: 'img-1',
      filename: 'auth-sequence-diagram.png',
      mimeType: 'image/png',
      sizeBytes: 40000,
    },
  }),
  docToolMsg({
    id: 'pdf-1',
    sequence: 4,
    toolName: 'mcp__sam-mcp__display_from_library',
    rawInput: { fileId: 'pdf-1', caption: LONG_CAPTION },
    result: {
      fileId: 'pdf-1',
      filename: 'security-review-a-very-long-filename-that-should-truncate-gracefully.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 900000,
    },
  }),
  docToolMsg({
    id: 'vid-1',
    sequence: 5,
    toolName: 'mcp__sam-mcp__upload_to_library',
    rawInput: { filePath: '/recordings/login-walkthrough.webm' },
    result: {
      fileId: 'vid-1',
      filename: 'login-walkthrough.webm',
      mimeType: 'video/webm',
      sizeBytes: 6600000,
    },
  }),
  docToolMsg({
    id: 'gone-1',
    sequence: 6,
    toolName: 'mcp__sam-mcp__display_from_library',
    rawInput: { fileId: 'gone-1' },
    result: { error: 'FILE_NOT_FOUND' },
  }),
  {
    id: 'msg-assistant-1',
    sessionId: SESSION_ID,
    role: 'assistant',
    content: 'Done — the write-up and the diagram are above.',
    toolMetadata: null,
    createdAt: Date.now() - 20_000,
    sequence: 7,
  },
];

// Codex session: separate short list so the virtualized mobile view keeps every
// card in the window. Exercises the agent-agnostic recognition fix directly.
const CODEX_MESSAGES = [
  {
    id: 'codex-user-1',
    sessionId: SESSION_ID,
    role: 'user',
    content: 'Render the architecture prototype.',
    toolMetadata: null,
    createdAt: Date.now() - 50_000,
    sequence: 1,
  },
  // Exact real staging sequence from cf-container Codex: the initial call has
  // dotted name metadata + nested arguments, while the completed result row
  // repeats only the call ID/status and stores the document JSON in content.
  {
    id: 'codex-html-start',
    sessionId: SESSION_ID,
    role: 'tool',
    content: '(tool call)',
    toolMetadata: {
      toolCallId: 'codex-html-sparse',
      title: 'mcp.sam-mcp.display_from_library',
      toolName: 'mcp.sam-mcp.display_from_library',
      kind: 'execute',
      status: 'in_progress',
      rawInput: {
        arguments: {
          fileId: 'codex-html',
          caption: 'Basic SAM architecture visualization render test.',
        },
        server: 'sam-mcp',
        tool: 'display_from_library',
      },
    },
    createdAt: Date.now() - 48_000,
    sequence: 2,
  },
  {
    id: 'codex-html-progress',
    sessionId: SESSION_ID,
    role: 'tool',
    content: '(tool update)',
    toolMetadata: { toolCallId: 'codex-html-sparse', status: 'in_progress' },
    createdAt: Date.now() - 47_000,
    sequence: 3,
  },
  {
    id: 'codex-html-done',
    sessionId: SESSION_ID,
    role: 'tool',
    content: JSON.stringify({
      fileId: 'codex-html',
      filename: 'sam-architecture-basic.html',
      mimeType: 'text/html; charset=utf-8',
      sizeBytes: 15357,
      caption: 'Basic SAM architecture visualization render test.',
    }),
    toolMetadata: { toolCallId: 'codex-html-sparse', status: 'completed' },
    createdAt: Date.now() - 46_000,
    sequence: 4,
  },
  // fileId present but no mimeType → icon-only document card (no inline preview).
  codexReconstructMsg({
    id: 'codex-nomime',
    sequence: 5,
    title: 'sam-mcp/display_from_library',
    content: JSON.stringify({
      fileId: 'codex-nomime',
      filename: 'notes-no-mimetype.txt',
      sizeBytes: 42,
    }),
  }),
  // Unusable content → generic fallback, never a broken empty document card.
  codexReconstructMsg({
    id: 'codex-bad',
    sequence: 6,
    title: 'sam-mcp/display_from_library',
    content: 'the file could not be rendered',
  }),
];

async function setupMocks(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('sam-onboarding-wizard-dismissed-test-user', 'true');
  });

  await setupProjectChatMocks(page, {
    projectId: PROJECT_ID,
    project: MOCK_PROJECT,
    session: MOCK_SESSION,
    messages: MOCK_MESSAGES,
  });

  // Preview endpoint: markdown text, a real PNG, a real PDF and a real video per fileId.
  await page.route(/\/library\/[^/]+\/preview/, (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes('/md-1/')) {
      return route.fulfill({ status: 200, contentType: 'text/markdown', body: MARKDOWN_BODY });
    }
    if (path.includes('/img-1/')) {
      return route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    }
    if (path.includes('/pdf-1/')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/pdf',
        body: buildPdf(12, 'Security review'),
      });
    }
    if (path.includes('/vid-1/')) {
      return route.fulfill({ status: 200, contentType: 'video/webm', body: WEBM_CLIP });
    }
    return route.fulfill({ status: 404, body: '' });
  });
}

/** Scrolls the chat up a little at a time until a card is drawn, as a reader would. */
async function wheelUpTo(page: Page, card: Locator) {
  await expect(async () => {
    if (!(await card.isVisible())) await page.mouse.wheel(0, -200);
    await expect(card).toBeVisible({ timeout: 500 });
  }).toPass();
}

async function renderAndAudit(page: Page, name: string) {
  await page.goto(`/projects/${PROJECT_ID}/chat/${SESSION_ID}`);

  // Every document tool call renders as its own card (upload/display/tombstone). The chat opens
  // at its newest message and draws only the messages near the screen: the end first.
  await expect(page.getByText(/No longer in the library/)).toBeVisible();
  // The video shows one frame with its length, and is not playing.
  const video = page.getByRole('button', { name: 'Open login-walkthrough.webm' });
  const frame = video.getByTestId('file-video-frame');
  await expect
    .poll(() => frame.evaluate((el) => (el as HTMLVideoElement).videoWidth))
    .toBeGreaterThan(0);
  await expect(video.getByTestId('file-video-length')).toHaveText(`0:0${WEBM_CLIP_SECONDS}`);
  expect(await frame.evaluate((el) => (el as HTMLVideoElement).paused)).toBe(true);
  // The PDF is the card above. On a short screen (375x667) it is not drawn until the reader
  // gets near it, so go up to it the way a reader does.
  const pdf = page.getByRole('button', { name: /Open security-review.*\.pdf/ });
  await video.hover();
  await wheelUpTo(page, pdf);
  // A cover is drawn only for a card on screen: the first page as decoded pixels, not just an
  // element. The card says how many pages the file has.
  await pdf.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      pdf.getByTestId('file-pdf-cover').evaluate((el) => (el as HTMLImageElement).naturalWidth)
    )
    .toBeGreaterThan(0);
  await expect(pdf.getByTestId('file-facts')).toHaveText('PDF · 12 pages · 879 KB');

  await screenshot(page, name);
  await assertNoOverflow(page);

  // Then up to the first cards, the way a reader gets there.
  await pdf.hover();
  await wheelUpTo(page, page.getByRole('button', { name: 'Open auth-sequence-diagram.png' }));
  // Caption renders with the display card.
  await expect(page.getByText('The auth sequence diagram')).toBeVisible();
  await wheelUpTo(page, page.getByRole('button', { name: 'Open how-auth-works.md' }));
  // Markdown source preview fetched and clamped inline.
  await expect(page.getByText(/# How authentication works/)).toBeVisible();
  await screenshot(page, `${name}-top`);
  await assertNoOverflow(page);
}

async function setupCodexMocks(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('sam-onboarding-wizard-dismissed-test-user', 'true');
  });
  await setupProjectChatMocks(page, {
    projectId: PROJECT_ID,
    project: MOCK_PROJECT,
    session: MOCK_SESSION,
    messages: CODEX_MESSAGES,
  });
}

async function renderAndAuditCodex(page: Page, name: string) {
  await page.goto(`/projects/${PROJECT_ID}/chat/${SESSION_ID}`);

  // Slash-title Codex library call is recovered as a DocumentCard (the fix).
  await expect(
    page.getByRole('button', { name: 'Open sam-architecture-basic.html' })
  ).toBeVisible();
  await expect(page.getByText('Basic SAM architecture visualization render test.')).toBeVisible();
  // fileId without mimeType still renders as an (icon-only) document card.
  await expect(page.getByRole('button', { name: 'Open notes-no-mimetype.txt' })).toBeVisible();
  // Unusable content → generic tool card, so no openable document button for it.
  expect(await page.getByRole('button', { name: /Open .*could not be rendered/ }).count()).toBe(0);

  await screenshot(page, name);
  await assertNoOverflow(page);
}

test.describe('Project Chat Document Cards — Mobile', () => {
  test('renders tiered document cards without overflow', async ({ page }) => {
    await setupMocks(page);
    await renderAndAudit(page, 'project-chat-document-cards-mobile');
  });
});

test.describe('Project Chat Document Cards — Desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

  test('renders tiered document cards without overflow', async ({ page }) => {
    await setupMocks(page);
    await renderAndAudit(page, 'project-chat-document-cards-desktop');
  });
});

test.describe('Codex slash-title document cards — Mobile', () => {
  test('recovers the DocumentCard and falls back on bad payloads', async ({ page }) => {
    await setupCodexMocks(page);
    await renderAndAuditCodex(page, 'project-chat-codex-document-cards-mobile');
  });
});

test.describe('Codex slash-title document cards — Desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

  test('recovers the DocumentCard and falls back on bad payloads', async ({ page }) => {
    await setupCodexMocks(page);
    await renderAndAuditCodex(page, 'project-chat-codex-document-cards-desktop');
  });
});
