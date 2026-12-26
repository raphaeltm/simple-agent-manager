/**
 * An inbox item's Context carries what the chat renderer needs to draw each message the way the
 * chat does (inbox v2, slice 5). Through the real prompt route, the VM agent's batch write into a
 * real ProjectData Durable Object, the real ask operation and the real inbox item route.
 *
 * The row metadata is for the SAM app only: the same item read through the operation a
 * Connector or an agent uses returns the messages without it (attack case), beside the app's
 * read that has it (control).
 */
import { samInboxAskCreate, samInboxItemGet } from '@simple-agent-manager/operations';
import {
  buildSamNotice,
  type InboxItemResponse,
  SAM_NOTICE_METADATA_KEY,
} from '@simple-agent-manager/shared';
import { env } from 'cloudflare:test';
import { Hono } from 'hono';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import type { Env } from '../../src/env';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { requireApproved, requireAuth } from '../../src/middleware/auth';
import { webOperationContext } from '../../src/operation-ports';
import { chatRoutes } from '../../src/routes/chat';
import { projectInboxRoutes } from '../../src/routes/inbox';
import { agentOnVm } from './helpers/provider-limit-restore';
import { seedSignedInUser } from './helpers/seed-d1';

const testEnv = env as unknown as Env;

const PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
  ),
  (character) => character.charCodeAt(0)
);

function app() {
  const root = new Hono<{ Bindings: Env }>();
  root.onError(handleAppError);
  root.use('/api/projects/*', requireAuth(), requireApproved());
  root.route('/api/projects/:projectId/sessions', chatRoutes);
  root.route('/api/projects/:projectId/inbox', projectInboxRoutes);
  return root;
}

function operationContext(userId: string) {
  return webOperationContext(
    { env: testEnv, req: { header: () => undefined }, executionCtx: { waitUntil: () => {} } },
    userId
  );
}

/**
 * One chat as a person and an agent leave it: the person's message with a picture, a prompt SAM
 * injected, a tool run, the agent's reply in three stored chunks, then the agent's question.
 */
