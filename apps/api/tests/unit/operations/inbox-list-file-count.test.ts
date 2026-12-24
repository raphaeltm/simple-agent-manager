/**
 * The file count on inbox list rows (`listInbox`, `listRowFileCount`), on a real SQLite engine:
 * the count is a subquery correlated on the page row's project and item ref, so the binding
 * order, the correlation and the cap are evaluated rather than assumed (rule 28). The same
 * fixture is read through the item read to prove the row and the item agree.
 */
import {
  getInboxItem,
  listInbox,
  type OperationContext,
  responseBytes,
  resultByteBudget,
  samInboxItemGet,
} from '@simple-agent-manager/operations';
import { listRowResponseLinks } from '@simple-agent-manager/operations/internal/inbox-item-files';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { createOperationPorts } from '../../../src/operation-ports';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

let sqlite: Database.Database;
let env: Env;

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
    actor: { userId, via: 'web', scopes: new Set(['sam.read', 'sam.write']) },
    requestId: 'test',
  };
}
let clock = 1_000;
function ask(id: string, over: Record<string, unknown> = {}) {
  clock += 1;
  insert('asks', {
    id,
    project_id: 'p',
    assignee_kind: 'user',
    assignee_user_id: 'owner',
    kind: 'review',
    blocking: 0,
    status: 'open',
    title: `Title ${id}`,
    created_at: clock,
    updated_at: clock,
    ...over,
  });
}
const fileLink = (id: string, label: string | null = null) => ({ kind: 'file', id, label });
let entry = 0;
function linksRow(
  itemRef: string,
  links: unknown,
  over: { projectId?: string; createdAt?: number } = {}
) {
  entry += 1;
  insert('inbox_conversation_entries', {
    id: `e${String(entry).padStart(4, '0')}`,
    project_id: over.projectId ?? 'p',
    item_ref: itemRef,
    kind: 'response_links',
    thread_id: `t${entry}`,
    session_id: 'chat',
    detail_json: typeof links === 'string' ? links : JSON.stringify({ links }),
    created_at: over.createdAt ?? entry,
  });
}
const counts = (result: { items: { ref: string; fileCount?: number }[] }) =>
  Object.fromEntries(result.items.map((item) => [item.ref, item.fileCount]));

beforeEach(() => {
  clock = 1_000;
  entry = 0;
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  for (const id of ['owner', 'outsider'])
    insert('users', { id, name: id, email: `${id}@x.test`, status: 'active' });
  insert('projects', { id: 'p', user_id: 'owner', name: 'Project' });
  insert('projects', { id: 'p2', user_id: 'owner', name: 'Other project' });
  for (const project of ['p', 'p2'])
    insert('project_members', {
      project_id: project,
      user_id: 'owner',
      role: 'owner',
      status: 'active',
    });
  env = { DATABASE: createSqliteD1(sqlite) } as unknown as Env;
});
afterEach(() => {
  vi.restoreAllMocks();
  sqlite.close();
});

