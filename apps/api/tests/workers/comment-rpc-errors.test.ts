/** Domain rejections must survive the real ProjectData RPC before HTTP/MCP mapping. */
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { beforeAll, expect, it } from 'vitest';

import type { Env } from '../../src/env';
import worker from '../../src/index';
import { handleCreateMessageCommentThread } from '../../src/routes/mcp/comment-tools';
import { handleCreateLibraryFileCommentThread } from '../../src/routes/mcp/library-file-comment-tools';
import type { McpTokenData } from '../../src/services/mcp-token';
import * as projectData from '../../src/services/project-data';
import { seedInstallation, seedProject, seedSignedInUser, seedUser } from './helpers/seed-d1';
import type { ProjectDataTestDouble } from './support/expected-error-doubles';

const testEnv = env as Env;
const projectId = `comment-rpc-${crypto.randomUUID()}`;
const userId = `comment-user-${crypto.randomUUID()}`;
let sessionId: string;
let messageId: string;
let fileId: string;
let cookie: string;

async function call(path: string, body: unknown): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://api.test.example.com/api/projects/${projectId}${path}`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: 'https://app.test.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    env,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return response;
}

beforeAll(async () => {
  await seedUser(userId);
  const installation = `comment-inst-${crypto.randomUUID()}`;
  await seedInstallation(installation, userId);
  await seedProject(projectId, userId, installation);
  cookie = await seedSignedInUser(userId);
  sessionId = await projectData.createSession(testEnv, projectId, null, 'Comments', null, userId);
  messageId = await projectData.persistMessage(
    testEnv,
    projectId,
    sessionId,
    'assistant',
    'Anchor',
    null
  );
  fileId = `comment-file-${crypto.randomUUID()}`;
  await env.DATABASE.prepare(
    `INSERT INTO project_files
    (id, project_id, filename, mime_type, size_bytes, uploaded_by, upload_source, status,
     r2_key, directory, created_at, updated_at)
    VALUES (?, ?, 'notes.txt', 'text/plain', 5, ?, 'human', 'ready', ?, '/', ?, ?)`
  )
    .bind(fileId, projectId, userId, fileId, Date.now(), Date.now())
    .run();
});

for (const kind of ['message', 'library'] as const) {
  const path = () =>
    kind === 'message' ? `/sessions/${sessionId}/comments` : `/library/${fileId}/comments`;
  const payload = (body: string, clientMutationId?: string) => ({
    ...(kind === 'message' ? { messageId } : {}),
    body,
    clientMutationId,
  });

  it(`${kind}: identical replay is idempotent and conflicting replay returns 409 through RPC`, async () => {
    const key = crypto.randomUUID();
    const original = payload('First comment', key);
    const first = await call(path(), original);
    expect(first.status, await first.clone().text()).toBe(201);
    const created = await first.json<{ thread: { id: string; version: number } }>();
    const replay = await call(path(), original);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toMatchObject({
      idempotent: true,
      thread: { id: created.thread.id, version: created.thread.version },
    });
    const conflict = await call(path(), payload('Different comment', key));
    expect(conflict.status, await conflict.clone().text()).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: 'CONFLICT',
      message: 'clientMutationId already belongs to a different comment mutation',
    });
  });

  it(`${kind}: DO validation returns 400 with a clean message`, async () => {
    const response = await call(path(), payload('   '));
    expect(response.status, await response.clone().text()).toBe(400);
    expect(await response.json()).toMatchObject({ message: 'body is required' });
  });
}

function token(): McpTokenData {
  return {
    taskId: '',
    projectId,
    userId,
    workspaceId: '',
    chatSessionId: sessionId,
    createdAt: new Date().toISOString(),
  };
}

it('MCP message tool maps DO not-found to invalid params', async () => {
  const response = await handleCreateMessageCommentThread(
    1,
    { messageId: 'missing', body: 'Hello' },
    token(),
    testEnv
  );
  expect(response).toMatchObject({ error: { code: -32602, message: 'Message not found' } });
});

it('MCP library tool creates comments through its real DO adapter', async () => {
  const response = await handleCreateLibraryFileCommentThread(
    2,
    { fileId, body: 'MCP comment' },
    token(),
    testEnv
  );
  expect(response).toHaveProperty('result');
});