async function chatWithAnAsk() {
  const f = await agentOnVm('conversation');
  // Artifacts-backed, so nothing here reaches GitHub.
  await testEnv.DATABASE.prepare(`UPDATE projects SET repo_provider = 'artifacts' WHERE id = ?`)
    .bind(f.projectId)
    .run();
  const cookie = await seedSignedInUser(f.userId);

  const uploadId = `upload-${crypto.randomUUID()}`;
  await testEnv.R2.put(`temp-uploads/${f.userId}/${uploadId}/chart.png`, PNG_BYTES, {
    httpMetadata: { contentType: 'image/png' },
  });
  const sent = await app().request(
    `/api/projects/${f.projectId}/sessions/${f.chatSessionId}/prompt`,
    {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: 'Which of these do you prefer?',
        attachments: [
          { uploadId, filename: 'chart.png', size: PNG_BYTES.byteLength, contentType: 'image/png' },
        ],
      }),
    },
    testEnv
  );
  expect(sent.status, await sent.clone().text()).toBe(202);

  // A message SAM delivered to the agent, through the one path that may store a notice: a user
  // row told apart from the reader's own only by its metadata.
  await f.stub.acceptPromptDelivery({
    deliveryId: `context-notice-${f.id}`,
    targetSessionId: f.chatSessionId,
    displayContent: 'Human response to ask 01TESTASK: The second one',
    senderType: 'system',
    sourceKind: 'inbox_reply',
    notice: buildSamNotice({
      type: 'inbox.answer',
      headline: NOTICE_HEADLINE,
      severity: 'info',
      refs: [],
    }),
  });

  const at = (offset: number) => new Date(Date.now() + offset).toISOString();
  await f.stub.persistMessageBatch(f.chatSessionId, [
    {
      messageId: 'injected-1',
      role: 'user',
      content: 'Reminder from SAM: call get_instructions first.',
      toolMetadata: null,
      timestamp: at(10),
      origin: 'system',
    },
    {
      messageId: 'tool-1',
      role: 'tool',
      content: 'total 4',
      toolMetadata: JSON.stringify({
        toolCallId: 'call-1',
        toolName: 'Bash',
        title: 'ls -l',
        status: 'completed',
      }),
      timestamp: at(20),
    },
    {
      messageId: 'reply-1',
      role: 'assistant',
      content: 'The **second** one:\n\n',
      toolMetadata: null,
      timestamp: at(30),
    },
    {
      messageId: 'reply-2',
      role: 'assistant',
      content: '- keeps the legend\n',
      toolMetadata: null,
      timestamp: at(31),
    },
    {
      messageId: 'reply-3',
      role: 'assistant',
      content: '- drops the grid',
      toolMetadata: null,
      timestamp: at(32),
    },
  ]);

  // The ask is filed after everything above: `askedAt` is its creation time.
  await new Promise((resolve) => setTimeout(resolve, 60));
  const created = await samInboxAskCreate.run(operationContext(f.userId), {
    projectId: f.projectId,
    assigneeUserId: f.userId,
    kind: 'review',
    title: 'Confirm the chart choice.',
    body: 'I went with the second one.',
    sourceSessionId: f.chatSessionId,
    sourceTaskId: f.taskId,
  });

  // After the ask: SAM delivers two more messages to the agent. The second carries more beside
  // it than a Context returns (eight links at close to the longest address a notice may hold).
  await new Promise((resolve) => setTimeout(resolve, 20));
  await f.stub.acceptPromptDelivery({
    deliveryId: `context-since-${f.id}`,
    targetSessionId: f.chatSessionId,
    displayContent: 'Human response to ask 01TESTASK2: Go ahead',
    senderType: 'system',
    sourceKind: 'inbox_reply',
    notice: buildSamNotice({
      type: 'inbox.answer',
      headline: SINCE_HEADLINE,
      severity: 'info',
      refs: [],
    }),
  });
  await f.stub.acceptPromptDelivery({
    deliveryId: `context-large-${f.id}`,
    targetSessionId: f.chatSessionId,
    displayContent: 'Human response to ask 01TESTASK3: See the links',
    senderType: 'system',
    sourceKind: 'inbox_reply',
    notice: LARGE_NOTICE,
  });
  return { f, cookie, uploadId, ref: created.ref };
}

const NOTICE_HEADLINE = 'Your earlier question was answered: The second one';
const SINCE_HEADLINE = 'Your later question was answered: Go ahead';
const LARGE_HEADLINE = 'Your question was answered with eight links';
const LARGE_NOTICE = buildSamNotice({
  type: 'inbox.answer',
  headline: LARGE_HEADLINE,
  severity: 'info',
  refs: Array.from({ length: 8 }, (_, index) => ({
    kind: 'pull_request' as const,
    id: `pr-${index}`,
    label: `Pull request ${index}`,
    status: null,
    url: `https://example.com/${'segment/'.repeat(230)}${index}`,
  })),
});

