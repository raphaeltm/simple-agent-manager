/**
 * Retention of the GitHub trigger inbox, through the cron entry point on the shipped migrations.
 *
 * Production's inbox is almost entirely 'completed' rows, none of them expired before 2027-01-12:
 * the sweep had never deleted anything there when its index choice was changed, so these cases are
 * the evidence that it deletes the right rows, as well as that it reads only the expired ones.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Env } from '../../src/env';
import { runGitHubTriggerRecovery } from '../../src/services/github-trigger-recovery';
import {
  applyAllMigrations,
  createSqliteD1,
  queryPlan,
  recordStatements,
} from '../helpers/sqlite-d1';

const HOUR_MS = 3_600_000;
const at = (hours: number) => new Date(Date.now() + hours * HOUR_MS).toISOString();

let sqlite: Database.Database;
let env: Env;
let statements: { sql: string; params: unknown[] }[];

/** Created within the payload retention, so only `expires_at` decides whether a row may go. */
function delivery(id: string, state: string, expiresInHours: number) {
  sqlite
    .prepare(
      `INSERT INTO github_trigger_inbox
         (id, event_type, payload_json, state, available_at, lease_until, created_at, expires_at)
       VALUES (?, 'issues', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      state === 'pending' || state === 'processing' ? '{}' : null,
      state,
      at(1),
      state === 'processing' ? at(1) : null,
      at(-1),
      at(expiresInHours)
    );
}

const remaining = () =>
  (sqlite.prepare('SELECT id FROM github_trigger_inbox ORDER BY id').all() as { id: string }[]).map(
    (row) => row.id
  );

async function sweep() {
  const background: Promise<unknown>[] = [];
  const stats = await runGitHubTriggerRecovery(env, (work) => background.push(work));
  await Promise.all(background);
  return stats;
}

/** The shipped schema, built once: applying every migration takes seconds. */
let schema: Buffer;
beforeAll(() => {
  const migrated = new Database(':memory:');
  applyAllMigrations(migrated);
  schema = migrated.serialize();
  migrated.close();
}, 60_000);

beforeEach(() => {
  sqlite = new Database(schema);
  const recorded = recordStatements(createSqliteD1(sqlite));
  statements = recorded.statements;
  env = {
    DATABASE: recorded.database,
    GITHUB_TRIGGER_RECOVERY_BATCH_SIZE: '3',
  } as unknown as Env;
});
afterEach(() => sqlite.close());

describe('GitHub trigger inbox retention', () => {
  it('deletes expired finished rows and keeps unexpired and unfinished ones', async () => {
    delivery('expired-completed', 'completed', -2);
    delivery('expired-exhausted', 'exhausted', -1);
    delivery('expired-pending', 'pending', -4);
    delivery('expired-processing', 'processing', -3);
    delivery('live-completed', 'completed', 1);
    delivery('live-exhausted', 'exhausted', 1);

    expect(await sweep()).toMatchObject({ purged: 2, exhausted: 0 });
    expect(remaining()).toEqual([
      'expired-pending',
      'expired-processing',
      'live-completed',
      'live-exhausted',
    ]);
  });

  it('deletes one batch per run, longest expired first', async () => {
    // Inserted out of order, and with both states mixed, so neither can stand in for the order.
    delivery('c', 'exhausted', -3);
    delivery('e', 'completed', -1);
    delivery('a', 'completed', -5);
    delivery('d', 'exhausted', -2);
    delivery('b', 'completed', -4);

    expect(await sweep()).toMatchObject({ purged: 3 });
    expect(remaining()).toEqual(['d', 'e']);
    expect(await sweep()).toMatchObject({ purged: 2 });
    expect(remaining()).toEqual([]);
    expect(await sweep()).toMatchObject({ purged: 0 });
  });

  it('finds expired rows through the expiry index, with and without planner statistics', async () => {
    for (let i = 0; i < 300; i += 1) delivery(`live-${i}`, 'completed', 24 + i);
    expect(await sweep()).toMatchObject({ purged: 0 });
    const purge = statements.find(({ sql }) => sql.startsWith('DELETE FROM github_trigger_inbox'));
    if (!purge) throw new Error('The retention sweep never ran');

    for (const statistics of [false, true]) {
      if (statistics) sqlite.exec('ANALYZE');
      const plan = queryPlan(sqlite, purge);
      expect(plan).toContainEqual(
        expect.stringContaining('idx_github_trigger_inbox_expiry (expires_at<?)')
      );
      // Rows arrive in expiry order, so the batch limit stops the read: no sort of every row.
      expect(plan.join('\n')).not.toMatch(/state=\?|TEMP B-TREE|SCAN github_trigger_inbox/);
    }
  });
});
