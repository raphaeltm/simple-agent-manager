/**
 * Update notes and response links (`inbox_conversation_entries`), through the MCP handlers and
 * the person's read, on a real SQLite engine with the table built from its own migration, so the
 * guards and the insert's conflict target are evaluated rather than assumed (rule 28).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  getAgentItem,
  getInboxItem,
  type OperationContext,
  samInboxItemGet,
} from '@simple-agent-manager/operations';
import type { InboxItemCommentThread } from '@simple-agent-manager/shared';
import Database from 'better-sqlite3';
import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const edge = vi.hoisted(() => ({
  messages: vi.fn(),
  comments: vi.fn(),
  createComment: vi.fn(),
  access: vi.fn(),
}));
vi.mock('../../../src/services/project-data', async (original) => ({
  ...(await original<typeof import('../../../src/services/project-data')>()),
  getSessionAccess: edge.access,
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
function ctx(userId = 'owner'): OperationContext {
  return {
    env,
    ports: createOperationPorts(env),
    actor: { userId, via: 'workspace-agent', scopes: new Set(['sam.read', 'sam.write']) },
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
function thread(id: string, body = 'Here it is.'): InboxItemCommentThread {
  return {
    id,
    itemId: 'q',
    status: 'open',
    author: { kind: 'agent', id: 'chat', name: 'Agent' },
    body,
    createdAt: 5000,
    updatedAt: 5000,
    replies: [],
  };
}
/** Response threads the comment core holds, by the mutation id that created each (as it does). */
let stored: Map<string, InboxItemCommentThread>;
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
  edge.access.mockResolvedValue({ session: { id: 'chat' }, access: { found: true } });
  stored = new Map();
  // Like the comment core: one thread per mutation id, the same thread again on a repeat.
  edge.createComment.mockImplementation(
    async (_env: unknown, _project: string, input: { clientMutationId: string; body: string }) => {
      const existing = stored.get(input.clientMutationId);
      // The core keeps the mutation id on the thread it creates (`toInboxItemCommentThread`).
      const made = existing ?? {
        ...thread(`response-${stored.size + 1}`, input.body),
        clientMutationId: input.clientMutationId,
      };
      stored.set(input.clientMutationId, made);
      return { thread: made, commentId: made.id, idempotent: Boolean(existing) };
    }
  );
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
    expect(agent.nextUpdateCursor).toBeNull();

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
    // A real task of another project whose chat has the same id: the token resolves, so only
    // the write's own `project_id` predicate stands between it and the item.
    insert('tasks', {
      id: 'task2',
      project_id: 'p2',
      user_id: 'owner',
      chat_session_id: 'chat',
      status: 'in_progress',
    });
    expect(
      failure(await update({ why: 'Hijacked.' }, { ...token, projectId: 'p2', taskId: 'task2' }))
    ).toMatch(/not found/i);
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

  it('accepts a note of exactly the configured length, folds it to one line, drops a blank one', async () => {
    ask('q');
    payload(await update({ why: 'One.', note: 'x'.repeat(300) }));
    payload(await update({ why: 'Two.', note: '  first line\n\tsecond line  ' }));
    payload(await update({ why: 'Three.', note: ' \n ' }));
    expect(entries().map((row) => JSON.parse(row.detail_json).note)).toEqual([
      'x'.repeat(300),
      'first line second line',
      null,
    ]);
  });

  it('clearing the links or the text is reported, and a relabelled link counts as changed', async () => {
    file('a');
    file('b');
    ask('q', {
      links_json: JSON.stringify([
        { kind: 'file', id: 'a', label: 'Draft' },
        { kind: 'file', id: 'b', label: null },
      ]),
    });
    // Same files, one under a new label: the person sees a different card.
    payload(
      await update({
        links: [
          { kind: 'file', id: 'a', label: 'Approved final' },
          { kind: 'file', id: 'b' },
        ],
      })
    );
    payload(await update({ links: [], why: '' }));
    const [relabelled, cleared] = entries().map((row) => JSON.parse(row.detail_json));
    expect(relabelled).toMatchObject({
      addedLinks: [{ kind: 'file', id: 'a', label: 'Approved final' }],
      removedLinkCount: 1,
    });
    expect(cleared).toMatchObject({ addedLinks: [], removedLinkCount: 2, textChanged: true });
    expect(sqlite.prepare('SELECT body_md, links_json FROM asks WHERE id = ?').get('q')).toEqual({
      body_md: null,
      links_json: null,
    });
  });

  it('an item whose stored links are unreadable can still be updated', async () => {
    file('fresh');
    ask('q', { links_json: '{not json' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    payload(await update({ links: [{ kind: 'file', id: 'fresh' }] }));
    expect(JSON.parse(entries()[0]!.detail_json)).toMatchObject({
      addedLinks: [{ kind: 'file', id: 'fresh', label: null }],
      removedLinkCount: 0,
    });
    expect(
      warn.mock.calls.some(([line]) => String(line).includes('inbox.item_links_unreadable'))
    ).toBe(true);
    warn.mockRestore();
  });

  it('the edit does not land when its note cannot be written', async () => {
    ask('q');
    sqlite.exec(
      `CREATE TRIGGER refuse_notes BEFORE INSERT ON inbox_conversation_entries
         WHEN NEW.kind = 'update' BEGIN SELECT RAISE(ABORT, 'no notes today'); END`
    );
    await expect(update({ why: 'Silent edit.' })).resolves.toHaveProperty('error');
    expect(sqlite.prepare('SELECT body_md FROM asks WHERE id = ?').get('q')).toEqual({
      body_md: 'First wording.',
    });
    expect(entries()).toEqual([]);
  });

  it('shows only the notes of this project and this item', async () => {
    ask('q');
    const note = (text: string) =>
      JSON.stringify({
        titleChanged: false,
        textChanged: true,
        addedLinks: [{ kind: 'file', id: text, label: text }],
        removedLinkCount: 0,
        note: text,
      });
    const row = (id: string, projectId: string, itemRef: string) =>
      insert('inbox_conversation_entries', {
        id,
        project_id: projectId,
        item_ref: itemRef,
        kind: 'update',
        session_id: 'chat',
        detail_json: note(id),
        created_at: 1,
      });
    row('foreign-project', 'p2', 'ask:q');
    row('other-item', 'p', 'ask:other');
    // Owner control: this item's own note is read.
    row('mine', 'p', 'ask:q');
    expect((await agentRead()).updates.map((update: Payload) => update.id)).toEqual(['mine']);
    const person = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(person.conversation?.updates.map((update) => update.id)).toEqual(['mine']);
  });

  it('says nothing was left out at exactly the cap, and says so one past it', async () => {
    ask('q');
    const add = (index: number) =>
      insert('inbox_conversation_entries', {
        id: `u${String(index).padStart(3, '0')}`,
        project_id: 'p',
        item_ref: 'ask:q',
        kind: 'update',
        session_id: 'chat',
        detail_json: JSON.stringify({
          titleChanged: true,
          textChanged: false,
          addedLinks: [],
          removedLinkCount: 0,
          note: null,
        }),
        created_at: index,
      });
    for (let index = 1; index <= 100; index += 1) add(index);
    const atCap = await agentRead();
    expect(atCap.updates).toHaveLength(100);
    expect(atCap.nextUpdateCursor).toBeNull();
    expect(atCap.hasMore).toBe(false);
    add(101);
    const pastCap = await agentRead();
    expect(pastCap.updates).toHaveLength(100);
    expect(pastCap.nextUpdateCursor).toBe('2:u002');
    expect(pastCap.hasMore).toBe(true);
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
    expect(conversation.nextUpdateCursor).toBe('4:u004');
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

  it('reads the item when every note is malformed', async () => {
    ask('q');
    for (const [id, detail] of [
      ['not-json', '{not json'],
      ['wrong-shape', JSON.stringify({ titleChanged: 'yes' })],
    ])
      insert('inbox_conversation_entries', {
        id,
        project_id: 'p',
        item_ref: 'ask:q',
        kind: 'update',
        session_id: 'chat',
        detail_json: detail,
        created_at: 1,
      });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const conversation = await agentRead();
    expect(conversation.updates).toEqual([]);
    expect(conversation.nextUpdateCursor).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('older update notes', () => {
  const noteRow = (
    id: string,
    createdAt: number,
    over: { projectId?: string; itemRef?: string; detail?: string } = {}
  ) =>
    insert('inbox_conversation_entries', {
      id,
      project_id: over.projectId ?? 'p',
      item_ref: over.itemRef ?? 'ask:q',
      kind: 'update',
      session_id: 'chat',
      detail_json:
        over.detail ??
        JSON.stringify({
          titleChanged: true,
          textChanged: false,
          addedLinks: [],
          removedLinkCount: 0,
          note: id,
        }),
      created_at: createdAt,
    });
  const id = (index: number) => `u${String(index).padStart(3, '0')}`;
  /**
   * 250 notes: three reads at the default cap of 100. Three share a time, and the first page
   * ends between them: the next page must take up after that exact note, not after its time
   * (which would skip one) and not at every other note of that time (which would repeat one).
   */
  function seed() {
    ask('q');
    for (let index = 1; index <= 250; index += 1)
      noteRow(id(index), index === 151 || index === 152 ? 150 : index);
    // Never this item's: another project and another item, at the times the pages end at and
    // with ids that sort before this item's, so a cursor that lost its scope would return them.
    for (const at of [40, 51, 150]) {
      noteRow(`a-foreign-project-${at}`, at, { projectId: 'p2' });
      noteRow(`a-other-item-${at}`, at, { itemRef: 'ask:other' });
    }
  }
  const expected = Array.from({ length: 250 }, (_, index) => id(250 - index));

  it.each([
    ['the person', getInboxItem],
    // The Connector's operation takes the cursor it hands out. Parsed as its route parses a
    // call (`routes/connector-mcp.ts`): a field the input does not declare is dropped there.
    [
      'a Connector app (sam_inbox_item_get)',
      (context: OperationContext, input: unknown) =>
        samInboxItemGet.run(context, v.parse(samInboxItemGet.input, input)),
    ],
  ])('%s reads every note, newest first, a page at a time', async (_who, readItem) => {
    seed();
    const seen: string[] = [];
    let cursor: string | undefined;
    let reads = 0;
    do {
      const page = await readItem(ctx(), {
        projectId: 'p',
        ref: 'ask:q',
        ...(cursor === undefined ? {} : { updateCursor: cursor }),
      });
      const conversation = page.conversation!;
      // Oldest first within a page; the pages themselves walk back in time.
      seen.push(...conversation.updates.map((update) => update.id).reverse());
      expect(conversation.hasMore).toBe(conversation.nextUpdateCursor !== null);
      cursor = conversation.nextUpdateCursor ?? undefined;
      reads += 1;
    } while (cursor !== undefined && reads < 10);
    expect(reads).toBe(3);
    expect(seen).toEqual(expected);
  });

  it('the agent reads every note through inbox_read get', async () => {
    seed();
    const seen: string[] = [];
    let cursor: string | undefined;
    let reads = 0;
    do {
      const conversation = payload(
        await handleInboxGetItem(
          'get',
          { ref: 'ask:q', ...(cursor === undefined ? {} : { updateCursor: cursor }) },
          token,
          env
        )
      ).item.conversation as Payload;
      seen.push(...conversation.updates.map((update: Payload) => update.id).reverse());
      cursor = conversation.nextUpdateCursor ?? undefined;
      reads += 1;
    } while (cursor !== undefined && reads < 10);
    expect(reads).toBe(3);
    expect(seen).toEqual(expected);
  });

  it('a malformed note on a later page is skipped and the paging goes on past it', async () => {
    seed();
    // The oldest row of the second page: the cursor must still be formed from it.
    sqlite
      .prepare('UPDATE inbox_conversation_entries SET detail_json = ? WHERE id = ?')
      .run('{not json', id(51));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const first = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    const second = await getInboxItem(ctx(), {
      projectId: 'p',
      ref: 'ask:q',
      updateCursor: first.conversation!.nextUpdateCursor!,
    });
    expect(second.conversation!.updates).toHaveLength(99);
    expect(second.conversation!.updates.map((update) => update.id)).not.toContain(id(51));
    expect(second.conversation!.nextUpdateCursor).toBe(`51:${id(51)}`);
    const third = await getInboxItem(ctx(), {
      projectId: 'p',
      ref: 'ask:q',
      updateCursor: second.conversation!.nextUpdateCursor!,
    });
    expect(third.conversation!.updates).toHaveLength(50);
    expect(third.conversation!.nextUpdateCursor).toBeNull();
    expect(warn.mock.calls.some(([line]) => String(line).includes(`"entryId":"${id(51)}"`))).toBe(
      true
    );
    warn.mockRestore();
  });

  it('a cursor for the notes restarts neither the replies nor the responses', async () => {
    seed();
    file('report');
    payload(await respond({ links: [{ kind: 'file', id: 'report' }] }));
    edge.comments.mockResolvedValue({ threads: [...stored.values()], hasMore: false });
    const first = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(first.conversation!.responses).toHaveLength(1);
    edge.messages.mockClear();
    edge.comments.mockClear();
    for (const read of [
      () =>
        getInboxItem(ctx(), {
          projectId: 'p',
          ref: 'ask:q',
          updateCursor: first.conversation!.nextUpdateCursor!,
        }),
      () =>
        getAgentItem(ctx(), source, {
          ref: 'ask:q',
          updateCursor: first.conversation!.nextUpdateCursor!,
        }),
    ]) {
      const next = await read();
      expect(next.conversation!.updates).toHaveLength(100);
      expect(next.conversation!.replies).toEqual([]);
      expect(next.conversation!.responses).toEqual([]);
    }
    expect(edge.messages).not.toHaveBeenCalled();
    expect(edge.comments).not.toHaveBeenCalled();
  });

  it('a cursor for the replies or the responses reads no notes', async () => {
    seed();
    for (const cursors of [{ replyCursor: '5000' }, { responseCursor: 3 }]) {
      const next = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q', ...cursors });
      expect(next.conversation!.updates).toEqual([]);
      expect(next.conversation!.nextUpdateCursor).toBeNull();
    }
  });

  it('refuses a cursor it did not issue', async () => {
    seed();
    for (const updateCursor of ['x', '12', ':u001', '1:u 1', "1:u001' OR 1=1"]) {
      await expect(
        getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q', updateCursor })
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
  });
});

describe('files of an item', () => {
  const linksRow = (
    threadId: string,
    createdAt: number,
    links: unknown,
    over: { projectId?: string; itemRef?: string } = {}
  ) =>
    insert('inbox_conversation_entries', {
      id: `links-${over.projectId ?? 'p'}-${over.itemRef ?? 'ask:q'}-${threadId}`,
      project_id: over.projectId ?? 'p',
      item_ref: over.itemRef ?? 'ask:q',
      kind: 'response_links',
      thread_id: `${over.projectId ?? 'p'}-${over.itemRef ?? 'ask:q'}-${threadId}`,
      session_id: 'chat',
      detail_json: typeof links === 'string' ? links : JSON.stringify({ links }),
      created_at: createdAt,
    });
  const fileLink = (id: string, label: string | null = null) => ({ kind: 'file', id, label });

  it('lists each file once, newest first, with where and when it was added', async () => {
    ask('q', {
      links_json: JSON.stringify([
        fileLink('brief', 'Brief'),
        { kind: 'pr', id: 'https://github.com/o/r/pull/2', label: 'PR' },
      ]),
    });
    for (const id of ['brief', 'draft', 'final']) file(id);
    // An edit adds a file to the ask; two responses carry files, one of them the brief again.
    payload(
      await update({
        links: [
          { kind: 'file', id: 'brief', label: 'Brief' },
          { kind: 'file', id: 'draft', label: 'Draft' },
        ],
      })
    );
    payload(await respond({ body: 'First.', links: [{ kind: 'file', id: 'final' }] }));
    payload(
      await respond({
        body: 'Second.',
        links: [{ kind: 'file', id: 'brief', label: 'Brief, again' }],
      })
    );
    const rows = sqlite
      .prepare(
        `SELECT id, kind, thread_id, created_at FROM inbox_conversation_entries ORDER BY created_at, id`
      )
      .all() as Array<{ id: string; kind: string; thread_id: string | null; created_at: number }>;
    const note = rows.find((row) => row.kind === 'update')!;
    const responses = rows.filter((row) => row.kind === 'response_links');
    // A response whose links are not files adds nothing to the list.
    linksRow('no-files', note.created_at + 30, [{ kind: 'idea', id: 'idea-1', label: 'Idea' }]);
    // Make the order certain: the two responses were stored in the same millisecond or not.
    sqlite
      .prepare('UPDATE inbox_conversation_entries SET created_at = ? WHERE id = ?')
      .run(note.created_at + 10, responses[0]!.id);
    sqlite
      .prepare('UPDATE inbox_conversation_entries SET created_at = ? WHERE id = ?')
      .run(note.created_at + 20, responses[1]!.id);

    const read = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(read.item.filesTruncated).toBeUndefined();
    expect(read.files).toEqual([
      {
        link: fileLink('brief', 'Brief, again'),
        addedAt: note.created_at + 20,
        source: { kind: 'response', threadId: responses[1]!.thread_id },
      },
      {
        link: fileLink('final'),
        addedAt: note.created_at + 10,
        source: { kind: 'response', threadId: responses[0]!.thread_id },
      },
      {
        link: fileLink('draft', 'Draft'),
        addedAt: note.created_at,
        source: { kind: 'update', noteId: note.id },
      },
    ]);
    expect(read.item.fileCount).toBe(3);
    expect(read.item.filesTruncated).toBeUndefined();
  });

  it('a file filed with the ask is dated by the item, and an item without files lists none', async () => {
    ask('q', { links_json: JSON.stringify([fileLink('brief')]) });
    ask('bare');
    const withFile = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(withFile.files).toEqual([
      { link: fileLink('brief'), addedAt: 1000, source: { kind: 'ask' } },
    ]);
    const bare = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:bare' });
    expect(bare.files).toEqual([]);
    expect(bare.item.fileCount).toBe(0);
  });

  it('says when a file on the ask was added is not known, once older notes exist than were read', async () => {
    ask('q', { links_json: JSON.stringify([fileLink('old'), fileLink('recent')]) });
    const detail = (links: unknown[]) =>
      JSON.stringify({
        titleChanged: false,
        textChanged: false,
        addedLinks: links,
        removedLinkCount: 0,
        note: null,
      });
    // `old` was added by the very first edit, 101 edits ago; `recent` by the newest.
    for (let index = 1; index <= 101; index += 1)
      insert('inbox_conversation_entries', {
        id: `u${String(index).padStart(3, '0')}`,
        project_id: 'p',
        item_ref: 'ask:q',
        kind: 'update',
        session_id: 'chat',
        detail_json: detail(
          index === 1 ? [fileLink('old')] : index === 101 ? [fileLink('recent')] : []
        ),
        created_at: 2000 + index,
      });
    const read = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(read.files).toEqual([
      { link: fileLink('recent'), addedAt: 2101, source: { kind: 'update', noteId: 'u101' } },
      { link: fileLink('old'), addedAt: null, source: { kind: 'ask' } },
    ]);
  });

  it("never lists another project's or another item's files, and lists this item's", async () => {
    ask('q');
    linksRow('t1', 10, [fileLink('foreign-project')], { projectId: 'p2' });
    linksRow('t1', 10, [fileLink('other-item')], { itemRef: 'ask:other' });
    // Owner control: this item's own response file is listed.
    linksRow('t1', 10, [fileLink('mine')]);
    const read = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(read.files?.map((entry) => entry.link.id)).toEqual(['mine']);
  });

  it('skips a response whose links cannot be read and keeps the others', async () => {
    ask('q');
    linksRow('good', 10, [fileLink('kept')]);
    linksRow('not-json', 20, '{not json');
    linksRow('wrong-shape', 30, { links: 'none' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const read = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(read.files?.map((entry) => entry.link.id)).toEqual(['kept']);
    expect(read.item.filesTruncated).toBeUndefined();
    warn.mockRestore();
  });

  it('reads the newest linked responses up to the cap and says when older ones were left out', async () => {
    ask('q');
    for (let index = 1; index <= 100; index += 1)
      linksRow(`t${index}`, index, [fileLink(`f${index}`)]);
    const atCap = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(atCap.files).toHaveLength(100);
    expect(atCap.item.filesTruncated).toBeUndefined();
    linksRow('t101', 101, [fileLink('f101')]);
    const pastCap = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(pastCap.files).toHaveLength(100);
    expect(pastCap.files?.[0]?.link.id).toBe('f101');
    // The oldest is the one left out.
    expect(pastCap.files?.map((entry) => entry.link.id)).not.toContain('f1');
    expect(pastCap.item.filesTruncated).toBe(true);
  });

  it('readers of an item whose chat is gone still get its files, and nothing of the conversation', async () => {
    insert('users', { id: 'mate', name: 'Mate', email: 'mate@x.test', status: 'active' });
    insert('project_members', {
      project_id: 'p',
      user_id: 'mate',
      role: 'viewer',
      status: 'active',
    });
    ask('q', {
      assignee_kind: 'team',
      assignee_user_id: null,
      links_json: JSON.stringify([fileLink('brief')]),
    });
    file('report');
    payload(await update({ why: 'Changed.', note: 'For the chat readers.' }));
    payload(await respond({ links: [{ kind: 'file', id: 'report' }] }));
    edge.comments.mockResolvedValue({ threads: [...stored.values()], hasMore: false });
    // Control: with the chat there, both readers get the files and the conversation.
    for (const reader of ['owner', 'mate']) {
      const read = await getInboxItem(ctx(reader), { projectId: 'p', ref: 'ask:q' });
      expect(read.files?.map((entry) => entry.link.id).sort()).toEqual(['brief', 'report']);
      expect(read.conversation?.responses).toHaveLength(1);
      expect(read.conversation?.updates).toHaveLength(1);
    }
    // The chat is gone (`loadSessionReadAccess` finds no session): nobody reads a conversation.
    edge.access.mockResolvedValue({ session: null, access: { found: false } });
    for (const reader of ['owner', 'mate']) {
      const read = await getInboxItem(ctx(reader), { projectId: 'p', ref: 'ask:q' });
      expect(read.conversation).toBeNull();
      expect(read.context).toBeNull();
      expect(read.files?.map((entry) => entry.link.id).sort()).toEqual(['brief', 'report']);
      expect(read.item.fileCount).toBe(2);
    }
  });

  it('a continuation read lists no files, whichever stream it continues', async () => {
    ask('q');
    linksRow('t1', 10, [fileLink('mine')]);
    const prepare = vi.spyOn(env.DATABASE, 'prepare');
    for (const cursor of [
      { replyCursor: '5000' },
      { responseCursor: 1 },
      { updateCursor: '5:u1' },
    ]) {
      prepare.mockClear();
      const next = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q', ...cursor });
      expect(next.files).toBeUndefined();
      expect(next.item.fileCount).toBeUndefined();
      // The statement that lists files orders the item's linked responses; no continuation runs it.
      expect(
        prepare.mock.calls.filter(
          ([sql]) =>
            String(sql).includes("kind = 'response_links'") && String(sql).includes('ORDER BY')
        )
      ).toEqual([]);
    }
    // A reply continuation reads nothing from the table at all.
    prepare.mockClear();
    await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q', replyCursor: '5000' });
    expect(
      prepare.mock.calls.filter(([sql]) => String(sql).includes('inbox_conversation_entries'))
    ).toEqual([]);
    prepare.mockRestore();
  });

  it('the agent read carries no files list', async () => {
    ask('q', { links_json: JSON.stringify([fileLink('brief')]) });
    const item = payload(await handleInboxGetItem('get', { ref: 'ask:q' }, token, env)).item;
    expect(item.files).toBeUndefined();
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

  it('a response without links stores no entry; repeating one keeps one response and its links', async () => {
    ask('q');
    file('first');
    payload(await respond({}));
    expect(entries()).toEqual([]);
    const once = payload(await respond({ links: [{ kind: 'file', id: 'first' }] }));
    const again = payload(await respond({ links: [{ kind: 'file', id: 'first' }] }));
    expect(again.thread.id).toBe(once.thread.id);
    const rows = entries();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'response_links', thread_id: once.thread.id });
    expect(JSON.parse(rows[0]!.detail_json)).toEqual({
      links: [{ kind: 'file', id: 'first', label: null }],
    });
  });

  it('the same words with another file is a new response, and the first keeps its file', async () => {
    ask('q');
    file('first');
    file('second');
    const one = payload(await respond({ links: [{ kind: 'file', id: 'first' }] }));
    const two = payload(await respond({ links: [{ kind: 'file', id: 'second' }] }));
    expect(two.thread.id).not.toBe(one.thread.id);
    expect(
      entries().map((row) => [row.thread_id, JSON.parse(row.detail_json).links[0].id])
    ).toEqual([
      [one.thread.id, 'first'],
      [two.thread.id, 'second'],
    ]);
  });

  it('repeating a response whose links failed to store repairs it on the same response', async () => {
    ask('q');
    file('report');
    sqlite.exec(
      `CREATE TRIGGER refuse_links BEFORE INSERT ON inbox_conversation_entries
         WHEN NEW.kind = 'response_links' BEGIN SELECT RAISE(ABORT, 'not now'); END`
    );
    await expect(respond({ links: [{ kind: 'file', id: 'report' }] })).resolves.toHaveProperty(
      'error'
    );
    expect(stored.size).toBe(1);
    expect(entries()).toEqual([]);
    sqlite.exec('DROP TRIGGER refuse_links');
    const repaired = payload(await respond({ links: [{ kind: 'file', id: 'report' }] }));
    expect(stored.size).toBe(1);
    expect(entries()).toHaveLength(1);
    expect(entries()[0]).toMatchObject({ thread_id: repaired.thread.id, item_ref: 'ask:q' });
  });

  it('a response whose links are not stored yet is withheld from every reader, then shown with them', async () => {
    ask('q');
    file('report');
    payload(await respond({ body: 'Plain words.' }));
    sqlite.exec(
      `CREATE TRIGGER refuse_links BEFORE INSERT ON inbox_conversation_entries
         WHEN NEW.kind = 'response_links' BEGIN SELECT RAISE(ABORT, 'not now'); END`
    );
    const links = [{ kind: 'file', id: 'report' }];
    failure(await respond({ body: 'Here is the report.', links }));
    // The comment core holds both threads; only the links row of the second is missing.
    expect(stored.size).toBe(2);
    edge.comments.mockResolvedValue({ threads: [...stored.values()], hasMore: false });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bodies = (conversation: Payload) =>
      conversation.responses.map((response: Payload) => response.body);
    // The response without links is the control: it stays readable throughout.
    expect(bodies(await agentRead())).toEqual(['Plain words.']);
    const person = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(person.conversation?.responses.map((response) => response.body)).toEqual([
      'Plain words.',
    ]);
    expect(
      warn.mock.calls.some(([line]) =>
        String(line).includes('inbox.response_withheld_until_links_stored')
      )
    ).toBe(true);
    warn.mockRestore();

    sqlite.exec('DROP TRIGGER refuse_links');
    payload(await respond({ body: 'Here is the report.', links }));
    const repaired = await agentRead();
    expect(bodies(repaired)).toEqual(['Plain words.', 'Here is the report.']);
    expect(repaired.responses[1].links).toEqual([{ kind: 'file', id: 'report', label: null }]);
    // The mutation id is how the read tells the two apart; it is not part of what is returned.
    expect(repaired.responses[1]).not.toHaveProperty('clientMutationId');
  });

  it('a response sent with links whose row cannot be read keeps its words', async () => {
    ask('q');
    file('report');
    const sent = payload(await respond({ links: [{ kind: 'file', id: 'report' }] }));
    sqlite
      .prepare(`UPDATE inbox_conversation_entries SET detail_json = '{bad' WHERE thread_id = ?`)
      .run(sent.thread.id);
    edge.comments.mockResolvedValue({ threads: [...stored.values()], hasMore: false });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const conversation = await agentRead();
    expect(conversation.responses).toHaveLength(1);
    expect(conversation.responses[0]).toMatchObject({ body: 'Here it is.', links: [] });
    warn.mockRestore();
  });

  it('reads responses when every links row is malformed', async () => {
    ask('q');
    for (const [id, threadId, detail] of [
      ['not-json', 'response-1', '{bad'],
      ['wrong-shape', 'response-2', JSON.stringify({ links: 'report' })],
    ])
      insert('inbox_conversation_entries', {
        id,
        project_id: 'p',
        item_ref: 'ask:q',
        kind: 'response_links',
        thread_id: threadId,
        session_id: 'chat',
        detail_json: detail,
        created_at: 1,
      });
    edge.comments.mockResolvedValue({
      threads: [thread('response-1'), thread('response-2')],
      hasMore: false,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const conversation = await agentRead();
    expect(conversation.responses.map((response: Payload) => response.links)).toEqual([[], []]);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('another chat cannot respond with links on the item, and the filing chat can', async () => {
    ask('q');
    file('report');
    const links = [{ kind: 'file', id: 'report' }];
    expect(failure(await respond({ links }, { ...token, chatSessionId: 'other' }))).toMatch(
      /not found/i
    );
    expect(edge.createComment).not.toHaveBeenCalled();
    expect(entries()).toEqual([]);
    payload(await respond({ links }));
    expect(entries()).toHaveLength(1);
  });

  it('skips a malformed links row and keeps the readable ones', async () => {
    ask('q');
    const row = (id: string, threadId: string, detail: string) =>
      insert('inbox_conversation_entries', {
        id,
        project_id: 'p',
        item_ref: 'ask:q',
        kind: 'response_links',
        thread_id: threadId,
        session_id: 'chat',
        detail_json: detail,
        created_at: 1,
      });
    row('not-json', 'response-1', '{bad');
    row('wrong-shape', 'response-2', JSON.stringify({ links: 'report' }));
    row('good', 'response-3', JSON.stringify({ links: [{ kind: 'file', id: 'ok', label: null }] }));
    edge.comments.mockResolvedValue({
      threads: [thread('response-1'), thread('response-2'), thread('response-3')],
      hasMore: false,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const conversation = await agentRead();
    expect(conversation.responses.map((response: Payload) => response.links)).toEqual([
      [],
      [],
      [{ kind: 'file', id: 'ok', label: null }],
    ]);
    const logged = warn.mock.calls.map(([line]) => String(line)).join('\n');
    expect(logged).toContain('"entryId":"not-json"');
    expect(logged).toContain('"entryId":"wrong-shape"');
    warn.mockRestore();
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

  it('a later page of responses carries its links; update notes come with the first read only', async () => {
    ask('q');
    file('late');
    payload(await update({ why: 'Changed.' }));
    payload(await respond({ body: 'On page two.', links: [{ kind: 'file', id: 'late' }] }));
    const late = [...stored.values()][0]!;
    edge.comments.mockResolvedValue({ threads: [late], hasMore: false });
    const links = [{ kind: 'file', id: 'late', label: null }];
    for (const cursors of [{ responseCursor: 7 }, { responseCursor: 7, replyCursor: '5000' }]) {
      const person = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q', ...cursors });
      expect(person.conversation?.responses).toEqual([expect.objectContaining({ links })]);
      expect(person.conversation?.updates).toEqual([]);
      const agent = await getAgentItem(ctx(), source, { ref: 'ask:q', ...cursors });
      expect(agent.conversation?.responses).toEqual([expect.objectContaining({ links })]);
      expect(agent.conversation?.updates).toEqual([]);
    }
    // The first read has both.
    const first = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(first.conversation?.responses[0]?.links).toEqual(links);
    expect(first.conversation?.updates).toHaveLength(1);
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
    const prepare = vi.spyOn(env.DATABASE, 'prepare');
    const next = await getAgentItem(ctx(), source, {
      ref: 'ask:q',
      replyCursor: first.conversation!.nextReplyCursor!,
    });
    expect(next.conversation?.replies.map((reply) => reply.id)).toEqual(['older']);
    expect(next.conversation?.updates).toEqual([]);
    expect(
      prepare.mock.calls.filter(([sql]) => String(sql).includes('inbox_conversation_entries'))
    ).toEqual([]);
    prepare.mockRestore();
  });
});
