import {
  createAttentionMarker,
  resolveAttentionMarkerById,
} from '@simple-agent-manager/project-data/internal/do/attention';
import { ATTENTION_CHANGED_OWNERS_SQL } from '@simple-agent-manager/project-data/internal/do/inbox-change-signal';
import { runMigrations } from '@simple-agent-manager/project-data/internal/do/migrations';
import {
  SESSION_SUMMARY_DELTA_SQL,
  syncSessionSummariesToD1,
} from '@simple-agent-manager/project-data/internal/do/session-summary-sync';
import type { Env } from '@simple-agent-manager/project-data/internal/do/types';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';
import { createSqlStorage } from './sql-storage-test-utils';

function makeDoSql(): { db: Database.Database; sql: SqlStorage } {
  const db = new Database(':memory:');
  const sql = createSqlStorage(db);
  runMigrations(sql);
  return { db, sql };
}

function makeD1Env(): { db: Database.Database; env: Env } {
  const db = new Database(':memory:');
  createSchemaTables(db, [
    schema.projects,
    schema.sessionSummaries,
    schema.sessionIndexCoverage,
    schema.projectDataSessionIndexCursors,
  ]);
  db.prepare('INSERT INTO projects (id, user_id) VALUES (?, ?)').run('project-sync', 'user-sync');
  return {
    db,
    env: { DATABASE: createSqliteD1(db) } as Env,
  };
}

