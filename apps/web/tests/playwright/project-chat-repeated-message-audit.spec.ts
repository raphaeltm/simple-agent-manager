import { expect, test } from '@playwright/test';

import { assertNoOverflow, screenshot } from './audit-helpers';
import { setupLiveChat } from './live-chat-fixture';

const projectId = 'repeat-audit-project';
const sessionId = 'repeat-audit-session';
const PROMPT = 'continue';
const LONG_URL = 'https://example.com/a/very/long/path/'.repeat(6);
const FIRST_REPLY = `First reply: the scheduler packs the workspace onto node-1. ${LONG_URL}`;
const SECOND_REPLY = 'Second reply 日本語 🙂 <script>literal</script> stays its own bubble.';

function row(id: string, role: string, content: string, sequence: number) {
  return {
    id,
    sessionId,
    role,
    content,
    toolMetadata: null,
    createdAt: 100 + sequence,
    sequence,
  };
}

test('a repeated message keeps the replies on either side apart, live and after reload', async ({
  page,
}) => {
  const messages = [row('u1', 'user', PROMPT, 1), row('a1', 'assistant', FIRST_REPLY, 2)];
  const socket = await setupLiveChat(page, {
    projectId,
    sessionId,
    topic: 'Repeated message',
    messages,
  });
  await page.goto(`/projects/${projectId}/chat/${sessionId}`);
  await expect(page.getByText('First reply:', { exact: false })).toBeVisible();
  await expect.poll(() => socket() !== undefined).toBe(true);

  // The same words again, then a second reply, arriving quickly over the socket.
  const repeated = row('u2', 'user', PROMPT, 3);
  const second = row('a2', 'assistant', SECOND_REPLY, 4);
  socket()!.send(JSON.stringify({ type: 'message.new', payload: repeated }));
  socket()!.send(JSON.stringify({ type: 'message.new', payload: second }));

  // The list is virtualized, so the first prompt may leave the DOM on a small screen. Order is
  // what matters: before the fix the repeat was dropped, the last prompt on screen was the first
  // one (above the first reply), and the second reply joined the first reply's bubble.
  const repeatedPrompt = page.getByText(PROMPT, { exact: true }).last();
  await expect(repeatedPrompt).toBeVisible();
  await expect(page.getByText('Second reply', { exact: false })).toBeVisible();
  // The second reply sits below the repeated message, not inside the first reply's bubble.
  const firstBox = (await page.getByText('First reply:', { exact: false }).boundingBox())!;
  const repeatBox = (await repeatedPrompt.boundingBox())!;
  const secondBox = (await page.getByText('Second reply', { exact: false }).boundingBox())!;
  expect(repeatBox.y).toBeGreaterThan(firstBox.y);
  expect(secondBox.y).toBeGreaterThan(repeatBox.y);
  await assertNoOverflow(page);
  await screenshot(page, 'repeated-message-live');

  messages.push(repeated, second);
  await page.reload();
  await expect(page.getByText('Second reply', { exact: false })).toBeVisible();
  const reloadedRepeat = (await page.getByText(PROMPT, { exact: true }).last().boundingBox())!;
  const reloadedSecond = (await page.getByText('Second reply', { exact: false }).boundingBox())!;
  expect(reloadedSecond.y).toBeGreaterThan(reloadedRepeat.y);
  await assertNoOverflow(page);
  await screenshot(page, 'repeated-message-reload');
});
