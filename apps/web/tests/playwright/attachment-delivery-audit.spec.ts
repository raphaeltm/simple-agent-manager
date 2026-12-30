import { expect, test } from '@playwright/test';

import { assertNoOverflow, screenshot, seedTheme } from './audit-helpers';
import { setupLiveChat } from './live-chat-fixture';

const projectId = 'attachment-audit-project';
const sessionId = 'attachment-audit-session';
const longText = `Please inspect ${'synthetic-file-'.repeat(20)}.bin and https://example.test/${'long-path/'.repeat(30)} 日本語 🙂 <script>literal text</script>`;
const attachment = {
  uploadId: 'synthetic-only',
  filename: 'synthetic-50MiB.bin',
  size: 50 * 1024 * 1024,
  contentType: 'application/octet-stream',
};

function message(index: number, content: string, deliveryState = 'acked') {
  return {
    id: `message-${index}`,
    sessionId,
    role: 'user',
    content,
    createdAt: 100 + index,
    sequence: index + 1,
    toolMetadata: {
      kind: 'durable_prompt_delivery',
      source: 'user_followup',
      deliveryState,
      attachments: [attachment],
    },
  };
}

for (const theme of ['dark', 'light'] as const) {
  test(`attachment failure stays on its message live and after reload — ${theme}`, async ({
    page,
  }) => {
    await seedTheme(page, theme);
    const messages = Array.from({ length: 30 }, (_, i) => message(i, `Synthetic control ${i}`));
    messages.push(message(30, longText, 'retry_wait'));
    const socket = await setupLiveChat(page, {
      projectId,
      sessionId,
      topic: 'Attachment delivery',
      messages,
    });
    await page.goto(`/projects/${projectId}/chat/${sessionId}`);
    await expect(page.getByText('synthetic-50MiB.bin').last()).toBeVisible();
    await expect.poll(() => socket() !== undefined).toBe(true);
    // A normal queued/retrying attachment has no false success or error chip.
    await expect(page.getByTestId('user-message-delivery')).toHaveCount(0);
    socket()!.send(
      JSON.stringify({
        type: 'mailbox.delivery_updated',
        payload: { promptMessageId: 'message-30', deliveryState: 'failed' },
      })
    );
    await expect(page.getByTestId('user-message-delivery').last()).toContainText('Not delivered');
    await assertNoOverflow(page);
    messages[30]!.toolMetadata.deliveryState = 'failed';
    await page.reload();
    await expect(page.getByTestId('user-message-delivery').last()).toContainText('Not delivered');
    await assertNoOverflow(page);
    await page.waitForTimeout(600);
    // Chromium's nearest-edge scroll rounds a fractional bottom position, leaving
    // 0.234px of the chip border outside the scroller on iPhone 14. Center the row
    // before capturing it; retain the strict full-visibility assertion below.
    await page
      .getByTestId('user-message-delivery')
      .last()
      .evaluate((element) => {
        element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      });
    await expect(page.getByTestId('user-message-delivery').last()).toBeInViewport({ ratio: 1 });
    await screenshot(page, `attachment-status-${theme}`, { scopeToProject: true });
    // Initial-prompt metadata is not a durable mailbox row, but has the same truthful label.
    messages[30]!.toolMetadata.kind = 'initial_prompt';
    messages[30]!.toolMetadata.deliveryState = 'expired';
    await page.reload();
    await expect(page.getByTestId('user-message-delivery').last()).toContainText('Not delivered');
    await assertNoOverflow(page);
    messages[30]!.toolMetadata.deliveryState = 'ambiguous';
    await page.reload();
    await expect(page.getByTestId('user-message-delivery').last()).toContainText(
      'Delivery unconfirmed'
    );
    await assertNoOverflow(page);
  });

  test(`empty chat has no delivery error — ${theme}`, async ({ page }) => {
    await seedTheme(page, theme);
    await setupLiveChat(page, {
      projectId,
      sessionId,
      topic: 'Empty attachment control',
      messages: [],
    });
    await page.goto(`/projects/${projectId}/chat/${sessionId}`);
    await expect(page.getByPlaceholder('Send a message...')).toBeVisible();
    await expect(page.getByTestId('user-message-delivery')).toHaveCount(0);
    await assertNoOverflow(page);
  });
}
