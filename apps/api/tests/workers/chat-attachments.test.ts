/**
 * A file a person sent in a chat can be opened again (inbox v2, decision D3). Through the real
 * prompt route and the real read route, real cookies, a real ProjectData Durable Object and
 * real R2: send → kept copy → served back, after the staged upload is gone.
 *
 * The object key is the scope, so the attack cases ask for the same upload through another
 * project and another chat, beside an owner control that reads it.
 */
import { env } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { requireApproved, requireAuth } from '../../src/middleware/auth';
import { chatRoutes } from '../../src/routes/chat';
import {
  buildChatAttachmentKey,
  deleteProjectChatAttachments,
} from '../../src/services/chat-attachments';
import type { SubmitVmTaskInput } from '../../src/services/submit-vm-task';
import { persistVmTaskSession } from '../../src/services/submit-vm-task-effects';
import { agentOnVm, type Fixture } from './helpers/provider-limit-restore';
import { seedSignedInUser, seedUser } from './helpers/seed-d1';

const testEnv = env as unknown as Env;

const PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
  ),
  (character) => character.charCodeAt(0)
);
const PDF_BYTES = new TextEncoder().encode(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n'
);
/** vitest.workers.config.ts sets BASE_DOMAIN=test.example.com. */
const FRAME_ANCESTORS = 'frame-ancestors https://app.test.example.com';

function app() {
  const root = new Hono<{ Bindings: Env }>();
  root.onError(handleAppError);
  root.use('/api/projects/*', requireAuth(), requireApproved());
  root.route('/api/projects/:projectId/sessions', chatRoutes);
  return root;
}

