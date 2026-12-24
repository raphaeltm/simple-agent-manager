/** Real mailbox parsing and projection SQL; SQLite does not enforce Cloudflare runtime limits. */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { syncInboxReplyDeliveryVisibility } from '../../src/do/inbox-reply-delivery-visibility';
import { enqueueMessage } from '../../src/do/mailbox';
import { runMigrations } from '../../src/do/migrations';
import { createSessionAccessGrant } from '../../src/do/session-access';
import type { Env } from '../../src/do/types';
import { createSqlStorage } from '../fixtures/sql-storage';

describe('inbox reply projection row isolation', () => {
  let db: Database.Database;
  let ledger: Database.Database;
  let sql: SqlStorage;
  let env: Env;
  let signalled: [string, string | null][];

  beforeEach(() => {
    db = new Database(':memory:');
    ledger = new Database(':memory:');
    sql = createSqlStorage(db);
    runMigrations(sql);
    sql.exec(
      `INSERT INTO chat_sessions (id, workspace_id, topic, started_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      'chat',
      'workspace',
      'Inbox chat',
      1,
      1,
      1
    );
    ledger.exec(`CREATE TABLE inbox_replies (
      project_id TEXT NOT NULL, item_ref TEXT NOT NULL, message_id TEXT NOT NULL,
      delivery_state TEXT NOT NULL DEFAULT 'pending', user_id TEXT NOT NULL DEFAULT 'person',
      PRIMARY KEY (project_id, item_ref, message_id))`);
    // Execute the helper's actual D1 statements against SQLite rather than recreating its
    // WHERE predicate in a fake. The boundary adapter only binds and batches statements.
    const database = {
      prepare: (query: string) => ({
        bind: (...values: unknown[]) => ({
          execute: () => {
            const statement = ledger.prepare(query);
            return statement.reader
              ? { results: statement.all(...values) }
              : statement.run(...values);
          },
        }),
      }),
      batch: vi.fn(async (statements: { execute: () => unknown }[]) =>
        statements.map((statement) => statement.execute())
      ),
    };
    signalled = [];
    const notification = {
      idFromName: (name: string) => name,
      get: (userId: string) => ({
        signalInboxChanged: async (projectId: string | null) => {
          signalled.push([userId, projectId]);
        },
      }),
    };
    env = { DATABASE: database, NOTIFICATION: notification } as unknown as Env;
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    db.close();
    ledger.close();
    vi.restoreAllMocks();
  });

  function reply(id: string, malformed = false) {
    enqueueMessage(sql, {
      id,
      targetSessionId: 'chat',
      sourceTaskId: null,
      senderType: 'human',
      senderId: 'person',
      messageClass: 'deliver',
      content: 'Reply body',
      sourceKind: 'inbox_reply',
      metadata: { inboxRef: 'ask:item' },
    });
    sql.exec("UPDATE session_inbox SET delivery_state = 'acked' WHERE id = ?", id);
    if (malformed) sql.exec("UPDATE session_inbox SET metadata = '[]' WHERE id = ?", id);
    ledger
      .prepare('INSERT INTO inbox_replies (project_id, item_ref, message_id) VALUES (?, ?, ?)')
      .run('project', 'ask:item', id);
  }

  function states() {
    return ledger
      .prepare('SELECT message_id, delivery_state FROM inbox_replies ORDER BY message_id')
      .all();
  }

  it('projects good/bad/good rows and diagnoses the malformed mailbox row', async () => {
    reply('a');
    reply('b', true);
    reply('c');
    await expect(
      syncInboxReplyDeliveryVisibility(sql, env, 'project', ['a', 'b', 'c'])
    ).resolves.toBeUndefined();
    expect(states()).toEqual([
      { message_id: 'a', delivery_state: 'delivered' },
      { message_id: 'b', delivery_state: 'pending' },
      { message_id: 'c', delivery_state: 'delivered' },
    ]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('mailbox.row_skipped'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('"messageId":"b"'));
  });

  it('leaves all malformed rows pending without throwing or sending an empty batch', async () => {
    reply('a', true);
    reply('b', true);
    await expect(
      syncInboxReplyDeliveryVisibility(sql, env, 'project', ['a', 'b'])
    ).resolves.toBeUndefined();
    expect(states()).toEqual([
      { message_id: 'a', delivery_state: 'pending' },
      { message_id: 'b', delivery_state: 'pending' },
    ]);
    expect(env.DATABASE.batch).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledTimes(2);
  });

  it('preserves both neighboring projections when reading one row throws', async () => {
    reply('a');
    reply('b');
    reply('c');
    const exec = sql.exec.bind(sql);
    vi.spyOn(sql, 'exec').mockImplementation((query, ...values) => {
      if (query.startsWith('SELECT * FROM session_inbox') && values[0] === 'b')
        throw new Error('row read unavailable');
      return exec(query, ...values);
    });
    await syncInboxReplyDeliveryVisibility(sql, env, 'project', ['a', 'b', 'c']);
    expect(states()).toEqual([
      { message_id: 'a', delivery_state: 'delivered' },
      { message_id: 'b', delivery_state: 'pending' },
      { message_id: 'c', delivery_state: 'delivered' },
    ]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('"deliveryId":"b"'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('row read unavailable'));
  });

  it('projects old prompts retired when an expired grant is replaced and keeps the new grant live', async () => {
    sql.exec("UPDATE chat_sessions SET created_by_user_id = 'owner' WHERE id = 'chat'");
    const input = {
      sessionId: 'chat',
      granteeUserId: 'person',
      grantedByUserId: 'owner',
      durationMinutes: 5,
      maxActiveGrants: 5,
    };
    expect(createSessionAccessGrant(sql, { ...input, now: 1_000 }).status).toBe('created');
    reply('old-reply');
    // Queued under the old grant: positive delivery has not occurred.
    sql.exec("UPDATE session_inbox SET delivery_state = 'queued' WHERE id = 'old-reply'");
    const retiredIds: string[] = [];
    const renewed = createSessionAccessGrant(sql, { ...input, now: 301_001 }, (id) =>
      retiredIds.push(id)
    );
    expect(renewed.status).toBe('created');
    if ('grant' in renewed) expect(renewed.grant.expiresAt).toBe(601_001);
    expect(retiredIds).toEqual(['old-reply']);
    expect(
      sql.exec("SELECT delivery_state FROM session_inbox WHERE id = 'old-reply'").toArray()
    ).toEqual([{ delivery_state: 'failed' }]);
    await syncInboxReplyDeliveryVisibility(sql, env, 'project', retiredIds);
    expect(states()).toEqual([{ message_id: 'old-reply', delivery_state: 'failed' }]);
  });

  it('tells the person whose reply failed, since the item is back in their Needs you', async () => {
    reply('a');
    reply('b');
    sql.exec("UPDATE session_inbox SET delivery_state = 'failed' WHERE id = 'b'");
    await syncInboxReplyDeliveryVisibility(sql, env, 'project', ['a', 'b']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(states()).toEqual([
      { message_id: 'a', delivery_state: 'delivered' },
      { message_id: 'b', delivery_state: 'failed' },
    ]);
    expect(signalled).toEqual([['person', 'project']]);
  });

  it('still tells the people of batches that committed when a later batch fails', async () => {
    reply('a');
    reply('b');
    sql.exec("UPDATE session_inbox SET delivery_state = 'failed' WHERE id IN ('a', 'b')");
    ledger.exec("UPDATE inbox_replies SET user_id = 'second' WHERE message_id = 'b'");
    // One statement per batch; the second batch fails after the first committed.
    const batch = env.DATABASE.batch as unknown as ReturnType<typeof vi.fn>;
    const original = batch.getMockImplementation()!;
    batch.mockImplementationOnce(original).mockRejectedValueOnce(new Error('D1 overloaded'));
    const oneAtATime = { ...env, PROMPT_DELIVERY_MAX_CANDIDATES_PER_ALARM: '1' } as unknown as Env;
    await syncInboxReplyDeliveryVisibility(sql, oneAtATime, 'project', ['a', 'b']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(states()).toEqual([
      { message_id: 'a', delivery_state: 'failed' },
      { message_id: 'b', delivery_state: 'pending' },
    ]);
    expect(signalled).toEqual([['person', 'project']]);
  });

  it('tells no one when every reply was delivered', async () => {
    reply('a');
    await syncInboxReplyDeliveryVisibility(sql, env, 'project', ['a']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(states()).toEqual([{ message_id: 'a', delivery_state: 'delivered' }]);
    expect(signalled).toEqual([]);
  });
});