describe('file count on list rows', () => {
  it('counts each file of the ask and its responses once, and zero for an item without files', async () => {
    ask('with-files', {
      links_json: JSON.stringify([
        fileLink('brief'),
        { kind: 'idea', id: 'idea-1', label: 'Idea' },
        fileLink('draft'),
      ]),
    });
    ask('bare');
    // One new file, one the ask already has, and a link that is not a file.
    linksRow('ask:with-files', [
      fileLink('final'),
      fileLink('brief', 'Brief again'),
      { kind: 'pr', id: 'https://github.com/o/r/pull/1', label: null },
    ]);
    linksRow('ask:with-files', [fileLink('final', 'Final, resent')]);
    const result = await listInbox(ctx(), {});
    expect(counts(result)).toEqual({ 'ask:with-files': 3, 'ask:bare': 0 });
    expect(result.items.every((item) => item.filesTruncated === undefined)).toBe(true);
  });

  it('the row and the item read give the same number', async () => {
    ask('q', { links_json: JSON.stringify([fileLink('brief'), fileLink('draft')]) });
    linksRow('ask:q', [fileLink('final'), fileLink('draft')]);
    const row = (await listInbox(ctx(), {})).items.find((item) => item.ref === 'ask:q');
    const read = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(row?.fileCount).toBe(3);
    expect(read.item.fileCount).toBe(3);
    expect(read.files).toHaveLength(3);
  });

  it("counts a row's own responses only: not another item's, not another project's", async () => {
    ask('a');
    ask('b');
    ask('same-id-elsewhere', { id: 'a2', project_id: 'p2' });
    linksRow('ask:a', [fileLink('a-file')]);
    linksRow('ask:b', [fileLink('b-one'), fileLink('b-two')]);
    // The same item ref in another project: never this row's.
    linksRow('ask:a', [fileLink('x'), fileLink('y'), fileLink('z')], { projectId: 'p2' });
    linksRow('ask:a2', [fileLink('p2-file')], { projectId: 'p2' });
    expect(counts(await listInbox(ctx(), {}))).toEqual({
      'ask:a': 1,
      'ask:b': 2,
      'ask:a2': 1,
    });
    // One project's list reads only that project's rows.
    expect(counts(await listInbox(ctx(), { projectId: 'p2' }))).toEqual({ 'ask:a2': 1 });
  });

  it('counts response files on items of other stores, keyed by their own ref', async () => {
    insert('tasks', {
      id: 'task-1',
      project_id: 'p',
      user_id: 'owner',
      title: 'Task',
      status: 'in_progress',
      chat_session_id: 'chat-1',
    });
    insert('runtime_secret_requests', {
      id: 'sec',
      project_id: 'p',
      env_key: 'KEY',
      reason: 'Need it',
      status: 'pending',
      requester_user_id: 'owner',
      requesting_task_id: 'task-1',
      requesting_authority_task_id: 'task-1',
      requesting_chat_session_id: 'chat-1',
      expires_at: Date.now() + 3_600_000,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    insert('session_summaries', {
      id: 'chat-2',
      project_id: 'p',
      user_id: 'owner',
      created_by_user_id: 'owner',
      status: 'active',
      started_at: 1,
      updated_at: 1,
      attention_json: JSON.stringify({
        markerId: 'm1',
        kind: 'needs_input',
        createdAt: 1,
        expiresAt: null,
        reason: 'A question?',
        options: [],
      }),
    });
    linksRow('secret:sec', [fileLink('how-to')]);
    linksRow('attention:chat-2:m1', [fileLink('one'), fileLink('two')]);
    // A ref that only starts like the attention item's is another item.
    linksRow('attention:chat-2:m10', [fileLink('other-marker')]);
    expect(counts(await listInbox(ctx(), {}))).toEqual({
      'secret:sec': 1,
      'attention:chat-2:m1': 2,
    });
  });

  it('a response whose links cannot be read costs the row only those files', async () => {
    ask('q', { links_json: JSON.stringify([fileLink('brief')]) });
    ask('other');
    linksRow('ask:q', [fileLink('kept')]);
    linksRow('ask:q', '{not json');
    // Readable JSON that is not a list of links: nothing in it counts, nothing fails.
    linksRow('ask:q', { links: 'none' });
    linksRow('ask:q', JSON.stringify({ links: ['text', 7, null, { kind: 'file', id: 9 }] }));
    linksRow('ask:q', '"just text"');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await listInbox(ctx(), {});
    expect(counts(result)).toEqual({ 'ask:q': 2, 'ask:other': 0 });
    expect(result.skipped).toBe(0);
    const logged = warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('inbox.list_response_links_unreadable'));
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0]!)).toMatchObject({
      projectId: 'p',
      itemRef: 'ask:q',
      responses: 1,
    });
  });

  it('counts a library link as a file, and never an id that is a path segment', async () => {
    ask('q', {
      links_json: JSON.stringify([
        fileLink('brief'),
        { kind: 'library', id: 'lib-ask', label: null },
        fileLink('.'),
        fileLink('..'),
      ]),
    });
    linksRow('ask:q', [{ kind: 'library', id: 'lib-response', label: null }, fileLink('..')]);
    const row = (await listInbox(ctx(), {})).items[0];
    const read = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    expect(row?.fileCount).toBe(3);
    expect(read.files?.map((entry) => entry.link.id).sort()).toEqual([
      'brief',
      'lib-ask',
      'lib-response',
    ]);
  });

  it('counts only an id that is text: never an object, a list or a number stored as one', async () => {
    ask('q');
    // A link's id is a string. These rows have one writer, which checks that; a row that says
    // otherwise must not turn a stored object into a file.
    linksRow('ask:q', [
      { kind: 'file', id: { nested: 'object' }, label: null },
      { kind: 'file', id: ['a', 'list'], label: null },
      { kind: 'file', id: 5, label: null },
      fileLink('real'),
    ]);
    const row = (await listInbox(ctx(), {})).items[0];
    expect(row?.fileCount).toBe(1);
  });

  it('reads the newest linked responses up to the cap and marks the count as a minimum past it', async () => {
    ask('q');
    for (let index = 1; index <= 100; index += 1) linksRow('ask:q', [fileLink(`f${index}`)]);
    const atCap = (await listInbox(ctx(), {})).items[0];
    expect(atCap).toMatchObject({ fileCount: 100 });
    expect(atCap?.filesTruncated).toBeUndefined();
    linksRow('ask:q', [fileLink('f101')]);
    const pastCap = (await listInbox(ctx(), {})).items[0];
    expect(pastCap).toMatchObject({ fileCount: 100, filesTruncated: true });
  });

  describe('with inbox.itemFilesMax set to 10', () => {
    beforeEach(() =>
      insert('platform_settings', {
        key: 'inbox.itemFilesMax',
        value: '10',
        updated_at: '2026-12-24T00:00:00Z',
      })
    );
    const both = async () => ({
      row: (await listInbox(ctx(), {})).items[0],
      read: await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' }),
    });

    it('a response older than the newest ten is not read, and the row and the item say so', async () => {
      ask('q');
      linksRow('ask:q', [fileLink('too-old')]);
      for (let index = 0; index < 10; index += 1) linksRow('ask:q', [fileLink('current')]);
      const { row, read } = await both();
      expect(row).toMatchObject({ fileCount: 1, filesTruncated: true });
      expect(read.files?.map((entry) => entry.link.id)).toEqual(['current']);
      expect(read.item).toMatchObject({ fileCount: 1, filesTruncated: true });
    });

    it('exactly ten linked responses are all read, with nothing left out', async () => {
      ask('q');
      for (let index = 0; index < 10; index += 1) linksRow('ask:q', [fileLink(`f${index}`)]);
      const { row, read } = await both();
      expect(row?.fileCount).toBe(10);
      expect(row?.filesTruncated).toBeUndefined();
      expect(read.files).toHaveLength(10);
      expect(read.item.filesTruncated).toBeUndefined();
    });

    it('lists and counts at most ten files, newest kept, however many a few responses carry', async () => {
      ask('q', { links_json: JSON.stringify([fileLink('on-the-ask')]) });
      const six = (prefix: string) =>
        ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => fileLink(`${prefix}-${id}`));
      // Both after the item was filed.
      linksRow('ask:q', six('old'), { createdAt: 2_000 });
      linksRow('ask:q', six('new'), { createdAt: 3_000 });
      const { row, read } = await both();
      expect(row).toMatchObject({ fileCount: 10, filesTruncated: true });
      expect(read.item).toMatchObject({ fileCount: 10, filesTruncated: true });
      expect(read.files).toHaveLength(10);
      // Newest first: the newer response's six, then four of the older one's.
      expect(read.files?.slice(0, 6).every((entry) => entry.link.id.startsWith('new-'))).toBe(true);
      expect(read.files?.map((entry) => entry.link.id)).not.toContain('on-the-ask');
    });

    it('a file linked many times does not crowd another file out of the count', async () => {
      ask('q');
      // The oldest of the ten rows read carries the second file; the nine newer ones repeat the
      // first, eighteen times in all: more than the ids one row of the list may select.
      linksRow('ask:q', [fileLink('other')], { createdAt: 2_000 });
      for (let index = 1; index <= 9; index += 1)
        linksRow('ask:q', [fileLink('same'), fileLink('same')], { createdAt: 2_000 + index });
      const { row, read } = await both();
      expect(row?.fileCount).toBe(2);
      expect(row?.filesTruncated).toBeUndefined();
      expect(read.files?.map((entry) => entry.link.id)).toEqual(['same', 'other']);
    });

    it('an item whose newest responses carry no file still says older files were left out', async () => {
      ask('q');
      linksRow('ask:q', [fileLink('early')]);
      for (let index = 0; index < 10; index += 1)
        linksRow('ask:q', [
          { kind: 'pr', id: `https://github.com/o/r/pull/${index}`, label: null },
        ]);
      const { row, read } = await both();
      expect(row).toMatchObject({ fileCount: 0, filesTruncated: true });
      expect(read.files).toEqual([]);
      expect(read.item).toMatchObject({ fileCount: 0, filesTruncated: true });
    });
  });

  it('selects a small value for a row however large the links of its responses are', async () => {
    // D1 fails a statement whose string passes 2,000,000 bytes, and local SQLite does not: so
    // the size of what the subquery returns is measured here, at the limits of what a response
    // can hold (`inbox.linksMax` at its ceiling of 100, a 500-character id, a 200-character
    // label, text that takes three bytes a character).
    ask('q');
    const wide = (length: number) => '\u6f22'.repeat(length);
    for (let response = 0; response < 101; response += 1)
      linksRow('ask:q', [
        fileLink(`file-${response}`, wide(200)),
        ...Array.from({ length: 99 }, (_, index) => ({
          kind: 'pr',
          id: `https://github.com/o/r/pull/${index}?q=${wide(460)}`,
          label: wide(200),
        })),
      ]);
    const stored = sqlite
      .prepare(
        'SELECT SUM(LENGTH(CAST(detail_json AS BLOB))) AS bytes FROM inbox_conversation_entries'
      )
      .get() as { bytes: number };
    expect(stored.bytes).toBeGreaterThan(2_000_000);
    const selected = sqlite
      .prepare(`SELECT ${listRowResponseLinks.sql("'p'", "'ask:q'")} AS value`)
      .get(...listRowResponseLinks.params(100)) as { value: string };
    expect(Buffer.byteLength(selected.value)).toBeLessThan(10_000);
    expect(JSON.parse(selected.value)).toMatchObject({ rows: 101, bad: 0 });
    expect((await listInbox(ctx(), {})).items[0]).toMatchObject({
      fileCount: 100,
      filesTruncated: true,
    });
  });

  it('keeps the order and the paging of the list, with counts on every page', async () => {
    for (let index = 0; index < 5; index += 1) {
      ask(`a${index}`, { source_session_id: `chat-${index}` });
      for (let file = 0; file < index; file += 1)
        linksRow(`ask:a${index}`, [fileLink(`a${index}-f${file}`)]);
    }
    const seen: Array<[string, number | undefined]> = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listInbox(ctx(), { limit: 2, cursor });
      seen.push(
        ...page.items.map((item): [string, number | undefined] => [item.ref, item.fileCount])
      );
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual([
      ['ask:a0', 0],
      ['ask:a1', 1],
      ['ask:a2', 2],
      ['ask:a3', 3],
      ['ask:a4', 4],
    ]);
  });
});

