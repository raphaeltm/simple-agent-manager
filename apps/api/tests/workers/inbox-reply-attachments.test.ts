/**
 * A file sent with an inbox reply can be opened again (inbox v2, decision D3). Through the real
 * inbox reply route and the real read route, real cookies, a real ProjectData Durable Object
 * and real R2: reply → kept copy → listed on the item → served back after the staged upload is
 * gone.
 */
import type { InboxItemResponse } from '@simple-agent-manager/shared';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { requireApproved, requireAuth } from '../../src/middleware/auth';
import { chatRoutes } from '../../src/routes/chat';
import { buildChatAttachmentKey } from '../../src/services/chat-attachments';
import {
  callTool,
  fetchMock,
  get,
  post,
  seed,
  type Seeded,
  testEnv,
} from './helpers/inbox-harness';

const PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
  ),
  (character) => character.charCodeAt(0)
);

function chatApp() {
  const root = new Hono<{ Bindings: Env }>();
  root.onError(handleAppError);
  root.use('/api/projects/*', requireAuth(), requireApproved());
  root.route('/api/projects/:projectId/sessions', chatRoutes);
  return root;
}

function readFile(s: Seeded, cookie: string, uploadId: string) {
  return chatApp().request(
    `/api/projects/${s.projectId}/sessions/${s.chatSessionId}/attachments/${uploadId}`,
    { headers: { Cookie: cookie } },
    testEnv
  );
}

function itemPath(s: Seeded, ref: string) {
  return `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(ref)}`;
}

/** A staged upload, where the upload route stores it: under the uploader's own prefix. */
async function stage(userId: string, filename: string) {
  const uploadId = `upload-${crypto.randomUUID()}`;
  await testEnv.R2.put(`temp-uploads/${userId}/${uploadId}/${filename}`, PNG_BYTES, {
    httpMetadata: { contentType: 'image/png' },
  });
  return { uploadId, filename, size: PNG_BYTES.byteLength, contentType: 'image/png' };
}

describe('a file sent with an inbox reply', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is kept with the chat, listed on the item, and opens after the staged upload is gone', async () => {
    const s = await seed();
    const filed = await callTool(s.token, 'inbox_write', {
      method: 'ask',
      title: 'Which graph should the report use?',
    });
    const { ref } = filed.inboxItem as { ref: string };
    const picture = await stage(s.ownerId, 'retry-graph.png');

    const reply = await post(`${itemPath(s, ref)}/reply`, s.ownerCookie, {
      content: 'Use this one',
      attachments: [picture],
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(202);
    // What the bucket's one-day rule does to the staged upload.
    await testEnv.R2.delete(`temp-uploads/${s.ownerId}/${picture.uploadId}/${picture.filename}`);

    // The item names the file under the reply: what the inbox draws its card from.
    const detail = await get<InboxItemResponse>(itemPath(s, ref), s.ownerCookie);
    expect(detail.status).toBe(200);
    const listed = detail.body.conversation?.replies.at(-1)?.attachments;
    expect(listed).toEqual([picture]);

    // And the id it names is the one the read route serves, from the item's own chat.
    const file = await readFile(s, s.ownerCookie, listed![0]!.uploadId);
    expect(file.status, await file.clone().text()).toBe(200);
    expect(file.headers.get('Content-Type')).toBe('image/png');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG_BYTES);
    expect(
      await testEnv.R2.head(buildChatAttachmentKey(s.projectId, s.chatSessionId, picture.uploadId))
    ).not.toBeNull();
  });
});
