import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('../../../src/lib/logger', () => ({ log: mocks.log }));

import {
  buildChatAttachmentKey,
  isChatAttachmentKeyPart,
  keepChatAttachments,
} from '../../../src/services/chat-attachments';

const file = (uploadId: string) => ({
  uploadId,
  filename: 'notes.txt',
  size: 5,
  contentType: 'text/plain',
});

function bucket(staged: Record<string, string>, failPutFor: string[] = []) {
  const kept = new Map<string, { body: string; type?: string; name?: string }>();
  const r2 = {
    head: vi.fn(async (key: string) => (kept.has(key) ? {} : null)),
    get: vi.fn(async (key: string) =>
      staged[key] === undefined
        ? null
        : { body: new Blob([staged[key]]).stream(), httpMetadata: { contentType: 'text/plain' } }
    ),
    put: vi.fn(
      async (
        key: string,
        body: ReadableStream,
        options: { httpMetadata?: { contentType?: string }; customMetadata?: { filename?: string } }
      ) => {
        if (failPutFor.some((part) => key.endsWith(part))) throw new Error('R2 unavailable');
        kept.set(key, {
          body: await new Response(body).text(),
          type: options.httpMetadata?.contentType,
          name: options.customMetadata?.filename,
        });
      }
    ),
  };
  return { r2, kept, env: { R2: r2 as unknown as R2Bucket } };
}

const sent = { projectId: 'project-1', sessionId: 'chat-1', uploaderUserId: 'user-1' };

describe('keepChatAttachments', () => {
  beforeEach(() => vi.clearAllMocks());

  it('copies each staged upload under the project and chat it was sent in', async () => {
    const { env, kept } = bucket({
      'temp-uploads/user-1/upload-1/notes.txt': 'first',
      'temp-uploads/user-1/upload-2/notes.txt': 'second',
    });

    const result = await keepChatAttachments(env, {
      ...sent,
      attachments: [file('upload-1'), file('upload-2')],
    });

    expect(result).toEqual({ kept: 2, alreadyKept: 0, failed: 0 });
    expect(Object.fromEntries(kept)).toEqual({
      'chat-attachments/project-1/chat-1/upload-1': {
        body: 'first',
        type: 'text/plain',
        name: 'notes.txt',
      },
      'chat-attachments/project-1/chat-1/upload-2': {
        body: 'second',
        type: 'text/plain',
        name: 'notes.txt',
      },
    });
  });

  it('never throws: a file that cannot be copied is counted and logged, the rest are kept', async () => {
    const { env, kept } = bucket(
      {
        'temp-uploads/user-1/upload-1/notes.txt': 'first',
        'temp-uploads/user-1/upload-2/notes.txt': 'second',
        // upload-3 was never staged.
      },
      ['upload-2']
    );

    const result = await keepChatAttachments(env, {
      ...sent,
      attachments: [file('upload-1'), file('upload-2'), file('upload-3')],
    });

    expect(result).toEqual({ kept: 1, alreadyKept: 0, failed: 2 });
    expect([...kept.keys()]).toEqual(['chat-attachments/project-1/chat-1/upload-1']);
    expect(mocks.log.error).toHaveBeenCalledWith(
      'chat_attachments.keep_failed',
      expect.objectContaining({ uploadId: 'upload-2', error: 'R2 unavailable', ...sent })
    );
    expect(mocks.log.error).toHaveBeenCalledWith(
      'chat_attachments.keep_failed',
      expect.objectContaining({ uploadId: 'upload-3', error: 'staged upload not found' })
    );
  });

  it('tries a failed copy once more from a fresh read, and lets go of the read that failed', async () => {
    const { env, r2, kept } = bucket({ 'temp-uploads/user-1/upload-1/notes.txt': 'first' });
    const cancelled: boolean[] = [];
    const read = r2.get.getMockImplementation()!;
    r2.get.mockImplementation(async (key: string) => {
      const object = await read(key);
      if (object) {
        const cancel = object.body.cancel.bind(object.body);
        object.body.cancel = async (reason?: unknown) => {
          cancelled.push(true);
          return cancel(reason);
        };
      }
      return object;
    });
    const write = r2.put.getMockImplementation()!;
    r2.put.mockImplementationOnce(async () => {
      throw new Error('R2 hiccup');
    });
    r2.put.mockImplementation(write);

    const result = await keepChatAttachments(env, { ...sent, attachments: [file('upload-1')] });

    expect(result).toEqual({ kept: 1, alreadyKept: 0, failed: 0 });
    expect(kept.get(buildChatAttachmentKey('project-1', 'chat-1', 'upload-1'))?.body).toBe('first');
    // Two reads: a stream that failed half-way cannot be sent again.
    expect(r2.get).toHaveBeenCalledTimes(2);
    expect(r2.put).toHaveBeenCalledTimes(2);
    expect(cancelled).toEqual([true]);
    expect(mocks.log.error).not.toHaveBeenCalled();
  });

  it('does not copy a file whose id could leave its chat, and still does not throw', async () => {
    const { env, r2 } = bucket({ 'temp-uploads/user-1/../other/notes.txt': 'x' });

    const result = await keepChatAttachments(env, { ...sent, attachments: [file('../other')] });

    expect(result).toEqual({ kept: 0, alreadyKept: 0, failed: 1 });
    expect(r2.put).not.toHaveBeenCalled();
  });

  it('keeps every file of a message with more files than run at once', async () => {
    const ids = Array.from({ length: 20 }, (_, index) => `upload-${index}`);
    const { env, r2, kept } = bucket(
      Object.fromEntries(ids.map((id) => [`temp-uploads/user-1/${id}/notes.txt`, id]))
    );
    let running = 0;
    let most = 0;
    const put = r2.put.getMockImplementation()!;
    r2.put.mockImplementation(async (...args) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      try {
        return await put(...args);
      } finally {
        running--;
      }
    });

    const result = await keepChatAttachments(env, { ...sent, attachments: ids.map(file) });

    expect(result).toEqual({ kept: 20, alreadyKept: 0, failed: 0 });
    expect(kept.size).toBe(20);
    // Each copy holds a connection for its whole upload; a Worker has six.
    expect(most).toBe(3);
  });

  it('does nothing for a message without files', async () => {
    const { env, r2 } = bucket({});

    expect(await keepChatAttachments(env, { ...sent, attachments: [] })).toEqual({
      kept: 0,
      alreadyKept: 0,
      failed: 0,
    });
    expect(r2.head).not.toHaveBeenCalled();
  });
});

describe('buildChatAttachmentKey', () => {
  it('refuses any id that is not a plain identifier', () => {
    expect(buildChatAttachmentKey('p1', 's1', 'u1')).toBe('chat-attachments/p1/s1/u1');
    for (const unsafe of ['', '..', 'a/b', 'a b', 'a%2Fb', 'x'.repeat(129)]) {
      expect(isChatAttachmentKeyPart(unsafe)).toBe(false);
      expect(() => buildChatAttachmentKey(unsafe, 's1', 'u1')).toThrow();
      expect(() => buildChatAttachmentKey('p1', unsafe, 'u1')).toThrow();
      expect(() => buildChatAttachmentKey('p1', 's1', unsafe)).toThrow();
    }
  });
});