describe('the item read through the Connector (sam_inbox_item_get)', () => {
  // The Connector rejects a whole response over its byte cap. Sixty files with long labels,
  // three bytes a character: about 80 kB as the cap counts them.
  function seed() {
    ask('q');
    for (let row = 0; row < 3; row += 1)
      linksRow(
        'ask:q',
        Array.from({ length: 20 }, (_, index) =>
          fileLink(`file-${row}-${String(index).padStart(2, '0')}`, '文'.repeat(200))
        ),
        { createdAt: 2_000 + row }
      );
  }
  const read = () => samInboxItemGet.run(ctx(), { projectId: 'p', ref: 'ask:q' });

  it('lists every file when the response fits the cap', async () => {
    seed();
    const result = await read();
    expect(result.files).toHaveLength(60);
    expect(result.item).toMatchObject({ fileCount: 60 });
    expect(result.item.filesTruncated).toBeUndefined();
    expect(responseBytes(result)).toBeLessThanOrEqual(resultByteBudget(env));
  });

  it('keeps the newest files that fit a smaller cap, and says the rest are not listed', async () => {
    seed();
    const whole = await getInboxItem(ctx(), { projectId: 'p', ref: 'ask:q' });
    env = { ...env, CONNECTOR_RESPONSE_MAX_BYTES: '30000' } as Env;
    // The whole read is over the cap: without the trim the Connector would reject it.
    expect(responseBytes(whole)).toBeGreaterThan(resultByteBudget(env));
    const result = await read();
    expect(responseBytes(result)).toBeLessThanOrEqual(resultByteBudget(env));
    const kept = result.files?.length ?? 0;
    expect(kept).toBeGreaterThan(5);
    expect(kept).toBeLessThan(60);
    // Newest first, so the ones left out are the oldest; one more would not have fitted.
    expect(result.files).toEqual(whole.files?.slice(0, kept));
    expect(responseBytes({ ...result, files: whole.files?.slice(0, kept + 1) })).toBeGreaterThan(
      resultByteBudget(env)
    );
    // Still the number known to exist, now marked as a minimum.
    expect(result.item).toMatchObject({ fileCount: 60, filesTruncated: true });
  });

  it('returns the item without files when not one fits', async () => {
    seed();
    env = { ...env, CONNECTOR_RESPONSE_MAX_BYTES: '2000' } as Env;
    const result = await read();
    expect(result.files).toEqual([]);
    expect(result.item).toMatchObject({ ref: 'ask:q', fileCount: 60, filesTruncated: true });
  });
});
