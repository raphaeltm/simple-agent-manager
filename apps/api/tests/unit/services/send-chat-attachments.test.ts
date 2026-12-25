import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
const mocks = vi.hoisted(() => ({
  accept: vi.fn(),
  authorize: vi.fn(),
  creator: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('drizzle-orm/d1', () => ({ drizzle: vi.fn(() => ({})) }));
vi.mock('../../../src/middleware/project-auth', () => ({
  requireProjectCapability: mocks.authorize,
}));
vi.mock('../../../src/services/session-access', () => ({
  requireSessionWriter: mocks.creator,
}));
vi.mock('../../../src/services/mention-enrichment', () => ({
  enrichMessageWithMentions: vi.fn(async (message) => ({ enrichedMessage: message })),
}));
vi.mock('../../../src/services/session-snapshots', () => ({
  cancelScheduledSessionSleep: mocks.cancel,
}));
vi.mock('../../../src/services/project-data', () => ({ acceptPromptDelivery: mocks.accept }));
import { sendChat } from '../../../src/services/send-chat';

const attachment = {
  uploadId: 'upload-1',
  filename: 'context.txt',
  size: 5,
  contentType: 'text/plain',
};
describe('follow-up attachment acceptance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.accept.mockResolvedValue({ message: { id: 'delivery' }, transcriptMessageId: 'message' });
    mocks.creator.mockImplementation(
      async (_env: unknown, projectId: string, sessionId: string, userId: string) => ({
        projectId,
        sessionId,
        session: { id: sessionId },
        role: 'owner',
        actorUserId: userId,
        ownerUserId: userId,
        grantId: null,
      })
    );
  });
  it('validates owned R2 objects, durably stores refs and exact paths without contacting the workspace', async () => {
    const head = vi.fn().mockResolvedValue({ size: 5 });
    const env = { R2: { head }, DURABLE_PROMPT_DELIVERY_ENABLED: 'true' } as unknown as Env;
    expect(
      await sendChat(env, 'owner', 'project', 'sleeping-chat', {
        content: 'Read this',
        attachments: [attachment],
      })
    ).toMatchObject({ accepted: true });
    expect(head).toHaveBeenCalledWith('temp-uploads/owner/upload-1/context.txt');
    expect(mocks.accept).toHaveBeenCalledWith(
      env,
      'project',
      expect.objectContaining({
        targetSessionId: 'sleeping-chat',
        senderId: 'owner',
        metadata: {
          userId: 'owner',
          wake: expect.objectContaining({ triggeredByUserId: 'owner', actorRole: 'owner' }),
          attachments: [attachment],
        },
        deliveryContent: expect.stringContaining('/workspaces/.private/upload-1/context.txt'),
      })
    );
  });
  it('has each file kept before the message is accepted, when every open chat hears of it', async () => {
    const stored = new Map<string, string>([['temp-uploads/owner/upload-1/context.txt', 'hello']]);
    const R2 = {
      head: vi.fn(async (key: string) => (stored.has(key) ? { size: 5 } : null)),
      get: vi.fn(async (key: string) =>
        stored.has(key) ? { body: stored.get(key), httpMetadata: {} } : null
      ),
      put: vi.fn(async (key: string, body: string) => {
        stored.set(key, body);
      }),
    };
    const keptAtAcceptance: boolean[] = [];
    mocks.accept.mockImplementation(async () => {
      // Acceptance broadcasts the message, and its cards read the kept copy at once.
      keptAtAcceptance.push(stored.has('chat-attachments/project/chat/upload-1'));
      return { message: { id: 'delivery' }, transcriptMessageId: 'message' };
    });
    const env = { R2, DURABLE_PROMPT_DELIVERY_ENABLED: 'true' } as unknown as Env;

    await sendChat(env, 'owner', 'project', 'chat', {
      content: 'Read this',
      attachments: [attachment],
    });

    expect(keptAtAcceptance).toEqual([true]);
    expect(stored.get('chat-attachments/project/chat/upload-1')).toBe('hello');
  });
  it('accepts the message when a file cannot be kept', async () => {
    const R2 = {
      // The staged upload passes validation, then the copy fails.
      head: vi.fn(async (key: string) => (key.startsWith('temp-uploads/') ? { size: 5 } : null)),
      get: vi.fn(async () => {
        throw new Error('R2 unavailable');
      }),
      put: vi.fn(),
    };
    const env = { R2, DURABLE_PROMPT_DELIVERY_ENABLED: 'true' } as unknown as Env;

    expect(
      await sendChat(env, 'owner', 'project', 'chat', {
        content: 'Read this',
        attachments: [attachment],
      })
    ).toMatchObject({ accepted: true });
    expect(mocks.accept).toHaveBeenCalledTimes(1);
    expect(R2.put).not.toHaveBeenCalled();
  });
  it('keeps nothing for a message it refuses', async () => {
    const R2 = { head: vi.fn().mockResolvedValue({ size: 5 }), get: vi.fn(), put: vi.fn() };
    const env = { R2, DURABLE_PROMPT_DELIVERY_ENABLED: 'true' } as unknown as Env;

    await expect(
      sendChat(env, 'owner', 'project', 'chat', {
        content: 'Read this',
        attachments: [attachment],
        deliveryIntent: 'steer',
      })
    ).rejects.toThrow('Attachments cannot be sent as a steer');
    expect(R2.get).not.toHaveBeenCalled();
    expect(R2.put).not.toHaveBeenCalled();
    expect(mocks.accept).not.toHaveBeenCalled();
  });
  it.each([
    { ...attachment, uploadId: '../other-user' },
    { ...attachment, filename: '../secret' },
    { ...attachment, size: -1 },
  ])('rejects malformed refs before R2 access: %j', async (invalid) => {
    const head = vi.fn();
    await expect(
      sendChat({ R2: { head } } as unknown as Env, 'owner', 'project', 'chat', {
        content: 'Read',
        attachments: [invalid],
      })
    ).rejects.toThrow('Invalid attachment');
    expect(head).not.toHaveBeenCalled();
    expect(mocks.accept).not.toHaveBeenCalled();
  });
  it('rejects references absent from the authenticated user namespace', async () => {
    const head = vi.fn().mockResolvedValue(null);
    await expect(
      sendChat({ R2: { head } } as unknown as Env, 'owner', 'project', 'chat', {
        content: 'Read',
        attachments: [attachment],
      })
    ).rejects.toThrow('not found');
    expect(mocks.accept).not.toHaveBeenCalled();
  });
});
