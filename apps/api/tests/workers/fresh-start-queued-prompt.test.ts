/**
 * Which queued message a wake's fresh agent start may carry (idea 01MB1T41694KACJRHEJ6ZA4E5B):
 * only the head of the chat's queue lane, from a person who may still wake the chat, non-urgent,
 * unexpired, not yet sent, without attachments and not answering a permission request.
 * The end-to-end wake is in `eviction-restored-session-prompt.test.ts`.
 */
import { resolveDurableExecutionConfig } from '@simple-agent-manager/project-data/internal/do/durable-execution-config';
import { describe, expect, it, vi } from 'vitest';

import { projectStub, sqlRows } from './helpers/agent-message-channels';

const config = resolveDurableExecutionConfig({});

async function chat(name: string) {
  const stub = projectStub(`fresh-start-queued-${name}-${crypto.randomUUID()}`);
  // Owned by the person who queues: production only queues a human follow-up from the owner or an
  // active grantee, and the runner checks that again before sending.
  const chatSessionId = await stub.createSession(null, 'Fresh start queue', null, 'user-1');
  const queue = (deliveryId: string, content: string, extra: Record<string, unknown> = {}) =>
    stub.acceptPromptDelivery({
      deliveryId,
      targetSessionId: chatSessionId,
      displayContent: content,
      senderType: 'human',
      senderId: 'user-1',
      messageClass: 'deliver',
      sourceKind: 'user_followup',
      ttlMs: config.ttlMs,
      ...extra,
    } as Parameters<typeof stub.acceptPromptDelivery>[0]);
  return { stub, chatSessionId, queue };
}

describe("the queued message a wake's fresh start carries", () => {
  it("is the person's oldest queued message, with its transcript id", async () => {
    const { stub, chatSessionId, queue } = await chat('head');
    const first = await queue('first', 'Did CI pass?');
    await queue('second', 'Also update the docs.');
    expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toMatchObject({
      id: 'first',
      content: 'Did CI pass?',
      promptMessageId: first.transcriptMessageId,
    });
  });

  it('is still the head once a delivery attempt has claimed it', async () => {
    const { stub, chatSessionId, queue } = await chat('claimed');
    await queue('claimed', 'Did CI pass?');
    await sqlRows(
      stub,
      "UPDATE session_inbox SET delivery_state = 'delivering', prompt_delivery_phase = 'preparing', attempt_id = 'a1', attempt_started_at = ? WHERE id = 'claimed'",
      Date.now()
    );
    expect((await stub.getFreshStartQueuedPrompt(chatSessionId))?.id).toBe('claimed');
  });

  it.each([
    ['an agent', { senderType: 'agent', senderId: 'task-1' }],
    ['the system', { senderType: 'system', senderId: 'session-recovery' }],
    ['an urgent message', { messageClass: 'interrupt' }],
  ])('is none when the head comes from %s', async (_name, extra) => {
    const { stub, chatSessionId, queue } = await chat('sender');
    await queue('head', 'Stop and check this.', extra);
    await queue('later', 'Did CI pass?');
    expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toBeNull();
  });

  it('ignores a steer, which is its own lane', async () => {
    const { stub, chatSessionId, queue } = await chat('steer');
    await queue('steer', 'Use the other branch.', { deliveryIntent: 'steer' });
    expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toBeNull();
    await queue('queued', 'Did CI pass?');
    expect((await stub.getFreshStartQueuedPrompt(chatSessionId))?.id).toBe('queued');
  });

  it('is none once the head has expired, or nothing is queued', async () => {
    const { stub, chatSessionId, queue } = await chat('expired');
    expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toBeNull();
    await queue('old', 'Did CI pass?');
    await sqlRows(stub, "UPDATE session_inbox SET expires_at = ? WHERE id = 'old'", Date.now() - 1);
    expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toBeNull();
  });

  it.each([
    ['being sent', 'delivering'],
    ['waiting to be retried after a send', 'retry_wait'],
  ])('is none while the head may already have been sent (%s)', async (_name, state) => {
    // Past `preparing`, a submit may have reached a runtime; only the runner's reconcile can tell.
    const { stub, chatSessionId, queue } = await chat('issued');
    await queue('sent', 'Did CI pass?');
    await queue('later', 'Also update the docs.');
    await sqlRows(
      stub,
      "UPDATE session_inbox SET delivery_state = ?, prompt_delivery_phase = 'submitting', attempt_id = 'a1', attempt_started_at = ? WHERE id = 'sent'",
      state,
      Date.now()
    );
    expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toBeNull();
  });

  it('is none when the head carries attachments, which only the runner copies over', async () => {
    const { stub, chatSessionId, queue } = await chat('attachments');
    await queue('files', 'Look at this log.', {
      metadata: { attachments: [{ uploadId: 'up-1', filename: 'ci.log', size: 10 }] },
    });
    expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toBeNull();
  });

  it('is none when the head answers a permission request, which only the runner checks', async () => {
    const { stub, chatSessionId, queue } = await chat('permission');
    await queue('answer', 'Use the second option.', {
      sourceKind: 'inbox_reply',
      metadata: {
        inboxReplyPermission: {
          interactionId: 'interaction-1',
          answer: { decision: { kind: 'selected_option', optionId: 'second' } },
        },
      },
    });
    expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toBeNull();
  });

  it('is a plain inbox reply, which answers no permission request', async () => {
    const { stub, chatSessionId, queue } = await chat('inbox-reply');
    await queue('reply', 'Yes, go ahead.', { sourceKind: 'inbox_reply' });
    expect((await stub.getFreshStartQueuedPrompt(chatSessionId))?.id).toBe('reply');
  });

  it('is none when the head was sent by someone who may no longer wake the chat', async () => {
    const { stub, chatSessionId, queue } = await chat('access');
    await queue('stranger', 'Did CI pass?', { senderId: 'user-2' });
    await queue('owner', 'Also update the docs.');
    expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toBeNull();
  });

  it('is none, with a warning naming the row, when the head no longer parses', async () => {
    const { stub, chatSessionId, queue } = await chat('malformed');
    await queue('broken', 'Did CI pass?');
    await queue('later', 'Also update the docs.');
    await sqlRows(stub, "UPDATE session_inbox SET metadata = '[]' WHERE id = 'broken'");
    const warn = vi.spyOn(console, 'warn');
    try {
      expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toBeNull();
      const skipped = warn.mock.calls
        .map(([line]) => (typeof line === 'string' ? line : ''))
        .filter((line) => line.includes('"project_data.fresh_start_queued_prompt.row_skipped"'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(skipped).toHaveLength(1);
      expect(skipped[0]).toMatchObject({
        event: 'project_data.fresh_start_queued_prompt.row_skipped',
        targetSessionId: chatSessionId,
        messageId: 'broken',
        action: 'fallback_prompt',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('is none once the message was delivered', async () => {
    const { stub, chatSessionId, queue } = await chat('delivered');
    await queue('done', 'Did CI pass?');
    await sqlRows(stub, "UPDATE session_inbox SET delivery_state = 'acked' WHERE id = 'done'");
    expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toBeNull();
  });
});
