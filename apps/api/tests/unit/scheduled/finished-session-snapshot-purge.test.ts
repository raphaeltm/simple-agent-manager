// FILE SIZE EXCEPTION: Shared real SQLite harness covers purge lifecycle, ownership and race cases.
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { log } from '../../../src/lib/logger';
import {
  purgeFinishedSnapshotCandidates,
  selectFinishedSnapshotCandidates,
} from '../../../src/scheduled/finished-session-snapshot-purge';
import { runScheduledSessionSnapshotPurge } from '../../../src/scheduled/session-snapshot-purge';
import { purgeSnapshotObjectIntents } from '../../../src/scheduled/session-snapshot-purge-objects';
import {
  applyAllMigrations,
  applySqliteMigration,
  createDeclaredIndexes,
  createSchemaTables,
  createSqliteD1,
} from '../../helpers/sqlite-d1';

const now = new Date('2026-12-29T12:00:00.000Z');

describe('expired saves of finished chats (real SQLite)', () => {
  let sqlite: Database.Database;
  let env: Env;
  const deleted = vi.fn();

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createSchemaTables(sqlite, [
      schema.sessionSnapshots,
      schema.sessionSnapshotKeptSaves,
      schema.workspaces,
      schema.tasks,
      schema.sessionSummaries,
      schema.projectDataSessionLocations,
    ]);
    createDeclaredIndexes(sqlite, [
      schema.sessionSnapshots,
      schema.workspaces,
      schema.tasks,
      schema.sessionSummaries,
    ]);
    applySqliteMigration(
      sqlite,
      new URL('../../../src/db/migrations/0289_session_snapshot_purge_objects.sql', import.meta.url)
    );
    deleted.mockReset();
    env = {
      DATABASE: createSqliteD1(sqlite),
      R2: { delete: deleted },
    } as unknown as Env;
  });
  afterEach(() => {
    sqlite.close();
    vi.restoreAllMocks();
  });

  function seed(id: string, runtime = 'vm') {
    sqlite
      .prepare(
        `INSERT INTO session_snapshots
      (id, chat_session_id, project_id, user_id, workspace_id, recovery_workspace_id, runtime,
       status, degradation, snapshot_generation, home_r2_key, wip_r2_key, manifest_r2_key,
       expires_at, updated_at, recovery_status)
      VALUES (?, ?, 'project', 'user', ?, ?, ?, 'available', 'none', 'old', ?, ?, ?,
       '2026-12-01T00:00:00.000Z', '2026-11-25T00:00:00.000Z', 'restored')`
      )
      .run(
        id,
        id,
        `${id}-old`,
        `${id}-current`,
        runtime,
        `${id}/home`,
        `${id}/wip`,
        `${id}/manifest`
      );
    sqlite
      .prepare(
        `INSERT INTO session_summaries (id, project_id, user_id, status, workspace_id)
      VALUES (?, 'project', 'user', 'stopped', ?)`
      )
      .run(id, `${id}-current`);
    for (const workspace of [`${id}-old`, `${id}-current`]) {
      sqlite
        .prepare(
          `INSERT INTO workspaces (id, project_id, user_id, status, chat_session_id)
        VALUES (?, 'project', 'user', 'deleted', ?)`
        )
        .run(workspace, workspace.endsWith('-current') ? id : null);
    }
  }
  function exists(id: string) {
    return Boolean(sqlite.prepare('SELECT 1 FROM session_snapshots WHERE id=?').get(id));
  }

  it.each(['vm', 'cf-container'])(
    'purges a finished %s save with no project or chat summary',
    async (runtime) => {
      seed('orphan', runtime);
      sqlite.exec(`UPDATE session_snapshots SET project_id=NULL WHERE id='orphan';
        DELETE FROM session_summaries WHERE id='orphan'`);
      const result = await runScheduledSessionSnapshotPurge(env, now);
      expect(exists('orphan')).toBe(false);
      expect(result).toMatchObject({ deletedFinishedSnapshots: 1, deletedObjects: 3, errors: 0 });
      expect(deleted).toHaveBeenCalledWith(['orphan/home', 'orphan/wip', 'orphan/manifest']);
    }
  );

  it.each(
    ['vm', 'cf-container'].flatMap((runtime) => [
      {
        runtime,
        guard: 'live saved workspace',
        mutation: "UPDATE workspaces SET status='running' WHERE id='protected-old'",
      },
      {
        runtime,
        guard: 'unfinished chat task',
        mutation:
          "INSERT INTO tasks(id,chat_session_id,status) VALUES('retry','protected','queued')",
      },
    ])
  )(
    'keeps a no-project/no-summary $runtime save with $guard beside a purged control',
    async ({ runtime, mutation }) => {
      seed('protected', runtime);
      seed('control', runtime);
      sqlite.exec(`UPDATE session_snapshots SET project_id=NULL;
      DELETE FROM session_summaries; ${mutation}`);
      const result = await runScheduledSessionSnapshotPurge(env, now);
      expect(exists('protected')).toBe(true);
      expect(exists('control')).toBe(false);
      expect(result).toMatchObject({ deletedFinishedSnapshots: 1, deletedObjects: 3, errors: 0 });
      expect(deleted).toHaveBeenCalledWith(['control/home', 'control/wip', 'control/manifest']);
    }
  );

  it.each(['vm', 'cf-container'])(
    'deletes an ended once-woken %s save without touching its chat or container',
    async (runtime) => {
      seed('ended', runtime);
      const result = await runScheduledSessionSnapshotPurge(env, now);
      expect(result).toMatchObject({
        deletedSnapshots: 1,
        deletedFinishedSnapshots: 1,
        deletedObjects: 3,
        errors: 0,
      });
      expect(exists('ended')).toBe(false);
      expect(deleted).toHaveBeenCalledWith(['ended/home', 'ended/wip', 'ended/manifest']);
      expect(sqlite.prepare("SELECT status FROM session_summaries WHERE id='ended'").get()).toEqual(
        { status: 'stopped' }
      );
    }
  );

  it.each(['vm', 'cf-container'])('purges a finished terminal_failed %s save', async (runtime) => {
    seed('terminal', runtime);
    sqlite.exec("UPDATE session_snapshots SET sleep_status='terminal_failed'");
    const result = await runScheduledSessionSnapshotPurge(env, now);
    expect(result).toMatchObject({ deletedFinishedSnapshots: 1, deletedObjects: 3, errors: 0 });
    expect(exists('terminal')).toBe(false);
    expect(deleted).toHaveBeenCalledWith(['terminal/home', 'terminal/wip', 'terminal/manifest']);
  });

  const terminalGuards = [
    ['live chat', "UPDATE session_summaries SET status='active' WHERE id='protected'"],
    ['live workspace', "UPDATE workspaces SET status='running' WHERE id='protected-current'"],
    [
      'live task',
      "INSERT INTO tasks(id,chat_session_id,status) VALUES('live','protected','queued')",
    ],
    [
      'pending reconciliation',
      "UPDATE session_snapshots SET sleep_after='2026-12-29T13:00:00.000Z' WHERE id='protected'",
    ],
  ] as const;
  it.each(
    ['vm', 'cf-container'].flatMap((runtime) =>
      terminalGuards.map(([guard, mutation]) => ({ runtime, guard, mutation }))
    )
  )(
    'terminal_failed $runtime with $guard survives beside a purged control',
    async ({ runtime, mutation }) => {
      seed('protected', runtime);
      seed('control', runtime);
      sqlite.exec("UPDATE session_snapshots SET sleep_status='terminal_failed'");
      sqlite.exec(mutation);
      const result = await runScheduledSessionSnapshotPurge(env, now);
      expect(result).toMatchObject({ deletedFinishedSnapshots: 1, deletedObjects: 3, errors: 0 });
      expect(exists('protected')).toBe(true);
      expect(exists('control')).toBe(false);
      expect(deleted).toHaveBeenCalledWith(['control/home', 'control/wip', 'control/manifest']);
    }
  );

  const guards = [
    [
      'reconciliation deadline without a sleep marker',
      "UPDATE session_snapshots SET sleep_after='2026-12-29T13:00:00.000Z' WHERE id='protected'",
    ],
    [
      'awake current binding',
      `UPDATE workspaces SET chat_session_id=NULL WHERE id='protected-current';
       INSERT INTO workspaces(id,status,chat_session_id) VALUES('bound','running','protected')`,
    ],
    [
      'creating replacement',
      "UPDATE workspaces SET status='creating' WHERE id='protected-current'",
    ],
    [
      'recovering Instant workspace',
      "UPDATE workspaces SET status='recovery' WHERE id='protected-current'",
    ],
    ['error workspace', "UPDATE workspaces SET status='error' WHERE id='protected-current'"],
    ['sleeping workspace', "UPDATE workspaces SET status='sleeping' WHERE id='protected-current'"],
    [
      'unknown workspace state',
      "UPDATE workspaces SET status='future-state' WHERE id='protected-current'",
    ],
    [
      'sleeping chat with no sleeping_at',
      "UPDATE session_summaries SET status='sleeping' WHERE id='protected'",
    ],
    ['awake chat', "UPDATE session_summaries SET status='active' WHERE id='protected'"],
    [
      'waking snapshot',
      "UPDATE session_snapshots SET recovery_status='waking' WHERE id='protected'",
    ],
    [
      'restoring snapshot',
      "UPDATE session_snapshots SET recovery_status='restoring' WHERE id='protected'",
    ],
    [
      'sleep in progress',
      "UPDATE session_snapshots SET sleep_status='stopping' WHERE id='protected'",
    ],
    [
      'sleep retry queued',
      "UPDATE session_snapshots SET sleep_status='scheduled' WHERE id='protected'",
    ],
    [
      'contradictory sleeping marker',
      "UPDATE session_snapshots SET sleep_status='sleeping' WHERE id='protected'",
    ],
    [
      'new save in progress',
      "UPDATE session_snapshots SET capture_generation='new', updated_at='2026-12-29T11:59:59.000Z' WHERE id='protected'",
    ],
    [
      'queued recovery retry',
      `INSERT INTO tasks (id,chat_session_id,status) VALUES ('retry','protected','queued')`,
    ],
    [
      'live recovery task without chat binding',
      `INSERT INTO tasks (id,status) VALUES ('retry','queued'); UPDATE session_snapshots SET recovery_task_id='retry' WHERE id='protected'`,
    ],
    [
      'summary current workspace without chat binding',
      `UPDATE workspaces SET chat_session_id=NULL WHERE id='protected-current'; UPDATE session_summaries SET workspace_id='replacement' WHERE id='protected'; INSERT INTO workspaces(id,status) VALUES ('replacement','running')`,
    ],
    [
      'recovery workspace without chat binding',
      `UPDATE workspaces SET chat_session_id=NULL,status='running' WHERE id='protected-current';
       UPDATE session_summaries SET workspace_id='protected-old' WHERE id='protected'`,
    ],
    [
      'saved workspace still live',
      `UPDATE workspaces SET status='running' WHERE id='protected-old'`,
    ],
    [
      'unknown chat state',
      "UPDATE session_summaries SET status='future-state' WHERE id='protected'",
    ],
    ['missing chat evidence', "DELETE FROM session_summaries WHERE id='protected'"],
    ['unparseable expiry', "UPDATE session_snapshots SET expires_at='!' WHERE id='protected'"],
  ];
  it.each(guards)('preserves %s beside a purged control', async (_name, mutation) => {
    seed('protected', 'cf-container');
    seed('control');
    sqlite.exec(mutation);
    const result = await runScheduledSessionSnapshotPurge(env, now);
    expect(result).toMatchObject({ deletedFinishedSnapshots: 1, errors: 0 });
    expect(exists('protected')).toBe(true);
    expect(exists('control')).toBe(false);
    expect(deleted).toHaveBeenCalledTimes(1);
  });

  function beforeStatement(prefix: string, mutation: () => void) {
    const database = env.DATABASE;
    let fired = false;
    env.DATABASE = {
      ...database,
      prepare(sql: string) {
        if (!fired && sql.trim().toLowerCase().startsWith(prefix)) {
          fired = true;
          mutation();
        }
        return database.prepare(sql);
      },
    } as D1Database;
    return () => expect(fired).toBe(true);
  }
  it.each(
    ['vm', 'cf-container'].flatMap((runtime) =>
      ['resume', 'capture'].map((race) => ({ runtime, race }))
    )
  )(
    'terminal_failed $runtime survives a $race before final deletion',
    async ({ runtime, race }) => {
      seed('a-racing', runtime);
      seed('z-control', runtime);
      sqlite.exec("UPDATE session_snapshots SET sleep_status='terminal_failed'");
      const check = beforeStatement('delete from "session_snapshots"', () => {
        sqlite.exec(
          race === 'resume'
            ? "UPDATE session_summaries SET status='active' WHERE id='a-racing'"
            : "UPDATE session_snapshots SET capture_generation='new',updated_at='2026-12-29T12:00:00.000Z' WHERE id='a-racing'"
        );
      });
      const result = await runScheduledSessionSnapshotPurge(env, now);
      check();
      expect(result).toMatchObject({ deletedFinishedSnapshots: 1, errors: 0 });
      expect(exists('a-racing')).toBe(true);
      expect(exists('z-control')).toBe(false);
      expect(deleted).toHaveBeenCalledTimes(1);
      expect(deleted).toHaveBeenCalledWith([
        'z-control/home',
        'z-control/wip',
        'z-control/manifest',
      ]);
    }
  );

  it.each(['update', 'delete'])(
    'a wake before the %s keeps the metadata and objects',
    async (boundary) => {
      seed('racing');
      const check = beforeStatement(
        `${boundary === 'delete' ? 'delete from' : 'update'} "session_snapshots"`,
        () => {
          sqlite.exec("UPDATE session_snapshots SET recovery_status='waking' WHERE id='racing'");
        }
      );
      await runScheduledSessionSnapshotPurge(env, now);
      check();
      expect(exists('racing')).toBe(true);
      expect(deleted).not.toHaveBeenCalled();
    }
  );
  it.each(['update', 'delete'])(
    'a new save before the %s keeps the metadata and objects',
    async (boundary) => {
      seed('racing');
      const check = beforeStatement(
        `${boundary === 'delete' ? 'delete from' : 'update'} "session_snapshots"`,
        () => {
          sqlite.exec(
            "UPDATE session_snapshots SET capture_generation='successor', updated_at='2026-12-29T12:00:00.000Z' WHERE id='racing'"
          );
        }
      );
      await runScheduledSessionSnapshotPurge(env, now);
      check();
      expect(exists('racing')).toBe(true);
      expect(deleted).not.toHaveBeenCalled();
    }
  );

  it('kept saves protect their objects after the snapshot row is removed', async () => {
    seed('kept');
    seed('control');
    sqlite
      .prepare(
        `INSERT INTO session_snapshot_kept_saves
      (id,chat_session_id,snapshot_generation,project_id,user_id,expires_at)
      VALUES ('keep','kept','old','project','user','2027-01-01T00:00:00.000Z')`
      )
      .run();
    const result = await runScheduledSessionSnapshotPurge(env, now);
    expect(result).toMatchObject({ deletedFinishedSnapshots: 2, deletedObjects: 3, errors: 0 });
    expect(exists('kept')).toBe(false);
    expect(deleted).toHaveBeenCalledTimes(1);
    expect(deleted).toHaveBeenCalledWith(['control/home', 'control/wip', 'control/manifest']);
  });

  it('preserves unfinished manifest-only captures beside a purged completed control', async () => {
    seed('old');
    seed('protected');
    seed('control');
    sqlite.exec(`UPDATE session_snapshots SET home_r2_key=NULL,wip_r2_key=NULL,status='pending',capture_generation='unfinished' WHERE id!='control';
      UPDATE session_snapshots SET updated_at='2026-12-29T11:59:59.000Z' WHERE id='protected'`);
    const result = await runScheduledSessionSnapshotPurge(env, now);
    expect(result).toMatchObject({
      deletedFinishedSnapshots: 1,
      deletedObjects: 3,
      errors: 0,
      heldCaptureSnapshots: 2,
    });
    expect(exists('protected')).toBe(true);
    expect(exists('old')).toBe(true);
    expect(deleted).toHaveBeenCalledWith(['control/home', 'control/wip', 'control/manifest']);
  });

  it('backs off R2 failures so failed candidates cannot hide work on the next tick', async () => {
    env.SESSION_SNAPSHOT_PURGE_BATCH_SIZE = '2';
    for (let i = 0; i < 5; i++) seed(`ended-${i}`);
    deleted
      .mockRejectedValueOnce(new Error('Object store unavailable'))
      .mockRejectedValueOnce(new Error('Object store unavailable'));
    const first = await runScheduledSessionSnapshotPurge(env, now);
    expect(first).toMatchObject({ errors: 2, deletedFinishedSnapshots: 2 });
    expect(exists('ended-0')).toBe(false);
    expect(exists('ended-1')).toBe(false);
    expect(
      sqlite.prepare('SELECT count(*) AS n FROM session_snapshot_purge_objects').get()
    ).toEqual({ n: 2 });
    const second = await runScheduledSessionSnapshotPurge(env, new Date(now.getTime() + 300_000));
    expect(second).toMatchObject({ errors: 0, deletedFinishedSnapshots: 2 });
    expect(exists('ended-2')).toBe(false);
    expect(exists('ended-3')).toBe(false);
  });

  it('retains cleanup across interruption after D1 commit and a successor save', async () => {
    seed('ended');
    const stale = '2026-12-29T11:50:00.000Z';
    const selected = await selectFinishedSnapshotCandidates(env, now, stale, 250);
    await purgeFinishedSnapshotCandidates(env, now, stale, selected);
    expect(exists('ended')).toBe(false);
    expect(deleted).not.toHaveBeenCalled();
    expect(
      sqlite.prepare('SELECT count(*) AS n FROM session_snapshot_purge_objects').get()
    ).toEqual({ n: 1 });
    sqlite
      .prepare(
        `INSERT INTO session_snapshots(id,chat_session_id,snapshot_generation,home_r2_key)
      VALUES ('successor','ended','new','new/home')`
      )
      .run();
    await purgeSnapshotObjectIntents(env, now, 250, 600_000);
    expect(exists('successor')).toBe(true);
    expect(deleted).toHaveBeenCalledWith(['ended/home', 'ended/wip', 'ended/manifest']);
    expect(
      sqlite.prepare('SELECT count(*) AS n FROM session_snapshot_purge_objects').get()
    ).toEqual({ n: 0 });
  });

  it('retains cleanup after R2 failure even when a successor appears during R2', async () => {
    seed('ended');
    deleted.mockImplementationOnce(async () => {
      sqlite
        .prepare(
          `INSERT INTO session_snapshots(id,chat_session_id,snapshot_generation,home_r2_key)
        VALUES ('successor','ended','new','new/home')`
        )
        .run();
      throw new Error('R2 unavailable');
    });
    expect(await runScheduledSessionSnapshotPurge(env, now)).toMatchObject({ errors: 1 });
    expect(exists('successor')).toBe(true);
    expect(
      sqlite.prepare('SELECT count(*) AS n FROM session_snapshot_purge_objects').get()
    ).toEqual({ n: 1 });
    await purgeSnapshotObjectIntents(env, new Date(now.getTime() + 600_000), 250, 600_000);
    expect(exists('successor')).toBe(true);
    expect(deleted).toHaveBeenCalledTimes(2);
  });

  it('retries after R2 succeeds but the queue acknowledgement is interrupted', async () => {
    seed('ended');
    const database = env.DATABASE;
    let interrupted = false;
    env.DATABASE = {
      ...database,
      prepare(sql: string) {
        if (!interrupted && sql.startsWith('DELETE FROM session_snapshot_purge_objects')) {
          interrupted = true;
          throw new Error('Worker interrupted after R2');
        }
        return database.prepare(sql);
      },
    } as D1Database;
    expect(await runScheduledSessionSnapshotPurge(env, now)).toMatchObject({ errors: 1 });
    expect(interrupted).toBe(true);
    expect(
      sqlite.prepare('SELECT count(*) AS n FROM session_snapshot_purge_objects').get()
    ).toEqual({ n: 1 });
    await purgeSnapshotObjectIntents(env, new Date(now.getTime() + 600_000), 250, 600_000);
    expect(deleted).toHaveBeenCalledTimes(2);
    expect(
      sqlite.prepare('SELECT count(*) AS n FROM session_snapshot_purge_objects').get()
    ).toEqual({ n: 0 });
  });

  it('rolls back cleanup admission if the final DELETE fails', async () => {
    seed('ended');
    sqlite.exec(`CREATE TRIGGER refuse_delete BEFORE DELETE ON session_snapshots
      BEGIN SELECT RAISE(ABORT, 'delete failed'); END`);
    expect(await runScheduledSessionSnapshotPurge(env, now)).toMatchObject({
      errors: 1,
      deletedFinishedSnapshots: 0,
    });
    expect(exists('ended')).toBe(true);
    expect(
      sqlite.prepare('SELECT count(*) AS n FROM session_snapshot_purge_objects').get()
    ).toEqual({ n: 0 });
    expect(deleted).not.toHaveBeenCalled();
  });

  it('preserves abandoned capture objects and metadata, including a kept completed generation', async () => {
    seed('kept');
    seed('control');
    sqlite.exec("UPDATE session_snapshots SET capture_generation='unfinished' WHERE id='kept'");
    sqlite
      .prepare(
        `INSERT INTO session_snapshot_kept_saves(id,chat_session_id,snapshot_generation,project_id,user_id,expires_at)
      VALUES('keep','kept','old','project','user','2027-01-01T00:00:00.000Z')`
      )
      .run();
    const result = await runScheduledSessionSnapshotPurge(env, now);
    expect(result).toMatchObject({
      errors: 0,
      deletedFinishedSnapshots: 1,
      deletedObjects: 3,
      heldCaptureSnapshots: 1,
    });
    expect(exists('kept')).toBe(true);
    expect(deleted).toHaveBeenCalledWith(['control/home', 'control/wip', 'control/manifest']);
  });

  it('preserves upload authority beyond the claim lease, including an override', async () => {
    seed('protected');
    seed('control');
    sqlite.exec(
      "UPDATE session_snapshots SET updated_at='2026-12-29T11:49:00.000Z' WHERE id='protected'"
    );
    expect(await runScheduledSessionSnapshotPurge(env, now)).toMatchObject({
      deletedFinishedSnapshots: 1,
    });
    expect(exists('protected')).toBe(true);
    env.SESSION_SNAPSHOT_UPLOAD_URL_TTL_SECONDS = '3600';
    expect(
      await runScheduledSessionSnapshotPurge(env, new Date(now.getTime() + 1200_000))
    ).toMatchObject({ deletedFinishedSnapshots: 0 });
    expect(exists('protected')).toBe(true);
  });

  it('purges a finished manifest-only row without creating file downloads', async () => {
    seed('manifest');
    sqlite.exec(
      "UPDATE session_snapshots SET home_r2_key=NULL,wip_r2_key=NULL,status='degraded' WHERE id='manifest'"
    );
    expect(await runScheduledSessionSnapshotPurge(env, now)).toMatchObject({
      deletedFinishedSnapshots: 1,
      deletedObjects: 1,
      heldCaptureSnapshots: 0,
      heldStateSnapshots: 0,
    });
    expect(deleted).toHaveBeenCalledWith(['manifest/manifest']);
  });

  it('reports unfinished captures separately from contradictory lifecycle state', async () => {
    seed('capturing');
    seed('sleeping');
    seed('error');
    seed('control');
    sqlite.exec(`UPDATE session_snapshots SET capture_generation='unfinished' WHERE id='capturing';
      UPDATE session_summaries SET status='sleeping' WHERE id='sleeping';
      UPDATE workspaces SET status='error' WHERE id='error-current'`);
    expect(await runScheduledSessionSnapshotPurge(env, now)).toMatchObject({
      deletedFinishedSnapshots: 1,
      heldCaptureSnapshots: 1,
      heldStateSnapshots: 2,
      errors: 0,
    });
  });

  it('isolates malformed cleanup rows and defers them without hiding valid work', async () => {
    seed('good-a');
    seed('good-c');
    const stale = '2026-12-29T11:50:00.000Z';
    const candidates = await selectFinishedSnapshotCandidates(env, now, stale, 250);
    await purgeFinishedSnapshotCandidates(env, now, stale, candidates);
    sqlite
      .prepare(
        `INSERT INTO session_snapshot_purge_objects
      (id,chat_session_id,home_r2_key,created_at,retry_at) VALUES ('bad','bad',x'00',?,?)`
      )
      .run(now.toISOString(), now.toISOString());
    expect(await purgeSnapshotObjectIntents(env, now, 250, 600_000)).toEqual({
      deletedObjects: 6,
      errors: 1,
    });
    expect(deleted).toHaveBeenCalledTimes(2);
    expect(
      sqlite.prepare('SELECT count(*) AS n FROM session_snapshot_purge_objects').get()
    ).toEqual({ n: 1 });
    expect(
      await purgeSnapshotObjectIntents(env, new Date(now.getTime() + 300_000), 250, 600_000)
    ).toEqual({ deletedObjects: 0, errors: 0 });
    expect(
      await purgeSnapshotObjectIntents(env, new Date(now.getTime() + 600_000), 250, 600_000)
    ).toEqual({ deletedObjects: 0, errors: 1 });
  });

  it.each(['empty', 'blob'])(
    'defers a malformed cleanup row with an %s ID by rowid so a one-row batch reaches its control',
    async (kind) => {
      const warn = vi.spyOn(log, 'warn');
      const privateKey = 'DO_NOT_LOG_STORAGE_KEY';
      const bad = sqlite
        .prepare(
          `INSERT INTO session_snapshot_purge_objects
        (id,chat_session_id,home_r2_key,created_at,retry_at) VALUES (?, 'bad-chat', ?, ?, ?)`
        )
        .run(
          kind === 'empty' ? '' : Buffer.from('invalid-id'),
          Buffer.from(privateKey),
          now.toISOString(),
          '2026-12-29T11:59:00.000Z'
        );
      const badRowId = Number(bad.lastInsertRowid);
      sqlite
        .prepare(
          `INSERT INTO session_snapshot_purge_objects
        (id,chat_session_id,home_r2_key,created_at,retry_at)
        VALUES ('valid', 'valid-chat', 'valid/home', ?, ?)`
        )
        .run(now.toISOString(), now.toISOString());

      expect(await purgeSnapshotObjectIntents(env, now, 1, 600_000)).toEqual({
        deletedObjects: 0,
        errors: 1,
      });
      expect(deleted).not.toHaveBeenCalled();
      expect(
        sqlite
          .prepare('SELECT retry_at FROM session_snapshot_purge_objects WHERE rowid = ?')
          .get(badRowId)
      ).toEqual({ retry_at: '2026-12-29T12:10:00.000Z' });
      const warning = warn.mock.calls.find(
        ([event]) => event === 'session_snapshot_object_purge.invalid_row'
      )?.[1];
      expect(warning).toMatchObject({
        cleanupRowId: badRowId,
        issues: expect.arrayContaining([
          { field: 'home_r2_key', message: 'Expected a string or null' },
        ]),
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(privateKey);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('"type":"Buffer"');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('"data":[');

      expect(
        await purgeSnapshotObjectIntents(env, new Date(now.getTime() + 300_000), 1, 600_000)
      ).toEqual({ deletedObjects: 1, errors: 0 });
      expect(deleted).toHaveBeenCalledExactlyOnceWith(['valid/home']);
      expect(
        sqlite.prepare('SELECT count(*) AS n FROM session_snapshot_purge_objects').get()
      ).toEqual({ n: 1 });
    }
  );

  const cleanupRetryCases = [
    { name: 'new', createdAt: '2026-12-29T12:00:00.000Z', delay: 600_000 },
    { name: 'eight hours old', createdAt: '2026-12-29T04:00:00.000Z', delay: 28_800_000 },
    { name: 'unreadable age', createdAt: 'unreadable', delay: 86_400_000 },
    { name: 'future timestamp', createdAt: '2026-12-29T13:00:00.000Z', delay: 600_000 },
    {
      name: 'configured one-hour cap',
      createdAt: '2026-12-29T04:00:00.000Z',
      cap: 3_600_000,
      delay: 3_600_000,
    },
    {
      name: 'lease floor above configured cap',
      createdAt: '2026-12-29T04:00:00.000Z',
      cap: 600_000,
      leaseMs: 1_200_000,
      delay: 1_200_000,
    },
  ];
  it.each(cleanupRetryCases)(
    'bounds failed cleanup retries for $name',
    async ({ createdAt, cap, delay, leaseMs }) => {
      sqlite
        .prepare(
          `INSERT INTO session_snapshot_purge_objects
        (id,chat_session_id,home_r2_key,created_at,retry_at) VALUES ('failed','failed-chat','failed/home',?,?)`
        )
        .run(createdAt, now.toISOString());
      deleted.mockRejectedValueOnce(new Error('Object store unavailable'));
      expect(await purgeSnapshotObjectIntents(env, now, 1, leaseMs ?? 600_000, cap)).toEqual({
        deletedObjects: 0,
        errors: 1,
      });
      expect(deleted).toHaveBeenCalledExactlyOnceWith(['failed/home']);
      expect(
        sqlite
          .prepare("SELECT retry_at FROM session_snapshot_purge_objects WHERE id='failed'")
          .get()
      ).toEqual({ retry_at: new Date(now.getTime() + delay).toISOString() });
    }
  );

  it('uses the stored admin retry cap through the production setting resolver', async () => {
    createSchemaTables(sqlite, [schema.platformSettings]);
    sqlite
      .prepare('INSERT INTO platform_settings(key,value,updated_at) VALUES (?,?,?)')
      .run('sessionSnapshots.objectCleanupMaxRetryDelayMs', '3600000', now.toISOString());
    sqlite
      .prepare(
        `INSERT INTO session_snapshot_purge_objects
      (id,chat_session_id,home_r2_key,created_at,retry_at)
      VALUES ('old','old-chat','old/home','2026-12-29T04:00:00.000Z',?)`
      )
      .run(now.toISOString());
    deleted.mockRejectedValueOnce(new Error('Object store unavailable'));

    expect(await purgeSnapshotObjectIntents(env, now, 1, 600_000)).toEqual({
      deletedObjects: 0,
      errors: 1,
    });
    expect(deleted).toHaveBeenCalledExactlyOnceWith(['old/home']);
    expect(
      sqlite.prepare("SELECT retry_at FROM session_snapshot_purge_objects WHERE id='old'").get()
    ).toEqual({ retry_at: '2026-12-29T13:00:00.000Z' });
  });

  it('lets a new cleanup control drain on the tick after an old failed row backs off', async () => {
    sqlite
      .prepare(
        `INSERT INTO session_snapshot_purge_objects
      (id,chat_session_id,home_r2_key,created_at,retry_at)
      VALUES ('old','old-chat','old/home','2026-12-29T04:00:00.000Z','2026-12-29T11:59:00.000Z')`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO session_snapshot_purge_objects
      (id,chat_session_id,home_r2_key,created_at,retry_at) VALUES ('new','new-chat','new/home',?,?)`
      )
      .run(now.toISOString(), now.toISOString());
    deleted.mockRejectedValueOnce(new Error('Object store unavailable'));
    expect(await purgeSnapshotObjectIntents(env, now, 1, 600_000)).toEqual({
      deletedObjects: 0,
      errors: 1,
    });
    expect(
      sqlite.prepare("SELECT retry_at FROM session_snapshot_purge_objects WHERE id='old'").get()
    ).toEqual({ retry_at: '2026-12-29T20:00:00.000Z' });
    expect(
      await purgeSnapshotObjectIntents(env, new Date(now.getTime() + 300_000), 1, 600_000)
    ).toEqual({ deletedObjects: 1, errors: 0 });
    expect(deleted.mock.calls).toEqual([[['old/home']], [['new/home']]]);
    expect(sqlite.prepare('SELECT id FROM session_snapshot_purge_objects').all()).toEqual([
      { id: 'old' },
    ]);
  });

  it('alternates a single slot between saturated classes on consecutive cron ticks', async () => {
    env.SESSION_SNAPSHOT_PURGE_BATCH_SIZE = '1';
    for (let i = 0; i < 2; i++) {
      seed(`ended-${i}`);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots(id,status,degradation,expires_at,sleeping_at,sleep_status)
        VALUES (?,'available','none','2026-12-01T00:00:00.000Z','2026-11-25T00:00:00.000Z','sleeping')`
        )
        .run(`asleep-${i}`);
    }
    const finished = [];
    for (let tick = 0; tick < 4; tick++) {
      const result = await runScheduledSessionSnapshotPurge(
        env,
        new Date(now.getTime() + tick * 300_000)
      );
      expect(result.deletedSnapshots).toBe(1);
      finished.push(result.deletedFinishedSnapshots);
    }
    expect(finished).toEqual([0, 1, 0, 1]);
  });

  it.each(['clean install', 'upgrade'])('adds the cleanup table safely on %s', (kind) => {
    const database = new Database(':memory:');
    try {
      if (kind === 'upgrade') applyAllMigrations(database, { before: '0289' });
      const before =
        kind === 'upgrade'
          ? database.prepare("SELECT sql FROM sqlite_master WHERE name='session_snapshots'").get()
          : null;
      applyAllMigrations(database, kind === 'upgrade' ? { from: '0289' } : {});
      expect(
        database
          .prepare("SELECT name FROM sqlite_master WHERE name='session_snapshot_purge_objects'")
          .get()
      ).toEqual({ name: 'session_snapshot_purge_objects' });
      if (before)
        expect(
          database.prepare("SELECT sql FROM sqlite_master WHERE name='session_snapshots'").get()
        ).toEqual(before);
    } finally {
      database.close();
    }
  });

  it('drains more than a batch of both classes without starving either', async () => {
    for (let i = 0; i < 251; i++) {
      seed(`ended-${i}`);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots(id,chat_session_id,status,degradation,expires_at,sleeping_at,sleep_status)
        VALUES (?,?,'available','none','2026-12-01T00:00:00.000Z','2026-11-25T00:00:00.000Z','sleeping')`
        )
        .run(`asleep-${i}`, `asleep-${i}`);
    }
    for (let tick = 0; tick < 3; tick++) {
      const result = await runScheduledSessionSnapshotPurge(
        env,
        new Date(now.getTime() + tick * 300_000)
      );
      expect(result.deletedSnapshots).toBe(tick === 2 ? 2 : 250);
      expect(result.deletedFinishedSnapshots).toBe(tick === 2 ? 1 : 125);
    }
    expect(sqlite.prepare('SELECT count(*) AS n FROM session_snapshots').get()).toEqual({ n: 0 });
  });
});
