import { expect, test } from '@playwright/test';

import { assertNoOverflow } from './audit-helpers';
import { setupLiveChat } from './live-chat-fixture';

const projectId = 'append-audit-project';
const sessionId = 'append-audit-session';
const first = 'A streamed reply 🙂';
const longUrl = 'https://example.com/a/very/long/path/'.repeat(6);
const suffix =
  '\n\nUnicode 日本語 and **bold text** stay visible. <script>literal</script> ' + longUrl;

test('canonical appends stream once, retain their anchor, and survive reload', async ({
  page,
}, info) => {
  const message = {
    id: 'canonical-message',
    sessionId,
    role: 'assistant',
    content: first,
    toolMetadata: null,
    createdAt: 100,
    sequence: 1,
  };
  const socket = await setupLiveChat(page, {
    projectId,
    sessionId,
    topic: 'Canonical streaming',
    messages: [message],
  });
  await page.goto(`/projects/${projectId}/chat/${sessionId}`);
  await expect(page.getByText(first, { exact: true })).toBeVisible();
  const anchor = page.locator('[data-comment-anchor]');
  const anchorId = await anchor.getAttribute('data-comment-anchor');
  expect(anchorId).toBeTruthy();
  await expect.poll(() => socket() !== undefined).toBe(true);
  expect(new URL(socket()!.url()).searchParams.get('messageAppend')).toBe('message-append-v1');
  const frame = JSON.stringify({
    type: 'message.append',
    payload: {
      id: message.id,
      sessionId,
      content: suffix,
      offset: first.length,
      revision: first.length + suffix.length,
    },
  });
  socket()!.send(frame);
  socket()!.send(frame);
  await expect(page.getByText('bold text', { exact: true })).toHaveCount(1);
  await expect(page.getByText('bold text', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: longUrl, exact: true })).toBeVisible();
  await expect(anchor).toHaveAttribute('data-comment-anchor', anchorId!);
  await assertNoOverflow(page);
  await page.waitForTimeout(500);
  const viewport = info.project.name.startsWith('iPhone') ? 'mobile' : 'desktop';
  await page.screenshot({
    path: `../../.tmp/playwright-screenshots/message-append-${viewport}.png`,
  });
  message.content += suffix;
  await page.reload();
  await expect(page.getByText('bold text', { exact: true })).toHaveCount(1);
  await expect(page.locator('[data-comment-anchor]')).toHaveAttribute(
    'data-comment-anchor',
    anchorId!
  );
  await assertNoOverflow(page);
});
