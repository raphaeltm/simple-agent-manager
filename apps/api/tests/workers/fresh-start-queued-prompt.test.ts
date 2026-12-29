/**
 * Which queued message a wake's fresh agent start may carry (idea 01MB1T41694KACJRHEJ6ZA4E5B):
 * only the head of the chat's queue lane, from a person, non-urgent and unexpired.
 * The end-to-end wake is in `eviction-restored-session-prompt.test.ts`.
 */
import { resolveDurableExecutionConfig } from '@simple-agent-manager/project-data/internal/do/durable-execution-config';
import { describe, expect, it } from 'vitest';

import { projectStub, sqlRows } from './helpers/agent-message-channels';

const config = resolveDurableExecutionConfig({});

async function chat(name: string) {
  const stub = projectStub(`fresh-start-queued-${name}-${crypto.randomUUID()}`);
  const chatSessionId = await stub.createSession(null, 'Fresh start queue');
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

  it('is none once the message was delivered', async () => {
    const { stub, chatSessionId, queue } = await chat('delivered');
    await queue('done', 'Did CI pass?');
    await sqlRows(stub, "UPDATE session_inbox SET delivery_state = 'acked' WHERE id = 'done'");
    expect(await stub.getFreshStartQueuedPrompt(chatSessionId)).toBeNull();
  });
});
