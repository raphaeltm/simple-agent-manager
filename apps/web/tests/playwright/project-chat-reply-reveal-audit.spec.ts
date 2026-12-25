import { expect, type Page, test, type WebSocketRoute } from '@playwright/test';

import { assertNoOverflow, screenshot, setupProjectChatMocks } from './audit-helpers';

const projectId = 'reveal-audit-project';
const sessionId = 'reveal-audit-session';
const SENTENCE = 'The scheduler reads the **reservation** before it places the workspace. ';
/** On screen when the batch arrives: headings, a list, code, and enough text to scroll. */
const SHOWN = [
  '## What I found',
  SENTENCE.repeat(8),
  '1. First\n   - nested `code`\n2. Second',
  '```ts\nconst reserved = await sumReservations(node.id);\n```',
  SENTENCE.repeat(8),
].join('\n\n');
const LONG_URL = 'https://example.com/a/very/long/path/'.repeat(6);
const BATCH = `\n\n| Node | Free |\n| - | - |\n| node-1 | 2 GB |\n\n日本語 🙂 <script>literal</script> ${LONG_URL}\n\n${SENTENCE.repeat(5)}Last words.`;

/** The live reply's text length, sampled on every frame so a one-frame collapse is caught. */
async function watchReply(page: Page) {
  await page.evaluate(() => {
    const lengths: number[] = [];
    (window as unknown as { replyLengths: number[] }).replyLengths = lengths;
    const sample = () => {
      lengths.push(
        document.querySelector('[data-comment-anchor] .prose')?.textContent?.length ?? 0
      );
      requestAnimationFrame(sample);
    };
    sample();
  });
  return () => page.evaluate(() => (window as unknown as { replyLengths: number[] }).replyLengths);
}

test('a reply on screen keeps its text and place while a new batch is typed', async ({ page }) => {
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/api\/projects\/[^/]+\/sessions\/ws/, (ws) => {
    if (new URL(ws.url()).searchParams.get('sessionId') === sessionId) socket = ws;
    ws.onMessage((raw) => {
      if (JSON.parse(String(raw)).type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
    });
  });
  await setupProjectChatMocks(page, {
    projectId,
    project: {
      id: projectId,
      name: 'Reveal audit',
      repository: 'example/audit',
      repoProvider: 'github',
    },
    session: {
      id: sessionId,
      workspaceId: null,
      taskId: null,
      topic: 'A reply in progress',
      status: 'active',
      messageCount: 1,
      startedAt: Date.now() - 1000,
      lastMessageAt: Date.now(),
      createdAt: 100,
      updatedAt: 100,
      endedAt: null,
      cleanupAt: null,
      isIdle: false,
      agentCompletedAt: null,
      agentSessionId: null,
      viewerAccess: 'owner',
      agentType: 'openai-codex',
    },
    messages: [
      {
        id: 'reply',
        sessionId,
        role: 'assistant',
        content: SHOWN,
        toolMetadata: null,
        createdAt: 100,
        sequence: 1,
      },
    ],
  });
  await page.goto(`/projects/${projectId}/chat/${sessionId}`);
  await expect(page.getByRole('heading', { name: 'What I found' })).toBeVisible();
  await expect.poll(() => socket !== undefined).toBe(true);
  await page.waitForTimeout(500);

  const scroller = page.locator('[data-sam-conversation-scroller]');
  const scrollTop = () => scroller.evaluate((element) => element.scrollTop);
  const placeBefore = await scrollTop();
  const readLengths = await watchReply(page);
  const send = (type: string, payload: object) => socket!.send(JSON.stringify({ type, payload }));

  // The VM agent reports `prompting` again about once a minute; the next batch follows it.
  send('session.activity', { sessionId, activity: 'prompting', promptStartedAt: Date.now() });
  send('message.append', {
    id: 'reply',
    sessionId,
    content: BATCH,
    offset: SHOWN.length,
    revision: SHOWN.length + BATCH.length,
  });
  await expect(page.locator('.streaming-cursor')).toBeVisible();
  await expect(page.getByText('Last words.')).toBeAttached({ timeout: 3_000 });
  await expect(page.locator('.streaming-cursor')).toHaveCount(0);

  const lengths = await readLengths();
  const before = lengths[0]!;
  expect(before).toBeGreaterThan(1_000);
  expect(Math.min(...lengths)).toBe(before);
  // Typed, not dumped: several sizes were on screen between the first and the last.
  expect(new Set(lengths).size).toBeGreaterThan(4);
  expect(await scrollTop()).toBeGreaterThanOrEqual(placeBefore);
  await assertNoOverflow(page);
  await screenshot(page, 'reply-reveal-finished');
  await scroller.evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
  await expect(page.getByText('Last words.')).toBeVisible();
  await assertNoOverflow(page);
  await screenshot(page, 'reply-reveal-finished-end');
});