function request(cookie: string, method: string, path: string, body?: unknown, headers = {}) {
  return app().request(
    path,
    {
      method,
      headers: { Cookie: cookie, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    testEnv
  );
}

const sessionPath = (f: Pick<Fixture, 'projectId' | 'chatSessionId'>) =>
  `/api/projects/${f.projectId}/sessions/${f.chatSessionId}`;

/** A staged upload, where the upload route stores it: under the uploader's own prefix. */
async function stage(userId: string, filename: string, bytes: Uint8Array, contentType: string) {
  const uploadId = `upload-${crypto.randomUUID()}`;
  await testEnv.R2.put(`temp-uploads/${userId}/${uploadId}/${filename}`, bytes, {
    httpMetadata: { contentType },
  });
  return { uploadId, filename, size: bytes.byteLength, contentType };
}

/** What the bucket's one-day rule does to a staged upload. */
async function expireStaged(userId: string, attachment: { uploadId: string; filename: string }) {
  await testEnv.R2.delete(`temp-uploads/${userId}/${attachment.uploadId}/${attachment.filename}`);
}

async function chat() {
  const f = await agentOnVm('conversation');
  // Artifacts-backed, so nothing here reaches GitHub.
  await testEnv.DATABASE.prepare(`UPDATE projects SET repo_provider = 'artifacts' WHERE id = ?`)
    .bind(f.projectId)
    .run();
  return { f, cookie: await seedSignedInUser(f.userId) };
}

/** Send one message with these attachments through the real prompt route. */
async function send(f: Fixture, cookie: string, attachments: unknown[]) {
  const sent = await request(cookie, 'POST', `${sessionPath(f)}/prompt`, {
    content: 'Here are the files',
    attachments,
  });
  expect(sent.status, await sent.clone().text()).toBe(202);
}

describe('a sent attachment can be opened again', () => {
  it('serves the file from the chat it was sent in after the staged upload has expired', async () => {
    const { f, cookie } = await chat();
    const picture = await stage(f.userId, 'chart.png', PNG_BYTES, 'image/png');
    await send(f, cookie, [picture]);
    await expireStaged(f.userId, picture);

    const response = await request(
      cookie,
      'GET',
      `${sessionPath(f)}/attachments/${picture.uploadId}`
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(response.headers.get('Content-Disposition')).toContain('inline');
    expect(response.headers.get('Content-Length')).toBe(String(PNG_BYTES.byteLength));
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_BYTES);
  });

  it('keeps the first copy of an upload when the same message is sent again', async () => {
    const { f, cookie } = await chat();
    const picture = await stage(f.userId, 'chart.png', PNG_BYTES, 'image/png');
    await send(f, cookie, [picture]);
    // The staged upload is replaced before a second send that names it again.
    await testEnv.R2.put(
      `temp-uploads/${f.userId}/${picture.uploadId}/chart.png`,
      new Uint8Array(PNG_BYTES.byteLength),
      { httpMetadata: { contentType: 'image/png' } }
    );
    await send(f, cookie, [picture]);

    const response = await request(
      cookie,
      'GET',
      `${sessionPath(f)}/attachments/${picture.uploadId}`
    );

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_BYTES);
  });

  it('does not serve it through another project, another chat or to someone outside', async () => {
    const { f, cookie } = await chat();
    const other = await chat();
    const picture = await stage(f.userId, 'chart.png', PNG_BYTES, 'image/png');
    await send(f, cookie, [picture]);
    // A second chat in the same project, with nothing sent in it.
    const secondSessionId = await f.stub.createSession(null, 'Second', null, f.userId);
    const outsider = `outsider-${crypto.randomUUID()}`;
    await seedUser(outsider);
    const outsiderCookie = await seedSignedInUser(outsider);
    const file = `/attachments/${picture.uploadId}`;

    // The other project's owner: this project is not theirs,
    const foreign = await request(other.cookie, 'GET', `${sessionPath(f)}${file}`);
    // their own project does not hold this chat,
    const viaOwnProject = await request(
      other.cookie,
      'GET',
      `/api/projects/${other.f.projectId}/sessions/${f.chatSessionId}${file}`
    );
    // and the upload id names nothing in their own chat.
    const viaOwnChat = await request(other.cookie, 'GET', `${sessionPath(other.f)}${file}`);
    const otherChat = await request(
      cookie,
      'GET',
      `/api/projects/${f.projectId}/sessions/${secondSessionId}${file}`
    );
    const outside = await request(outsiderCookie, 'GET', `${sessionPath(f)}${file}`);
    // An object that outlived its chat: nothing in the project has this chat id.
    await testEnv.R2.put(
      buildChatAttachmentKey(f.projectId, 'chat-that-is-gone', picture.uploadId),
      PNG_BYTES,
      { httpMetadata: { contentType: 'image/png' } }
    );
    const goneChat = await request(
      cookie,
      'GET',
      `/api/projects/${f.projectId}/sessions/chat-that-is-gone${file}`
    );
    const unknown = await request(cookie, 'GET', `${sessionPath(f)}/attachments/upload-none`);
    const unsafe = await request(cookie, 'GET', `${sessionPath(f)}/attachments/a%2Fb`);

    expect([foreign.status, outside.status]).toEqual([404, 404]);
    expect(viaOwnProject.status).toBe(404);
    expect(viaOwnChat.status).toBe(404);
    expect(otherChat.status).toBe(404);
    expect(goneChat.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(unsafe.status).toBe(404);
    // Control: the chat's own member reads it.
    const owner = await request(cookie, 'GET', `${sessionPath(f)}${file}`);
    expect(owner.status).toBe(200);
  });

  it('serves a byte range, and refuses one past the end', async () => {
    const { f, cookie } = await chat();
    const picture = await stage(f.userId, 'clip.png', PNG_BYTES, 'image/png');
    await send(f, cookie, [picture]);
    const url = `${sessionPath(f)}/attachments/${picture.uploadId}`;

    const part = await request(cookie, 'GET', url, undefined, { Range: 'bytes=4-11' });
    const past = await request(cookie, 'GET', url, undefined, { Range: 'bytes=9999-' });

    expect(part.status).toBe(206);
    expect(part.headers.get('Content-Range')).toBe(`bytes 4-11/${PNG_BYTES.byteLength}`);
    expect(part.headers.get('Content-Length')).toBe('8');
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(PNG_BYTES.slice(4, 12));
    expect(past.status).toBe(416);
    expect(past.headers.get('Content-Range')).toBe(`bytes */${PNG_BYTES.byteLength}`);
  });

  it('answers HEAD with the file’s facts and no body', async () => {
    const { f, cookie } = await chat();
    const picture = await stage(f.userId, 'chart.png', PNG_BYTES, 'image/png');
    await send(f, cookie, [picture]);

    const head = await request(cookie, 'HEAD', `${sessionPath(f)}/attachments/${picture.uploadId}`);

    expect(head.status).toBe(200);
    expect(head.headers.get('Content-Type')).toBe('image/png');
    expect(head.headers.get('Content-Length')).toBe(String(PNG_BYTES.byteLength));
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  it('holds a card to the size it asked for, and rejects a size that is not a number', async () => {
    const { f, cookie } = await chat();
    const picture = await stage(f.userId, 'chart.png', PNG_BYTES, 'image/png');
    await send(f, cookie, [picture]);
    const url = `${sessionPath(f)}/attachments/${picture.uploadId}`;

    const tooLarge = await request(cookie, 'GET', `${url}?maxBytes=${PNG_BYTES.byteLength - 1}`);
    const fits = await request(cookie, 'GET', `${url}?maxBytes=${PNG_BYTES.byteLength}`);
    const invalid = await request(cookie, 'GET', `${url}?maxBytes=lots`);

    expect(tooLarge.status).toBe(400);
    expect(fits.status).toBe(200);
    expect(invalid.status).toBe(400);
  });

  it('shows a real PDF, and offers a file that only claims to be one as a download', async () => {
    const { f, cookie } = await chat();
    const real = await stage(f.userId, 'report.pdf', PDF_BYTES, 'application/pdf');
    const script = new TextEncoder().encode('<script>fetch("/api/me")</script>');
    const fake = await stage(f.userId, 'fake.pdf', script, 'application/pdf');
    await send(f, cookie, [real, fake]);
    const url = (id: string) => `${sessionPath(f)}/attachments/${id}`;

    const shown = await request(cookie, 'GET', url(real.uploadId));
    const refused = await request(cookie, 'GET', url(fake.uploadId));
    const downloaded = await request(cookie, 'GET', `${url(fake.uploadId)}?download=1`);

    expect(shown.status).toBe(200);
    expect(shown.headers.get('Content-Type')).toBe('application/pdf');
    expect(shown.headers.get('Content-Security-Policy')).toContain(FRAME_ANCESTORS);
    expect(refused.status).toBe(400);
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get('Content-Disposition')).toContain('attachment');
    expect(downloaded.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(script);
  });

  it('never shows a page or a document inline: those are downloads', async () => {
    const { f, cookie } = await chat();
    const page = new TextEncoder().encode('<html><script>fetch("/api/me")</script></html>');
    const html = await stage(f.userId, 'page.html', page, 'text/html');
    const notes = await stage(
      f.userId,
      'notes.txt',
      new TextEncoder().encode('notes'),
      'text/plain'
    );
    await send(f, cookie, [html, notes]);
    const url = (id: string) => `${sessionPath(f)}/attachments/${id}`;

    expect((await request(cookie, 'GET', url(html.uploadId))).status).toBe(400);
    expect((await request(cookie, 'GET', url(notes.uploadId))).status).toBe(400);
    const download = await request(cookie, 'GET', `${url(html.uploadId)}?download=1`);
    expect(download.status).toBe(200);
    expect(download.headers.get('Content-Disposition')).toContain('attachment');
    expect(download.headers.get('Content-Type')).not.toContain('html');
  });

  it('plays audio a person sent', async () => {
    const { f, cookie } = await chat();
    const sound = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
    // A phone often states no type; the name decides.
    const memo = await stage(f.userId, 'memo.mp3', sound, 'application/octet-stream');
    await send(f, cookie, [memo]);

    const response = await request(cookie, 'GET', `${sessionPath(f)}/attachments/${memo.uploadId}`);

    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('audio/mpeg');
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
  });
});

describe('the first message of a task', () => {
  it('keeps its files and tells the chat about them', async () => {
    const { f, cookie } = await chat();
    const picture = await stage(f.userId, 'mock.png', PNG_BYTES, 'image/png');
    const taskId = `task-${crypto.randomUUID()}`;
    let operation = '';
    const input = {
      env: testEnv,
      projectId: f.projectId,
      taskId,
      user: { id: f.userId },
      samReservation: null,
      body: {},
      message: 'Build this screen',
      validatedAttachments: [picture],
      setOperation: (next: string) => {
        operation = next;
      },
      getOperation: () => operation,
    } as unknown as SubmitVmTaskInput;

    const sessionId = await persistVmTaskSession(
      input,
      drizzle(testEnv.DATABASE, { schema }),
      'Build this screen'
    );
    // The task runner deletes the staged upload once it reaches the workspace.
    await expireStaged(f.userId, picture);

    const base = `/api/projects/${f.projectId}/sessions/${sessionId}`;
    const file = await request(cookie, 'GET', `${base}/attachments/${picture.uploadId}`);
    expect(file.status, await file.clone().text()).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG_BYTES);
    const listed = await request(cookie, 'GET', `${base}/messages`);
    const { messages } = (await listed.json()) as {
      messages: Array<{ role: string; content: string; toolMetadata: unknown }>;
    };
    const first = messages.find((message) => message.role === 'user');
    expect(first?.content).toBe('Build this screen');
    const metadata =
      typeof first?.toolMetadata === 'string'
        ? JSON.parse(first.toolMetadata)
        : first?.toolMetadata;
    expect(metadata).toEqual({ attachments: [picture] });
  });
});

describe('deleting a project', () => {
  it('removes the files kept for its chats and leaves another project’s', async () => {
    const { f, cookie } = await chat();
    const other = await chat();
    const mine = await stage(f.userId, 'chart.png', PNG_BYTES, 'image/png');
    const theirs = await stage(other.f.userId, 'chart.png', PNG_BYTES, 'image/png');
    await send(f, cookie, [mine]);
    await send(other.f, other.cookie, [theirs]);

    const stats = await deleteProjectChatAttachments(testEnv.R2, f.projectId, 1);

    expect(stats.deletedObjects).toBe(1);
    expect(
      await testEnv.R2.head(buildChatAttachmentKey(f.projectId, f.chatSessionId, mine.uploadId))
    ).toBeNull();
    expect(
      await testEnv.R2.head(
        buildChatAttachmentKey(other.f.projectId, other.f.chatSessionId, theirs.uploadId)
      )
    ).not.toBeNull();
  });
});
