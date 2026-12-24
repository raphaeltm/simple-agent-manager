/**
 * Agent inbox tools (inbox slice D) through the real entry points (`.claude/rules/10`,
 * `.claude/rules/62`): the agent calls `inbox_write` / `inbox_read` on the real `/mcp` route (as
 * the listed domain groups, the way harnesses call them); the person reads and answers through
 * the real inbox routes behind the real auth middleware; answers reach the agent through the real
 * ProjectData Durable Object. Only the VM agent HTTP edge is stubbed.
 */
import { SELF } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { invalidateAdminSettings } from '../../src/services/admin-settings';
import { storeMcpToken } from '../../src/services/mcp-token';
import {
  callTool,
  fetchMock,
  get,
  post,
  seed,
  type Seeded,
  testEnv,
} from './helpers/inbox-harness';

async function callToolRaw(token: string, name: string, args: Record<string, unknown>) {
  const response = await SELF.fetch(`https://api.${testEnv.BASE_DOMAIN}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `${name}-raw`,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  return response.json<{ error?: { message: string }; result?: unknown }>();
}

type ListBody = { items: { ref: string; kind: string; blocking: boolean; title: string }[] };

async function deliveriesFor(s: Seeded, askId: string) {
  const snapshot = await s.project.getDurableExecutionSnapshot(s.chatSessionId);
  return snapshot.deliveries.filter(
    (delivery: { id: string }) => delivery.id === `inbox-ask:${askId}`
  );
}

async function agentMessages(s: Seeded, needle: string) {
  const { messages } = await s.project.getMessages(s.chatSessionId, 100);
  return messages.filter((message: { content: string }) => message.content.includes(needle));
}

describe('agent inbox tools through the real entry points', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation(async () => Response.json({ ok: true }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ask: filed, seen in the inbox and by inbox_read, answered from the inbox, the sleeping chat gets the answer once', async () => {
    const s = await seed();
    const filed = await callTool(s.token, 'inbox_write', {
      method: 'ask',
      title: 'Deploy the billing fix to staging first?',
      why: 'The migration touches invoices.',
      answer: 'confirm',
      groupKey: 'billing',
      idempotencyKey: 'billing-deploy',
    });
    const item = filed.inboxItem as {
      ref: string;
      id: string;
      sessionId: string;
      blocking: boolean;
    };
    expect(item).toMatchObject({ sessionId: s.chatSessionId, blocking: true });
    // A retried call files nothing new.
    const retried = await callTool(s.token, 'inbox_write', {
      method: 'ask',
      title: 'Deploy the billing fix to staging first?',
      answer: 'confirm',
      idempotencyKey: 'billing-deploy',
    });
    expect(retried).toMatchObject({ created: false, inboxItem: { ref: item.ref } });

    const inbox = await get<ListBody>(`/api/projects/${s.projectId}/inbox`, s.ownerCookie);
    expect(inbox.body.items).toEqual([
      expect.objectContaining({
        ref: item.ref,
        kind: 'question',
        blocking: true,
        title: 'Deploy the billing fix to staging first?',
      }),
    ]);
    const listed = await callTool(s.token, 'inbox_read', { method: 'list' });
    expect((listed.items as { ref: string }[]).map((entry) => entry.ref)).toEqual([item.ref]);
    // A blocking ask pauses the chat like request_human_input did.
    const sessions = await s.project.listSessions(null, 20, 0, null, null);
    expect(sessions.sessions.find((session) => session.id === s.chatSessionId)).toMatchObject({
      attention: { markerId: item.id, kind: 'needs_input' },
    });

    expect(await s.project.sleepSession(s.chatSessionId)).toBe(true);
    const answered = await post(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(item.ref)}/answer`,
      s.ownerCookie,
      { answer: 'Yes' }
    );
    expect(answered.status).toBe(200);
    expect(await deliveriesFor(s, item.id)).toEqual([
      expect.objectContaining({ sourceKind: 'inbox_ask', sourceTaskId: s.taskId }),
    ]);
    const notices = await agentMessages(s, 'The person answered your question');
    expect(notices).toHaveLength(1);
    expect(notices[0]!.content).toContain('Yes');
    const read = await callTool(s.token, 'inbox_read', { method: 'get', ref: item.ref });
    expect(read.item).toMatchObject({ status: 'answered', answer: 'Yes', fromThisChat: true });
    // The same answer again is settled, not delivered twice.
    await post(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(item.ref)}/answer`,
      s.ownerCookie,
      { answer: 'Yes' }
    );
    expect(await deliveriesFor(s, item.id)).toHaveLength(1);
  });

  it('review: non-blocking, does not pause the chat, "Looks good" reaches the agent once', async () => {
    const s = await seed();
    const filed = await callTool(s.token, 'inbox_write', {
      method: 'review',
      title: 'Please review the pricing page',
      links: [{ kind: 'chat', id: s.chatSessionId, label: 'This chat' }],
    });
    const item = filed.inboxItem as { ref: string; id: string; blocking: boolean };
    expect(item.blocking).toBe(false);
    const reviews = await get<ListBody>(
      `/api/projects/${s.projectId}/inbox?filter=reviews`,
      s.ownerCookie
    );
    expect(reviews.body.items.map((entry) => entry.ref)).toEqual([item.ref]);
    const sessions = await s.project.listSessions(null, 20, 0, null, null);
    expect(
      sessions.sessions.find((session) => session.id === s.chatSessionId)?.attention ?? null
    ).toBeNull();

    const answered = await post(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(item.ref)}/answer`,
      s.ownerCookie,
      {}
    );
    expect(answered.body).toMatchObject({ outcome: 'answered', agentNotified: true });
    expect(await agentMessages(s, 'it looks good')).toHaveLength(1);
    expect(await deliveriesFor(s, item.id)).toHaveLength(1);
  });

  it('result: filed through inbox_write, shown in Needs you, "Got it" leaves the chat asleep, a reply wakes it once', async () => {
    const s = await seed();
    const filed = await callTool(s.token, 'inbox_write', {
      method: 'result',
      title: 'The flaky login test is fixed',
      why: 'It was racing the session cookie. The fix is in the linked PR; CI is green.',
      links: [{ kind: 'chat', id: s.chatSessionId, label: 'This chat' }],
    });
    const item = filed.inboxItem as { ref: string; id: string; kind: string; blocking: boolean };
    expect(item).toMatchObject({ kind: 'result', blocking: false });
    expect(String(filed.message)).toContain('"Got it" does not wake you');

    const inbox = await get<ListBody>(`/api/projects/${s.projectId}/inbox`, s.ownerCookie);
    expect(inbox.body.items).toEqual([
      expect.objectContaining({ ref: item.ref, kind: 'result', blocking: false }),
    ]);
    // Not a review: the Reviews chip does not list it.
    const reviews = await get<ListBody>(
      `/api/projects/${s.projectId}/inbox?filter=reviews`,
      s.ownerCookie
    );
    expect(reviews.body.items).toEqual([]);
    // A result never pauses the chat.
    const sessions = await s.project.listSessions(null, 20, 0, null, null);
    expect(
      sessions.sessions.find((session) => session.id === s.chatSessionId)?.attention ?? null
    ).toBeNull();

    // "Got it": closed, nothing delivered to the sleeping chat.
    expect(await s.project.sleepSession(s.chatSessionId)).toBe(true);
    const gotIt = await post(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(item.ref)}/answer`,
      s.ownerCookie,
      {}
    );
    expect(gotIt.status).toBe(200);
    expect(gotIt.body).toMatchObject({ outcome: 'answered', agentNotified: false });
    expect(await deliveriesFor(s, item.id)).toEqual([]);
    const read = await callTool(s.token, 'inbox_read', { method: 'get', ref: item.ref });
    expect(read.item).toMatchObject({ status: 'answered', fromThisChat: true });

    // A second result answered with a reply reaches the agent exactly once.
    const second = await callTool(s.token, 'inbox_write', {
      method: 'result',
      title: 'Staging is on the new database',
    });
    const secondItem = second.inboxItem as { ref: string; id: string };
    const replied = await post(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(secondItem.ref)}/answer`,
      s.ownerCookie,
      { answer: 'Thanks. Do production next week.' }
    );
    expect(replied.body).toMatchObject({ outcome: 'answered', agentNotified: true });
    expect(await deliveriesFor(s, secondItem.id)).toEqual([
      expect.objectContaining({ sourceKind: 'inbox_ask', sourceTaskId: s.taskId }),
    ]);
    const notices = await agentMessages(s, 'The person replied to your inbox item');
    expect(notices).toHaveLength(1);
    expect(notices[0]!.content).toContain('Do production next week.');
  });

  it('archive: the item closes and the agent is not told', async () => {
    const s = await seed();
    const filed = await callTool(s.token, 'inbox_write', {
      method: 'ask',
      title: 'Which colour for the logo?',
      options: ['Green', 'Blue'],
      blocking: false,
    });
    const item = filed.inboxItem as { ref: string; id: string };
    const archived = await post(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(item.ref)}/archive`,
      s.ownerCookie
    );
    expect(archived.body).toMatchObject({ outcome: 'archived', agentNotified: false });
    expect(await agentMessages(s, 'archived')).toHaveLength(0);
    expect(await deliveriesFor(s, item.id)).toEqual([]);
    // Liveness: the agent can still read its item, and sees it was archived.
    const read = await callTool(s.token, 'inbox_read', { method: 'get', ref: item.ref });
    expect(read.item).toMatchObject({ status: 'archived' });
  });

  it('cancel: the agent closes its own item; it leaves the inbox and no notice is sent', async () => {
    const s = await seed();
    const filed = await callTool(s.token, 'inbox_write', {
      method: 'ask',
      title: 'Should I use the old API?',
    });
    const item = filed.inboxItem as { ref: string; id: string };
    const cancelled = await callTool(s.token, 'inbox_write', {
      method: 'cancel',
      ref: item.ref,
      reason: 'The docs answer it',
    });
    expect(cancelled).toEqual({ ref: item.ref, status: 'cancelled' });
    const inbox = await get<ListBody>(`/api/projects/${s.projectId}/inbox`, s.ownerCookie);
    expect(inbox.body.items.map((entry) => entry.ref)).not.toContain(item.ref);
    expect(await deliveriesFor(s, item.id)).toEqual([]);
    // The chat no longer reads as paused on it.
    const sessions = await s.project.listSessions(null, 20, 0, null, null);
    expect(
      sessions.sessions.find((session) => session.id === s.chatSessionId)?.attention ?? null
    ).toBeNull();
    const again = await callToolRaw(s.token, 'inbox_write', {
      method: 'cancel',
      ref: item.ref,
      reason: 'again',
    });
    expect(again.error?.message).toContain('already cancelled');
    // A late answer from the person loses.
    const late = await post(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(item.ref)}/answer`,
      s.ownerCookie,
      { answer: 'Yes' }
    );
    expect(late.status).toBe(409);
  });

  it('files and updates: a response carries a Library file, an edit leaves a note, the person and the agent read both', async () => {
    const s = await seed();
    const fileId = `file-${s.chatSessionId}`;
    const appendixId = `appendix-${s.chatSessionId}`;
    for (const [id, name] of [
      [fileId, 'proposal.pdf'],
      [appendixId, 'appendix.pdf'],
    ])
      await testEnv.DATABASE.prepare(
        `INSERT INTO project_files
           (id, project_id, filename, mime_type, size_bytes, uploaded_by, upload_source, status, r2_key, directory)
         VALUES (?, ?, ?, 'application/pdf', 2048, ?, 'agent', 'ready', ?, '/')`
      )
        .bind(id, s.projectId, name, s.ownerId, `library/${id}`)
        .run();
    const filed = await callTool(s.token, 'inbox_write', {
      method: 'review',
      title: 'Please review the proposal',
      why: 'First wording.',
    });
    const item = filed.inboxItem as { ref: string; id: string };
    const proposal = { kind: 'file', id: fileId, label: 'Proposal' };
    // Only ever attached to the response: the list and the item must read response links on D1.
    const appendix = { kind: 'file', id: appendixId, label: 'Appendix' };

    // A file that is not this project's is refused before anything is stored.
    const refused = await callToolRaw(s.token, 'inbox_write', {
      method: 'respond',
      ref: item.ref,
      body: 'Here it is.',
      links: [{ kind: 'file', id: 'not-a-file-of-this-project' }],
    });
    expect(refused.error?.message).toContain('links[0] (file)');

    const responded = await callTool(s.token, 'inbox_write', {
      method: 'respond',
      ref: item.ref,
      body: 'Here is the PDF.',
      links: [proposal, appendix],
    });
    expect(responded).toMatchObject({ ref: item.ref, links: [proposal, appendix] });
    const updated = await callTool(s.token, 'inbox_write', {
      method: 'update',
      ref: item.ref,
      why: 'Second wording.',
      links: [proposal],
      note: 'Added the PDF to the item too.',
    });
    expect(updated).toMatchObject({ ref: item.ref, status: 'open' });

    type Conversation = {
      responses: { body: string; links: unknown[] }[];
      updates: Record<string, unknown>[];
      nextUpdateCursor: string | null;
    };
    const note = {
      titleChanged: false,
      textChanged: true,
      addedLinks: [proposal],
      removedLinkCount: 0,
      note: 'Added the PDF to the item too.',
    };
    // The person, through the real inbox route.
    const detail = await get<{
      item: { body: string; fileCount?: number; filesTruncated?: boolean };
      conversation: Conversation;
      files?: { link: unknown; addedAt: number | null; source: Record<string, unknown> }[];
    }>(`/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(item.ref)}`, s.ownerCookie);
    expect(detail.status).toBe(200);
    expect(detail.body.item.body).toBe('Second wording.');
    // Only the stored response: the refused one left nothing behind.
    expect(detail.body.conversation.responses).toEqual([
      expect.objectContaining({ body: 'Here is the PDF.', links: [proposal, appendix] }),
    ]);
    expect(detail.body.conversation.updates).toEqual([expect.objectContaining(note)]);
    expect(detail.body.conversation.nextUpdateCursor).toBeNull();
    // The item's files in one list, newest first. The PDF is in the response and on the ask,
    // and is listed once, where the agent last put it (the edit that added it to the ask). The
    // appendix is only in the response.
    expect(detail.body.files).toEqual([
      {
        link: proposal,
        addedAt: expect.any(Number),
        source: { kind: 'update', noteId: expect.any(String) },
      },
      {
        link: appendix,
        addedAt: expect.any(Number),
        source: { kind: 'response', threadId: expect.any(String) },
      },
    ]);
    expect(detail.body.item.fileCount).toBe(2);
    expect(detail.body.item.filesTruncated).toBeUndefined();
    // The list row carries the same count, from the one list read.
    const listed = await get<{ items: { ref: string; fileCount?: number }[] }>(
      `/api/projects/${s.projectId}/inbox`,
      s.ownerCookie
    );
    expect(listed.status).toBe(200);
    expect(listed.body.items.find((row) => row.ref === item.ref)?.fileCount).toBe(2);
    // The agent, through inbox_read.
    const read = await callTool(s.token, 'inbox_read', { method: 'get', ref: item.ref });
    const conversation = (read.item as { conversation: Conversation }).conversation;
    expect(conversation.responses[0]).toMatchObject({
      body: 'Here is the PDF.',
      links: [proposal, appendix],
    });
    expect(conversation.updates).toEqual([expect.objectContaining(note)]);

    // The comment and its links are two writes. With the second one missing (as after a failed
    // write), neither reader is shown the words without the files; repeating the response
    // stores the links on the same response.
    await callTool(s.token, 'inbox_write', {
      method: 'respond',
      ref: item.ref,
      body: 'No files on this one.',
    });
    await testEnv.DATABASE.prepare(
      `DELETE FROM inbox_conversation_entries WHERE project_id = ? AND kind = 'response_links'`
    )
      .bind(s.projectId)
      .run();
    const bodies = (from: Conversation) => from.responses.map((response) => response.body);
    const withheld = await get<{ conversation: Conversation }>(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(item.ref)}`,
      s.ownerCookie
    );
    expect(bodies(withheld.body.conversation)).toEqual(['No files on this one.']);
    const agentWithheld = await callTool(s.token, 'inbox_read', { method: 'get', ref: item.ref });
    expect(bodies((agentWithheld.item as { conversation: Conversation }).conversation)).toEqual([
      'No files on this one.',
    ]);
    await callTool(s.token, 'inbox_write', {
      method: 'respond',
      ref: item.ref,
      body: 'Here is the PDF.',
      links: [proposal, appendix],
    });
    const repaired = await get<{ conversation: Conversation }>(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(item.ref)}`,
      s.ownerCookie
    );
    expect(repaired.body.conversation.responses).toEqual([
      expect.objectContaining({ body: 'Here is the PDF.', links: [proposal, appendix] }),
      expect.objectContaining({ body: 'No files on this one.', links: [] }),
    ]);
  });

  it('older edits: the person reads past one page of notes through the inbox route', async () => {
    const s = await seed();
    await testEnv.DATABASE.prepare(
      'INSERT INTO platform_settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    )
      .bind('inbox.conversationUpdatesMax', '10')
      .run();
    invalidateAdminSettings(testEnv);
    try {
      const filed = await callTool(s.token, 'inbox_write', {
        method: 'review',
        title: 'Please review the wording',
        why: 'Wording 0.',
      });
      const item = filed.inboxItem as { ref: string };
      for (let edit = 1; edit <= 12; edit += 1)
        await callTool(s.token, 'inbox_write', {
          method: 'update',
          ref: item.ref,
          why: `Wording ${edit}.`,
          note: `Edit ${edit}`,
        });
      type Page = {
        conversation: { updates: { note: string | null }[]; nextUpdateCursor: string | null };
        files?: unknown[];
      };
      const path = `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(item.ref)}`;
      const first = await get<Page>(path, s.ownerCookie);
      expect(first.status).toBe(200);
      expect(first.body.conversation.updates.map((update) => update.note)).toEqual(
        Array.from({ length: 10 }, (_, index) => `Edit ${index + 3}`)
      );
      const cursor = first.body.conversation.nextUpdateCursor;
      expect(cursor).toEqual(expect.any(String));
      expect(first.body.files).toEqual([]);
      // The cursor reaches the operation through the route: the two older notes, not page one.
      const older = await get<Page>(
        `${path}?updateCursor=${encodeURIComponent(cursor!)}`,
        s.ownerCookie
      );
      expect(older.status).toBe(200);
      expect(older.body.conversation.updates.map((update) => update.note)).toEqual([
        'Edit 1',
        'Edit 2',
      ]);
      expect(older.body.conversation.nextUpdateCursor).toBeNull();
      expect(older.body.files).toBeUndefined();
      // A cursor that is not one of SAM's is refused, not ignored.
      const forged = await get<unknown>(`${path}?updateCursor=nonsense`, s.ownerCookie);
      expect(forged.status).toBe(400);
    } finally {
      await testEnv.DATABASE.prepare('DELETE FROM platform_settings WHERE key = ?')
        .bind('inbox.conversationUpdatesMax')
        .run();
      invalidateAdminSettings(testEnv);
    }
  });

  it('a reply answered with a file: the item holds the reply and each response with its own files, and nothing else from the chat', async () => {
    const s = await seed();
    const files = ['draft', 'final'].map((name) => `${name}-${s.chatSessionId}`);
    for (const id of files)
      await testEnv.DATABASE.prepare(
        `INSERT INTO project_files
           (id, project_id, filename, mime_type, size_bytes, uploaded_by, upload_source, status, r2_key, directory)
         VALUES (?, ?, ?, 'application/pdf', 2048, ?, 'agent', 'ready', ?, '/')`
      )
        .bind(id, s.projectId, `${id}.pdf`, s.ownerId, `library/${id}`)
        .run();
    const [draft, final] = files.map((id) => ({ kind: 'file', id, label: null }));
    const filed = await callTool(s.token, 'inbox_write', {
      method: 'review',
      title: 'Please review the report',
    });
    const item = filed.inboxItem as { ref: string };
    const path = `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(item.ref)}`;
    const respond = (
      body: string,
      links: { kind: string; id: string }[],
      replyMessageId?: string
    ) =>
      callTool(s.token, 'inbox_write', {
        method: 'respond',
        ref: item.ref,
        body,
        // The agent gives no label; the stored link reads back with a null one.
        links: links.map(({ kind, id }) => ({ kind, id })),
        ...(replyMessageId ? { replyMessageId } : {}),
      });

    // Against the real comment store: the same response again is one response; the same words
    // with another file is a second response, and the first keeps its file.
    const first = await respond('Report attached.', [draft]);
    const repeated = await respond('Report attached.', [draft]);
    expect((repeated.thread as { id: string }).id).toBe((first.thread as { id: string }).id);
    const second = await respond('Report attached.', [final]);
    expect((second.thread as { id: string }).id).not.toBe((first.thread as { id: string }).id);

    // What the agent's chat holds besides the item: none of it belongs in the item.
    await s.project.persistMessage(s.chatSessionId, 'assistant', 'Thinking it over.', null);
    await s.project.persistMessage(
      s.chatSessionId,
      'tool',
      'ran a command',
      JSON.stringify({ kind: 'tool_call', title: 'bash' })
    );
    await s.project.persistMessage(s.chatSessionId, 'user', 'An ordinary chat message.', null);
    const reply = await post(`${path}/reply`, s.ownerCookie, { content: 'Is this the last one?' });
    expect(reply.status, JSON.stringify(reply.body)).toBe(202);
    await respond('Yes, this is the final version.', [final], String(reply.body.messageId));

    const detail = await get<{
      item: { withAgent: boolean };
      conversation: {
        replies: { id: string; content: string }[];
        responses: { body: string; links: unknown[] }[];
        updates: unknown[];
      };
    }>(path, s.ownerCookie);
    expect(detail.status).toBe(200);
    expect(detail.body.item.withAgent).toBe(false);
    expect(detail.body.conversation.replies).toEqual([
      expect.objectContaining({ id: reply.body.messageId, content: 'Is this the last one?' }),
    ]);
    expect(
      detail.body.conversation.responses.map((response) => [response.body, response.links])
    ).toEqual([
      ['Report attached.', [draft]],
      ['Report attached.', [final]],
      ['Yes, this is the final version.', [final]],
    ]);
    expect(detail.body.conversation.updates).toEqual([]);
    const shown = JSON.stringify(detail.body.conversation);
    for (const hidden of ['Thinking it over.', 'ran a command', 'An ordinary chat message.'])
      expect(shown).not.toContain(hidden);
  });

  it('a response on a secret request carries its links to the person', async () => {
    const s = await seed();
    const fileId = `guide-${s.chatSessionId}`;
    await testEnv.DATABASE.prepare(
      `INSERT INTO project_files
         (id, project_id, filename, mime_type, size_bytes, uploaded_by, upload_source, status, r2_key, directory)
       VALUES (?, ?, 'where-to-find-the-key.md', 'text/markdown', 512, ?, 'agent', 'ready', ?, '/')`
    )
      .bind(fileId, s.projectId, s.ownerId, `library/${fileId}`)
      .run();
    const created = await callTool(s.token, 'request_secret', {
      name: 'STRIPE_API_KEY',
      reason: 'Create a webhook endpoint',
    });
    const ref = `secret:${(created.secretRequest as { id: string }).id}`;
    const guide = { kind: 'file', id: fileId, label: 'Where to find the key' };
    await callTool(s.token, 'inbox_write', {
      method: 'respond',
      ref,
      body: 'This guide shows where the key is.',
      links: [guide],
    });
    const detail = await get<{ conversation: { responses: { links: unknown[] }[] } | null }>(
      `/api/projects/${s.projectId}/inbox/items/${encodeURIComponent(ref)}`,
      s.ownerCookie
    );
    expect(detail.status).toBe(200);
    expect(detail.body.conversation?.responses).toEqual([
      expect.objectContaining({ body: 'This guide shows where the key is.', links: [guide] }),
    ]);
  });

  it('get_instructions tells every task-backed session to use the inbox, in task and conversation mode', async () => {
    const s = await seed();
    const conversationToken = `${s.token}-conversation`;
    await testEnv.DATABASE.prepare(`UPDATE tasks SET task_mode = 'conversation' WHERE id = ?`)
      .bind(s.taskId)
      .run();
    await storeMcpToken(testEnv.KV, conversationToken, {
      taskId: s.taskId,
      taskMode: 'conversation',
      projectId: s.projectId,
      userId: s.ownerId,
      workspaceId: s.workspaceId,
      chatSessionId: s.chatSessionId,
      agentSessionId: s.agentSessionId,
      createdAt: new Date().toISOString(),
    });
    for (const token of [s.token, conversationToken]) {
      const res = await SELF.fetch(`https://api.${testEnv.BASE_DOMAIN}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'gi',
          method: 'tools/call',
          params: { name: 'get_instructions', arguments: {} },
        }),
      });
      const payload = await res.json<{ result: { content: { text: string }[] } }>();
      const lines = JSON.parse(payload.result.content[0]!.text).instructions as string[];
      expect(
        lines.filter((line) => line.startsWith('Nobody reads this chat.')),
        token
      ).toHaveLength(1);
      const rule = lines.find((line) => line.startsWith('Nobody reads this chat.'))!;
      // Finished work goes to the inbox as a result, written for a person, and only when it
      // matters (inbox Result items).
      expect(rule).toContain('method `result`');
      expect(rule).toContain('another agent dispatched this task');
      expect(rule).toContain('Write like a short note to a colleague, in clear, simple language');
      // Every item gets brief, easy-to-read markdown context (Raphaël, 2026-11-18).
      expect(rule).toContain('`why` always gives brief, easy-to-read context in markdown');
      // Nothing tells the agent to answer only in the chat.
      expect(lines.some((line) => line.includes('Respond to their messages directly'))).toBe(false);
    }
    const response = await SELF.fetch(`https://api.${testEnv.BASE_DOMAIN}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'gi',
        method: 'tools/call',
        params: { name: 'get_instructions', arguments: {} },
      }),
    });
    const body = await response.json<{ result: { content: { text: string }[] } }>();
    const instructions = JSON.parse(body.result.content[0]!.text).instructions as string[];
    expect(instructions.some((line) => line.startsWith('Nobody reads this chat.'))).toBe(true);
  });
});