// Change only the DO's configured limit, then send the real route/tool request over RPC.
// This uses the inherited test DO's real env; no error or comment method is mocked.
async function withCommentEnv<T>(
  overrides: Partial<Pick<Env, 'COMMENT_BODY_MAX_LENGTH' | 'COMMENT_THREADS_PER_SESSION_MAX'>>,
  fn: () => Promise<T>
): Promise<T> {
  const stub = env.PROJECT_DATA.get(
    env.PROJECT_DATA.idFromName(projectId)
  ) as DurableObjectStub<ProjectDataTestDouble>;
  const previous = await runInDurableObject(stub, (instance) => {
    // Cloudflare exposes env as protected; this test changes configuration only.
    const doEnv = (instance as unknown as { env: Env }).env;
    const saved = {
      COMMENT_BODY_MAX_LENGTH: doEnv.COMMENT_BODY_MAX_LENGTH,
      COMMENT_THREADS_PER_SESSION_MAX: doEnv.COMMENT_THREADS_PER_SESSION_MAX,
    };
    Object.assign(doEnv, overrides);
    return saved;
  });
  try {
    return await fn();
  } finally {
    await runInDurableObject(stub, (instance) => {
      const doEnv = (instance as unknown as { env: Env }).env;
      for (const key of ['COMMENT_BODY_MAX_LENGTH', 'COMMENT_THREADS_PER_SESSION_MAX'] as const) {
        if (previous[key] === undefined) delete doEnv[key];
        else doEnv[key] = previous[key];
      }
    });
  }
}

for (const kind of ['message', 'library'] as const) {
  it(`${kind}: DO thread limit maps to HTTP 422 and MCP invalid params`, async () => {
    const seedPath =
      kind === 'message' ? `/sessions/${sessionId}/comments` : `/library/${fileId}/comments`;
    expect((await call(seedPath, { messageId, body: 'Existing thread before limit' })).status).toBe(
      201
    );
    await withCommentEnv({ COMMENT_THREADS_PER_SESSION_MAX: '1' }, async () => {
      const path =
        kind === 'message' ? `/sessions/${sessionId}/comments` : `/library/${fileId}/comments`;
      const params =
        kind === 'message' ? { messageId, body: 'Over limit' } : { fileId, body: 'Over limit' };
      const response = await call(path, params);
      expect(response.status, await response.clone().text()).toBe(422);
      const error = await response.json<{ message: string }>();
      expect(error.message).toMatch(/of 1 reached$/);
      const tool =
        kind === 'message'
          ? handleCreateMessageCommentThread
          : handleCreateLibraryFileCommentThread;
      expect(await tool(3, params, token(), testEnv)).toMatchObject({
        error: { code: -32602, message: error.message },
      });
    });
  });
}

it('message: changing only mentions conflicts, while an identical mentions replay succeeds', async () => {
  const path = `/sessions/${sessionId}/comments`;
  const body = {
    messageId,
    body: 'Mention replay',
    clientMutationId: crypto.randomUUID(),
    mentions: [{ userId }],
  };
  expect((await call(path, body)).status).toBe(201);
  expect((await call(path, body)).status).toBe(200);
  const conflict = await call(path, { ...body, mentions: [] });
  expect(conflict.status, await conflict.clone().text()).toBe(409);
});

for (const kind of ['message', 'library'] as const) {
  it(`${kind}: replies and status mutations also preserve conflict identity`, async () => {
    const path =
      kind === 'message' ? `/sessions/${sessionId}/comments` : `/library/${fileId}/comments`;
    const created = await call(path, { messageId, body: 'Thread for mutations' });
    expect(created.status).toBe(201);
    const { thread } = await created.json<{ thread: { id: string } }>();
    const replyPath = `${path}/${thread.id}/replies`;
    const reply = { body: 'Reply', clientMutationId: crypto.randomUUID() };
    expect((await call(replyPath, reply)).status).toBe(201);
    expect((await call(replyPath, reply)).status).toBe(200);
    expect((await call(replyPath, { ...reply, body: 'Different reply' })).status).toBe(409);
    const status = { clientMutationId: crypto.randomUUID() };
    expect((await call(`${path}/${thread.id}/resolve`, status)).status).toBe(200);
    expect((await call(`${path}/${thread.id}/resolve`, status)).status).toBe(200);
    expect((await call(`${path}/${thread.id}/reopen`, status)).status).toBe(409);
  });

  it(`${kind}: MCP maps validation from the DO to invalid params`, async () => {
    await withCommentEnv({ COMMENT_BODY_MAX_LENGTH: '1' }, async () => {
      const params =
        kind === 'message' ? { messageId, body: 'Too long' } : { fileId, body: 'Too long' };
      const tool =
        kind === 'message'
          ? handleCreateMessageCommentThread
          : handleCreateLibraryFileCommentThread;
      expect(await tool(4, params, token(), testEnv)).toMatchObject({
        error: {
          code: -32602,
          message: 'body must be 1 characters or fewer',
        },
      });
    });
  });
}

it('MCP message tool still creates comments through its real DO adapter', async () => {
  expect(
    await handleCreateMessageCommentThread(5, { messageId, body: 'MCP success' }, token(), testEnv)
  ).toHaveProperty('result');
});
