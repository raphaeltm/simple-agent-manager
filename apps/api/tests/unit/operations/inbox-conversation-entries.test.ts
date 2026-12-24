/**
 * Update notes and response links (`inbox_conversation_entries`), through the MCP handlers and
 * the person's read, on a real SQLite engine with the table built from its own migration, so the
 * guards and the upsert's conflict target are evaluated rather than assumed (rule 28).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  getAgentItem,
  getInboxItem,
  type OperationContext,
} from '@simple-agent-manager/operations';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const edge = vi.hoisted(() => ({ messages: vi.fn(), comments: vi.fn(), createComment: vi.fn() }));
vi.mock('../../../src/services/project-data', async (original) => ({
  ...(await original<typeof import('../../../src/services/project-data')>()),
  getSessionAccess: async () => ({ session: { id: 'chat' }, access: { found: true } }),
  getMessages: edge.messages,
  listInboxItemCommentThreads: edge.comments,
  createInboxItemComment: edge.createComment,
  getMailboxMessage: async (_env: unknown, _project: string, id: string) => ({
    id,
    sourceKind: 'inbox_reply',
    targetSessionId: 'chat',
    senderType: 'human',
    metadata: { inboxRef: 'ask:q' },
  }),
}));

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { createOperationPorts } from '../../../src/operation-ports';
import {
  handleInboxGetItem,
  handleInboxRespond,
  handleInboxUpdateItem,
} from '../../../src/routes/mcp/inbox-tools';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const MIGRATION = readFileSync(
  resolve(__dirname, '../../../src/db/migrations/0278_inbox_conversation_entries.sql'),
  'utf8'
);

let sqlite: Database.Database;
let env: Env;
const source = {
  projectId: 'p',
  userId: 'owner',
  sessionId: 'chat',
  taskId: 'task',
  workspaceId: 'ws',
};
const token = { ...source, chatSessionId: 'chat', createdAt: new Date().toISOString() };

function insert(table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row);
  sqlite
    .prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...Object.values(row));
}
function ctx(): OperationContext {
  return {
    env,
    ports: createOperationPorts(env),
    actor: { userId: 'owner', via: 'workspace-agent', scopes: new Set(['sam.read', 'sam.write']) },
    requestId: 'test',
  };
}
function ask(id: string, over: Record<string, unknown> = {}) {
  insert('asks', {
    id,
    project_id: 'p',
    source_session_id: 'chat',
    source_task_id: 'task',
    assignee_kind: 'user',
    assignee_user_id: 'owner',
    kind: 'review',
    blocking: 0,
    status: 'open',
    title: 'Review the proposal',
    body_md: 'First wording.',
    created_at: 1000,
    updated_at: 1000,
    ...over,
  });
}
function file(id: string, projectId = 'p') {
  insert('project_files', {
    id,
    project_id: projectId,
    filename: `${id}.pdf`,
    mime_type: 'application/pdf',
    size_bytes: 10,
    uploaded_by: 'owner',
    r2_key: `k/${id}`,
  });
}
function thread(id: string, body = 'Here it is.') {
  return {
    id,
    anchor: { type: 'inbox_item', itemId: 'q' },
    status: 'open',
    author: { kind: 'agent', id: 'chat', name: null },
    createdAt: 5000,
    updatedAt: 5000,
    comments: [{ id: `${id}-c`, body, author: { kind: 'agent', id: 'chat', name: null } }],
  };
}
type Payload = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
function payload(response: Awaited<ReturnType<typeof handleInboxGetItem>>): Payload {
  if (!('result' in response)) throw new Error(JSON.stringify(response));
  const result = response.result as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0]!.text) as Payload;
}
function failure(response: Awaited<ReturnType<typeof handleInboxGetItem>>): string {
  if (!('error' in response)) throw new Error(`expected an error: ${JSON.stringify(response)}`);
  return JSON.stringify(response.error);
}
const entries = (where = '1 = 1') =>
  sqlite
    .prepare(
      `SELECT project_id, item_ref, kind, thread_id, session_id, detail_json
         FROM inbox_conversation_entries WHERE ${where} ORDER BY created_at, id`
    )
    .all() as Array<{
    project_id: string;
    item_ref: string;
    kind: string;
    thread_id: string | null;
    session_id: string;
    detail_json: string;
  }>;
const update = (params: Record<string, unknown>, as = token) =>
  handleInboxUpdateItem('update', { ref: 'ask:q', ...params }, as, env);
const respond = (params: Record<string, unknown>, as = token) =>
  handleInboxRespond('respond', { ref: 'ask:q', body: 'Here it is.', ...params }, as, env);
const agentRead = async () =>
  payload(await handleInboxGetItem('get', { ref: 'ask:q' }, token, env)).item.conversation;

beforeEach(() => {
  vi.clearAllMocks();
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  // The real DDL, so the partial unique index the response-links upsert targets exists.
  sqlite.exec('DROP TABLE inbox_conversation_entries');
  sqlite.exec(MIGRATION);
  insert('users', { id: 'owner', name: 'Owner', email: 'owner@x.test', status: 'active' });
  insert('projects', { id: 'p', user_id: 'owner', name: 'Project' });
  insert('projects', { id: 'p2', user_id: 'owner', name: 'Other project' });
  insert('project_members', { project_id: 'p', user_id: 'owner', role: 'owner', status: 'active' });
  insert('tasks', {
    id: 'task',
    project_id: 'p',
    user_id: 'owner',
    chat_session_id: 'chat',
    status: 'in_progress',
  });
  env = { DATABASE: createSqliteD1(sqlite), CHAT_SESSION_MESSAGE_LIMIT: '2' } as unknown as Env;
  edge.comments.mockResolvedValue({ threads: [], hasMore: false });
  edge.messages.mockResolvedValue({ messages: [], hasMore: false });
  edge.createComment.mockImplementation(async () => ({
    thread: thread('response-1'),
    commentId: 'response-1-c',
    idempotent: false,
  }));
});
afterEach(() => sqlite.close());

describe('update notes', () => {
  it('an update that adds a file leaves a note the agent and the person both read', async () => {
    ask('q');
    file('report');
    const result = payload(
      await update({
        why: 'Second wording.',
        links: [{ kind: 'file', id: 'report', label: 'Report' }],
        note: 'Added the PDF you asked for.',
      })
    );
    expect(result).toMatchObject({ ref: 'ask:q', status: 'open' });

    const expected = {
      titleChanged: false,
      textChanged: true,
      addedLinks: [{ kind: 'file', id: 'report', label: 'Report' }],
      removedLinkCount: 0,
      note: 'Added the PDF you asked for.',
    };
    const agent = await agentRead();
    expect(agent.updates).toEqual([expect.objectContaining(expected)]);
    expect(agent.entriesTruncated).toBe(false);

    const person = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(person.conversation?.updates).toEqual([expect.objectContaining(expected)]);
    // The edit itself landed in the same write.
    expect(sqlite.prepare('SELECT body_md FROM asks WHERE id = ?').get('q')).toEqual({
      body_md: 'Second wording.',
    });
  });

  it('never reports a field the agent did not send as changed', async () => {
    ask('q', { links_json: JSON.stringify([{ kind: 'file', id: 'old', label: null }]) });
    payload(await update({ title: 'Review the second proposal' }));
    expect(JSON.parse(entries()[0]!.detail_json)).toEqual({
      titleChanged: true,
      textChanged: false,
      addedLinks: [],
      removedLinkCount: 0,
      note: null,
    });
    // The omitted links were not overwritten either.
    expect(sqlite.prepare('SELECT links_json FROM asks WHERE id = ?').get('q')).toEqual({
      links_json: JSON.stringify([{ kind: 'file', id: 'old', label: null }]),
    });
  });

  it('reports only the links that are new, and counts the ones dropped', async () => {
    file('kept');
    file('added');
    ask('q', {
      links_json: JSON.stringify([
        { kind: 'file', id: 'dropped', label: null },
        { kind: 'file', id: 'kept', label: null },
      ]),
    });
    payload(
      await update({
        links: [
          { kind: 'file', id: 'kept' },
          { kind: 'file', id: 'added' },
        ],
      })
    );
    expect(JSON.parse(entries()[0]!.detail_json)).toMatchObject({
      addedLinks: [{ kind: 'file', id: 'added', label: null }],
      removedLinkCount: 1,
      textChanged: false,
      titleChanged: false,
    });
  });

  it('records a note even when the same wording is sent again', async () => {
    ask('q');
    payload(await update({ why: 'First wording.' }));
    expect(JSON.parse(entries()[0]!.detail_json)).toMatchObject({
      titleChanged: false,
      textChanged: false,
      addedLinks: [],
    });
  });

  it('another chat or project cannot leave a note on the item, and the filing chat can', async () => {
    ask('q');
    expect(
      failure(await update({ why: 'Hijacked.' }, { ...token, chatSessionId: 'other' }))
    ).toMatch(/not found/i);
    expect(failure(await update({ why: 'Hijacked.' }, { ...token, projectId: 'p2' }))).toMatch(
      /not found/i
    );
    expect(entries()).toEqual([]);
    expect(sqlite.prepare('SELECT body_md FROM asks WHERE id = ?').get('q')).toEqual({
      body_md: 'First wording.',
    });
    // Owner control: the same call from the filing chat writes exactly one note.
    payload(await update({ why: 'Mine.' }));
    expect(entries()).toHaveLength(1);
    expect(entries()[0]).toMatchObject({ project_id: 'p', item_ref: 'ask:q', session_id: 'chat' });
  });

  it('writes no note when the item closes between the read and the write', async () => {
    ask('q');
    const batch = env.DATABASE.batch.bind(env.DATABASE);
    const spy = vi.spyOn(env.DATABASE, 'batch').mockImplementation(async (statements) => {
      sqlite.prepare(`UPDATE asks SET status = 'answered' WHERE id = 'q'`).run();
      return batch(statements);
    });
    expect(failure(await update({ why: 'Too late.' }))).toMatch(/already answered/i);
    spy.mockRestore();
    expect(entries()).toEqual([]);
    expect(sqlite.prepare('SELECT body_md FROM asks WHERE id = ?').get('q')).toEqual({
      body_md: 'First wording.',
    });
  });

  it('refuses a note alone, and a note over the configured length, writing nothing', async () => {
    ask('q');
    expect(failure(await update({ note: 'Just saying.' }))).toMatch(/title, why or links/i);
    expect(failure(await update({ why: 'New.', note: 'x'.repeat(301) }))).toMatch(
      /note exceeds 300/
    );
    expect(entries()).toEqual([]);
    expect(sqlite.prepare('SELECT body_md FROM asks WHERE id = ?').get('q')).toEqual({
      body_md: 'First wording.',
    });
  });

  it('returns the newest notes oldest first and says when older ones were left out', async () => {
    ask('q');
    const detail = JSON.stringify({
      titleChanged: false,
      textChanged: true,
      addedLinks: [],
      removedLinkCount: 0,
      note: null,
    });
    // More notes than one read returns (default inbox.conversationUpdatesMax is 100).
    for (let index = 1; index <= 103; index += 1)
      insert('inbox_conversation_entries', {
        id: `u${String(index).padStart(3, '0')}`,
        project_id: 'p',
        item_ref: 'ask:q',
        kind: 'update',
        session_id: 'chat',
        detail_json: detail,
        created_at: index,
      });
    const conversation = await agentRead();
    expect(conversation.entriesTruncated).toBe(true);
    expect(conversation.updates).toHaveLength(100);
    expect(conversation.updates[0].id).toBe('u004');
    expect(conversation.updates[99].id).toBe('u103');
  });

  it('skips a malformed note and keeps the readable ones', async () => {
    ask('q');
    payload(await update({ why: 'Readable.' }));
    insert('inbox_conversation_entries', {
      id: 'broken',
      project_id: 'p',
      item_ref: 'ask:q',
      kind: 'update',
      session_id: 'chat',
      detail_json: '{not json',
      created_at: Date.now() + 1,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const conversation = await agentRead();
    expect(conversation.updates).toHaveLength(1);
    expect(conversation.updates[0].textChanged).toBe(true);
    expect(warn.mock.calls.some(([line]) => String(line).includes('"entryId":"broken"'))).toBe(
      true
    );
    warn.mockRestore();
  });
});

describe('response links', () => {
  it('a response carries its file link to the agent and the person', async () => {
    ask('q');
    file('report');
    const result = payload(
      await respond({ links: [{ kind: 'file', id: 'report', label: 'Report' }] })
    );
    expect(result.links).toEqual([{ kind: 'file', id: 'report', label: 'Report' }]);
    edge.comments.mockResolvedValue({
      threads: [thread('response-1'), thread('response-0', 'No file here.')],
      hasMore: false,
    });
    const agent = await agentRead();
    expect(agent.responses).toEqual([
      expect.objectContaining({
        id: 'response-1',
        links: [{ kind: 'file', id: 'report', label: 'Report' }],
      }),
      expect.objectContaining({ id: 'response-0', links: [] }),
    ]);
    const person = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(person.conversation?.responses[0]).toMatchObject({
      id: 'response-1',
      links: [{ kind: 'file', id: 'report', label: 'Report' }],
    });
  });

  it("refuses another project's file before storing the response", async () => {
    ask('q');
    file('foreign', 'p2');
    expect(failure(await respond({ links: [{ kind: 'file', id: 'foreign' }] }))).toMatch(
      /links\[0\] \(file\)/
    );
    expect(edge.createComment).not.toHaveBeenCalled();
    expect(entries()).toEqual([]);
  });

  it('a response without links stores no entry, and repeating one replaces its links', async () => {
    ask('q');
    file('first');
    file('second');
    payload(await respond({}));
    expect(entries()).toEqual([]);
    payload(await respond({ links: [{ kind: 'file', id: 'first' }] }));
    payload(await respond({ links: [{ kind: 'file', id: 'second' }] }));
    const stored = entries();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ kind: 'response_links', thread_id: 'response-1' });
    expect(JSON.parse(stored[0]!.detail_json)).toEqual({
      links: [{ kind: 'file', id: 'second', label: null }],
    });
  });

  it('reads only the links stored for this project and this item', async () => {
    ask('q');
    const links = (id: string) => JSON.stringify({ links: [{ kind: 'file', id, label: null }] });
    const row = (over: Record<string, unknown>) =>
      insert('inbox_conversation_entries', {
        kind: 'response_links',
        session_id: 'chat',
        created_at: 1,
        ...over,
      });
    // Same thread id under another project, and another thread filed under a different item.
    row({
      id: 'e1',
      project_id: 'p2',
      item_ref: 'ask:q',
      thread_id: 'response-1',
      detail_json: links('foreign'),
    });
    row({
      id: 'e2',
      project_id: 'p',
      item_ref: 'ask:other',
      thread_id: 'response-2',
      detail_json: links('other-item'),
    });
    // Owner control: this item's own link.
    row({
      id: 'e3',
      project_id: 'p',
      item_ref: 'ask:q',
      thread_id: 'response-3',
      detail_json: links('mine'),
    });
    edge.comments.mockResolvedValue({
      threads: [thread('response-1'), thread('response-2'), thread('response-3')],
      hasMore: false,
    });
    const conversation = await agentRead();
    expect(conversation.responses.map((response: Payload) => response.links)).toEqual([
      [],
      [],
      [{ kind: 'file', id: 'mine', label: null }],
    ]);
  });

  it('a reply-only continuation reads no entries', async () => {
    ask('q');
    payload(await update({ why: 'Changed.' }));
    const message = (id: string, sequence: number) => ({
      id,
      content: id,
      createdAt: 2000,
      sequence,
      toolMetadata: { source: 'inbox_reply', inboxRef: 'ask:q', userId: 'owner' },
    });
    edge.messages
      .mockResolvedValueOnce({ messages: [message('newer', 2)], hasMore: true })
      .mockResolvedValueOnce({ messages: [message('older', 1)], hasMore: false });
    const first = await getAgentItem(ctx(), source, { ref: 'ask:q' });
    expect(first.conversation?.updates).toHaveLength(1);
    const batch = vi.spyOn(env.DATABASE, 'batch');
    const next = await getAgentItem(ctx(), source, {
      ref: 'ask:q',
      replyCursor: first.conversation!.nextReplyCursor!,
    });
    expect(next.conversation?.replies.map((reply) => reply.id)).toEqual(['older']);
    expect(next.conversation?.updates).toEqual([]);
    expect(batch).not.toHaveBeenCalled();
    batch.mockRestore();
  });
});