describe("an inbox item's Context holds the chat's own rows", () => {
  it('gives the app each message with what the chat renderer reads, and a model none of it', async () => {
    const { f, cookie, uploadId, ref } = await chatWithAnAsk();

    const response = await app().request(
      `/api/projects/${f.projectId}/inbox/items/${encodeURIComponent(ref)}?context=true`,
      { headers: { Cookie: cookie } },
      testEnv
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as InboxItemResponse;
    const before = body.context?.before ?? [];

    // Whole messages, oldest first: the tool run is not one of them, and the reply is one
    // message although it was stored as three rows.
    expect(before.map((message) => [message.role, message.origin ?? null])).toEqual([
      ['user', null],
      ['user', null],
      ['user', 'system'],
      ['assistant', null],
    ]);
    const [person, notice, injected, reply] = before;
    expect(person?.content).toContain('Which of these do you prefer?');
    // The files sent with the message, as the chat's own message read returns them.
    expect(person?.toolMetadata).toMatchObject({
      attachments: [
        expect.objectContaining({ uploadId, filename: 'chart.png', size: PNG_BYTES.byteLength }),
      ],
    });
    expect(injected).toMatchObject({ origin: 'system', toolMetadata: null });
    expect(reply?.content).toBe('The **second** one:\n\n- keeps the legend\n- drops the grid');
    expect(reply).not.toHaveProperty('toolMetadata');
    // What marks a row as SAM's own words to the agent, so the app does not draw it as the reader's.
    expect(notice?.toolMetadata).toMatchObject({
      kind: 'durable_prompt_delivery',
      [SAM_NOTICE_METADATA_KEY]: expect.objectContaining({
        headline: NOTICE_HEADLINE,
      }),
    });
    // Tool output never rides along: a tool run is a count on the other side of the ask.
    expect(JSON.stringify(body.context)).not.toContain('total 4');

    // What SAM delivered after the ask is told apart the same way on that side.
    const since = body.context?.since.messages ?? [];
    expect(since.map((message) => message.role)).toEqual(['user', 'user']);
    const [later, large] = since;
    expect(later?.toolMetadata).toMatchObject({
      [SAM_NOTICE_METADATA_KEY]: expect.objectContaining({ headline: SINCE_HEADLINE }),
    });
    expect(later).not.toHaveProperty('toolMetadataOmitted');
    // The large one really is stored whole, and really is over the bound a Context returns.
    expect(JSON.stringify(LARGE_NOTICE).length).toBeGreaterThan(6_000);
    expect(LARGE_NOTICE.refs).toHaveLength(8);
    // Left out, and said to be: never returned as a message with nothing beside it, which the
    // app would draw as the reader's own words.
    expect(large).toMatchObject({ toolMetadata: null, toolMetadataOmitted: true });
    expect(JSON.stringify(body.context)).not.toContain(LARGE_HEADLINE);

    // The same item through the operation a Connector or an agent calls.
    const forModel = await samInboxItemGet.run(
      operationContext(f.userId),
      v.parse(samInboxItemGet.input, { projectId: f.projectId, ref, context: true })
    );
    const modelMessages = forModel.context?.before ?? [];
    expect(modelMessages.map((message) => message.role)).toEqual([
      'user',
      'user',
      'user',
      'assistant',
    ]);
    expect(JSON.stringify(forModel.context)).not.toContain(NOTICE_HEADLINE);
    for (const message of modelMessages) expect(message).not.toHaveProperty('toolMetadata');
    expect(modelMessages[0]?.content).toContain('chart.png');
    // The same messages on the other side of the ask, with nothing beside them either.
    const modelSince = forModel.context?.since.messages ?? [];
    expect(modelSince.map((message) => message.id)).toEqual(since.map((message) => message.id));
    for (const message of modelSince) {
      expect(message).not.toHaveProperty('toolMetadata');
      expect(message).not.toHaveProperty('toolMetadataOmitted');
    }
    expect(JSON.stringify(forModel.context)).not.toContain(SINCE_HEADLINE);

    // An input cannot ask for it: the app's route is the only caller that can.
    const asked = await samInboxItemGet.run(operationContext(f.userId), {
      ...v.parse(samInboxItemGet.input, { projectId: f.projectId, ref, context: true }),
      contextRowMetadata: true,
      rowMetadata: true,
    } as never);
    const askedText = JSON.stringify(asked.context);
    expect(asked.context?.before).toHaveLength(4);
    expect(askedText).not.toContain('toolMetadata');
    expect(askedText).not.toContain(NOTICE_HEADLINE);
    expect(askedText).not.toContain(SINCE_HEADLINE);
    // The text still names the file (the agent's own copy of the message); the row's record of
    // what was sent does not come along.
    expect(JSON.stringify(forModel.context)).not.toContain('"attachments"');
  });
});
