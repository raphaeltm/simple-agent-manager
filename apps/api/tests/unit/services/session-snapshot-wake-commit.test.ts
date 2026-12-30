import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import { sessionSnapshotWakeCommitStatement } from '../../../src/services/session-snapshot-wake-commit';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const startedAt = '2026-12-29T16:30:00.000Z';
let sqlite: Database.Database;
const input = () => ({
  taskId: 'task',
  projectId: 'project',
  chatSessionId: 'chat',
  workspaceId: 'replacement',
  recoveryAttemptId: 'attempt' as string | null,
  startedAt,
});

beforeEach(() => {
  sqlite = new Database(':memory:');
  createSchemaTables(sqlite, [schema.sessionSnapshots, schema.tasks]);
  sqlite
    .prepare(
      `INSERT INTO session_snapshots
    (id, project_id, user_id, chat_session_id, recovery_task_id, recovery_attempt_id,
     recovery_workspace_id, recovery_status, sleep_status, sleeping_at,
     recovery_attempts, recovery_failed_at)
    VALUES ('save','project','user','chat','task','attempt','replacement','restored',
      'sleeping',?,2,?)`
    )
    .run(startedAt, startedAt);
  sqlite
    .prepare(
      `INSERT INTO tasks
    (id, project_id, user_id, chat_session_id, workspace_id, status, started_at)
    VALUES ('task','project','user','chat','replacement','in_progress',?)`
    )
    .run(startedAt);
});
afterEach(() => sqlite.close());

const saved = () =>
  sqlite
    .prepare(
      `SELECT sleeping_at, sleep_status, recovery_attempts,
  recovery_failed_at FROM session_snapshots`
    )
    .get();
const commit = (request = input()) =>
  sessionSnapshotWakeCommitStatement(createSqliteD1(sqlite), request).run();

describe('only the committed owner consumes sleep eligibility and its failed-wake budget', () => {
  it.each([
    'chatSessionId',
    'projectId',
    'taskId',
    'recoveryAttemptId',
    'workspaceId',
    'startedAt',
  ] as const)('refuses a stale or foreign %s', async (field) => {
    const before = saved();
    await commit({ ...input(), [field]: 'other' });
    expect(saved()).toEqual(before);
  });

  it.each([
    ['project_id', 'other'],
    ['user_id', 'other'],
    ['chat_session_id', 'other'],
    ['workspace_id', 'other'],
    ['status', 'cancelled'],
    ['started_at', 'other'],
  ])('refuses a current task whose %s changed', async (column, value) => {
    sqlite.prepare(`UPDATE tasks SET ${column} = ?`).run(value);
    const before = saved();
    await commit();
    expect(saved()).toEqual(before);
  });

  it('refuses another task even if its remaining routing fields match', async () => {
    sqlite.prepare("UPDATE tasks SET id = 'other'").run();
    const before = saved();
    await commit();
    expect(saved()).toEqual(before);
  });

  it('retains the save while its file restore has not finished', async () => {
    sqlite.prepare("UPDATE session_snapshots SET recovery_status = 'waking'").run();
    const before = saved();
    await commit();
    expect(saved()).toEqual(before);
  });

  it.each(['attempt', null])(
    'consumes the exact committed handoff, including legacy attempt %s',
    async (attempt) => {
      sqlite.prepare('UPDATE session_snapshots SET recovery_attempt_id = ?').run(attempt);
      await commit({ ...input(), recoveryAttemptId: attempt });
      expect(saved()).toEqual({
        sleeping_at: null,
        sleep_status: null,
        recovery_attempts: 0,
        recovery_failed_at: null,
      });
    }
  );
});