/** A NOTIFICATION namespace that records each person's `signalInboxChanged` call. */
function fakeNotifications() {
  const signals: Array<{ userId: string; projectId: string | null }> = [];
  const namespace = {
    idFromName: (name: string) => name,
    get: (userId: string) => ({
      signalInboxChanged: async (projectId: string | null) => {
        signals.push({ userId, projectId });
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { signals, namespace };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ProjectData session summary sync', () => {
  it('persists archive_last_message_at when raw root messages have been source-deleted', async () => {
    const source = makeDoSql();
    const d1 = makeD1Env();
    try {
      source.sql.exec(
        `INSERT INTO chat_sessions
           (id, workspace_id, created_by_user_id, topic, status, message_count,
            started_at, ended_at, created_at, updated_at, agent_completed_at,
            materialized_at, archive_last_message_at, archive_state)
         VALUES ('session-archived-anchor', 'workspace-sync', 'user-sync', 'Archived anchor',
                 'stopped', 1, 1000, 2001, 1000, 2001, 2001, 2001, 2000,
                 'source_deleted')`
      );
      source.sql.exec(
        `INSERT INTO chat_messages
           (id, session_id, role, content, tool_metadata, created_at, sequence, origin)
         VALUES ('message-deleted-before-sync', 'session-archived-anchor', 'user',
                 'already copied to archive shard', NULL, 1500, 1, NULL)`
      );
      source.sql.exec(`DELETE FROM chat_messages WHERE session_id = 'session-archived-anchor'`);

      await syncSessionSummariesToD1(source.sql, d1.env, 'project-sync');

      expect(
        d1.db
          .prepare(
            `SELECT last_message_at, message_count, status
             FROM session_summaries WHERE id = 'session-archived-anchor'`
          )
          .get()
      ).toEqual({
        last_message_at: 2000,
        message_count: 1,
        status: 'stopped',
      });
    } finally {
      source.db.close();
      d1.db.close();
    }
  });

  it('keeps a newer live message ahead of the physical archive timestamp', async () => {
    const source = makeDoSql();
    const d1 = makeD1Env();
    try {
      source.sql.exec(
        `INSERT INTO chat_sessions
           (id, workspace_id, created_by_user_id, topic, status, message_count,
            started_at, ended_at, created_at, updated_at, agent_completed_at,
            materialized_at, archive_last_message_at, archive_state)
         VALUES ('session-newer-inline-message', 'workspace-sync', 'user-sync', 'New activity',
                 'stopped', 2, 1000, 5000, 1000, 5000, 5000, 5000, 2000,
                 'source_deleted')`
      );
      source.sql.exec(
        `INSERT INTO chat_messages
           (id, session_id, role, content, tool_metadata, created_at, sequence, origin)
         VALUES ('message-after-archive', 'session-newer-inline-message', 'user',
                 'newer real conversation activity', NULL, 4000, 2, NULL)`
      );

      await syncSessionSummariesToD1(source.sql, d1.env, 'project-sync');

      expect(
        d1.db
          .prepare('SELECT last_message_at FROM session_summaries WHERE id = ?')
          .get('session-newer-inline-message')
      ).toEqual({ last_message_at: 4000 });
    } finally {
      source.db.close();
      d1.db.close();
    }
  });

  it('copies a new or answered question to the index without a new message', async () => {
    const source = makeDoSql();
    const d1 = makeD1Env();
    try {
      source.sql.exec(
        `INSERT INTO chat_sessions
           (id, workspace_id, created_by_user_id, topic, status, message_count,
            started_at, created_at, updated_at)
         VALUES ('session-question', 'workspace-sync', 'user-sync', 'Quiet chat', 'active', 1,
                 1000, 1000, 1000)`
      );
      const attention = () =>
        d1.db
          .prepare('SELECT attention_json FROM session_summaries WHERE id = ?')
          .get('session-question') as { attention_json: string | null };

      await syncSessionSummariesToD1(source.sql, d1.env, 'project-sync');
      await syncSessionSummariesToD1(source.sql, d1.env, 'project-sync');
      expect(attention().attention_json).toBeNull();
      expect(d1.db.prepare('SELECT complete FROM session_index_coverage').get()).toEqual({
        complete: 1,
      });

      // request_human_input writes only a marker: chat_sessions.updated_at does not move.
      const marker = createAttentionMarker(source.sql, {
        sessionId: 'session-question',
        taskId: null,
        workspaceId: null,
        kind: 'needs_input',
        source: 'request_human_input',
        reason: 'Ship to production?',
      });
      await syncSessionSummariesToD1(source.sql, d1.env, 'project-sync');
      expect(JSON.parse(attention().attention_json ?? 'null')).toMatchObject({
        markerId: marker.id,
        reason: 'Ship to production?',
      });

      resolveAttentionMarkerById(source.sql, marker.id, 'human', 'answered');
      await syncSessionSummariesToD1(source.sql, d1.env, 'project-sync');
      expect(attention().attention_json).toBeNull();
    } finally {
      source.db.close();
      d1.db.close();
    }
  });

  it('tells the chat owner their inbox changed once a new or answered marker is in D1', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let now = 10_000;
    vi.setSystemTime(now);
    const tick = () => vi.setSystemTime((now += 1_000));
    const source = makeDoSql();
    const d1 = makeD1Env();
    const notifications = fakeNotifications();
    const env = { ...d1.env, NOTIFICATION: notifications.namespace } as Env;
    try {
      source.sql.exec(
        `INSERT INTO chat_sessions
           (id, workspace_id, created_by_user_id, topic, status, message_count,
            started_at, created_at, updated_at)
         VALUES ('session-signal', 'workspace-sync', 'user-chat', 'Quiet chat', 'active', 1,
                 1000, 1000, 1000)`
      );
      // The first sync is a backfill, the second a delta with no marker: neither signals.
      await syncSessionSummariesToD1(source.sql, env, 'project-sync');
      tick();
      await syncSessionSummariesToD1(source.sql, env, 'project-sync');
      expect(notifications.signals).toEqual([]);

      tick();
      const marker = createAttentionMarker(source.sql, {
        sessionId: 'session-signal',
        taskId: null,
        workspaceId: null,
        kind: 'needs_input',
        source: 'request_human_input',
        reason: 'Allow the migration?',
      });
      tick();
      await syncSessionSummariesToD1(source.sql, env, 'project-sync');
      // The owner of the chat, not the project owner (`user-sync`), and after the row landed.
      expect(notifications.signals).toEqual([{ userId: 'user-chat', projectId: 'project-sync' }]);
      expect(
        d1.db
          .prepare('SELECT attention_json FROM session_summaries WHERE id = ?')
          .get('session-signal')
      ).toMatchObject({ attention_json: expect.stringContaining(marker.id) });

      // Unrelated chat activity later: the session syncs, nobody's inbox changed.
      tick();
      source.sql.exec(`UPDATE chat_sessions SET updated_at = ? WHERE id = 'session-signal'`, now);
      tick();
      await syncSessionSummariesToD1(source.sql, env, 'project-sync');
      expect(notifications.signals).toHaveLength(1);

      tick();
      resolveAttentionMarkerById(source.sql, marker.id, 'human', 'answered');
      tick();
      await syncSessionSummariesToD1(source.sql, env, 'project-sync');
      expect(notifications.signals).toHaveLength(2);
    } finally {
      source.db.close();
      d1.db.close();
    }
  });

  it('a failing signal does not fail the sync', async () => {
    const source = makeDoSql();
    const d1 = makeD1Env();
    const env = {
      ...d1.env,
      NOTIFICATION: {
        idFromName: (name: string) => name,
        get: () => ({
          signalInboxChanged: async () => {
            throw new Error('notification service unavailable');
          },
        }),
      } as unknown as DurableObjectNamespace,
    } as Env;
    try {
      source.sql.exec(
        `INSERT INTO chat_sessions
           (id, created_by_user_id, topic, status, message_count, started_at, created_at, updated_at)
         VALUES ('session-fail', 'user-chat', 't', 'active', 0, 1, 1, 1)`
      );
      await syncSessionSummariesToD1(source.sql, env, 'project-sync');
      createAttentionMarker(source.sql, {
        sessionId: 'session-fail',
        taskId: null,
        workspaceId: null,
        kind: 'needs_input',
        source: 'request_human_input',
        reason: 'r',
      });
      await expect(
        syncSessionSummariesToD1(source.sql, env, 'project-sync')
      ).resolves.toBeUndefined();
      expect(d1.db.prepare('SELECT complete FROM session_index_coverage').get()).toEqual({
        complete: 1,
      });
    } finally {
      source.db.close();
      d1.db.close();
    }
  });

  it('reads only changed sessions and markers through their indexes', () => {
    // Every mutation schedules this delta, and markers are kept after they resolve, so neither
    // table may be scanned whole. Plans are taken over a populated object without ANALYZE
    // statistics, as Durable Object storage has none unless something runs it.
    const source = makeDoSql();
    try {
      const session = source.db.prepare(
        `INSERT INTO chat_sessions (id, topic, status, message_count, started_at, created_at, updated_at)
         VALUES (?, 'topic', 'active', 0, 1, 1, ?)`
      );
      const marker = source.db.prepare(
        `INSERT INTO session_attention_markers (id, session_id, kind, source, created_at, resolved_at)
         VALUES (?, ?, 'needs_input', 'request_human_input', ?, ?)`
      );
      for (let index = 0; index < 500; index += 1) {
        session.run(`session-${index}`, index);
        marker.run(`marker-${index}`, `session-${index}`, index, index % 2 ? index + 1 : null);
      }

      const plan = source.db
        .prepare(`EXPLAIN QUERY PLAN ${SESSION_SUMMARY_DELTA_SQL}`)
        .all(490, 490, 490, 490, 100)
        .map((row) => (row as { detail: string }).detail);

      expect(plan.some((step) => step.startsWith('SCAN chat_sessions'))).toBe(false);
      expect(plan.some((step) => step.startsWith('SCAN session_attention_markers'))).toBe(false);
      expect(plan).toEqual(
        expect.arrayContaining([
          expect.stringContaining('USING INDEX idx_chat_sessions_updated_at'),
          expect.stringContaining('USING INDEX idx_attention_created_at'),
          expect.stringContaining('USING INDEX idx_attention_resolved_at'),
          expect.stringContaining('USING INDEX idx_attention_inbox_archived_at'),
        ])
      );

      // The owners lookup that follows a delta sync stays on the marker indexes too.
      const ownersPlan = source.db
        .prepare(`EXPLAIN QUERY PLAN ${ATTENTION_CHANGED_OWNERS_SQL}`)
        .all(490, 490, 490)
        .map((row) => (row as { detail: string }).detail);
      // SQLite names the aliases (`SCAN m`, `SCAN s`), so check those, and each arm's index.
      expect(
        ownersPlan.filter((step) =>
          /^SCAN (m|s|session_attention_markers|chat_sessions)\b/.test(step)
        )
      ).toEqual([]);
      expect(ownersPlan).toEqual(
        expect.arrayContaining([
          expect.stringContaining('USING INDEX idx_attention_created_at'),
          expect.stringContaining('USING INDEX idx_attention_resolved_at'),
          expect.stringContaining('USING INDEX idx_attention_inbox_archived_at'),
        ])
      );
    } finally {
      source.db.close();
    }
  });
});
