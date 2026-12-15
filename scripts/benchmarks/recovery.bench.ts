import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { expect, test } from 'vitest';

import type { Env } from '../../apps/api/src/env';
import { selectStuckTaskCandidates } from '../../apps/api/src/scheduled/stuck-tasks';

const timestamp = '2026-10-28T12:00:00.000Z';

function seed(db: DatabaseSync) {
  const migrations = new URL('../../apps/api/src/db/migrations/', import.meta.url);
  db.exec('PRAGMA foreign_keys = OFF');
  for (const name of readdirSync(migrations)
    .filter((file) => file.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  // Match d1-hot-query-plans.test.ts. All timestamps tie, so the cursor must
  // seek by id. Only 300 of the 18,200 tasks are eligible for recovery.
  db.exec('PRAGMA foreign_keys = OFF; BEGIN');
  const insert = db.prepare(
    `INSERT INTO tasks (id, project_id, user_id, title, created_by, status, admission_state, updated_at)
     VALUES (?, 'project', 'user', 'task', 'user', ?, ?, ?)`
  );
  for (let i = 0; i < 12_000; i++) {
    insert.run(
      `task-${String(i).padStart(5, '0')}`,
      i < 11_900 ? 'completed' : 'in_progress',
      null,
      timestamp
    );
  }
  for (let i = 0; i < 6_000; i++) {
    insert.run(`unrelated-${i}`, 'sleeping', i % 2 ? null : 'provider_limit_waiting', timestamp);
  }
  for (let i = 0; i < 200; i++) {
    insert.run(
      `pending-${String(i).padStart(5, '0')}`,
      'sleeping',
      'provider_limit_recovery_pending',
      timestamp
    );
  }
  db.exec('COMMIT; ANALYZE');
}

test('SQLite task recovery', async ({ bench, onTestFinished }) => {
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => db.close());
  seed(db);

  // Capture the real selector's statements and binds once. The measurement
  // includes SQLite execution and row decoding, excluding KV and fixture setup.
  const queries: Array<() => unknown[]> = [];
  const env = {
    KV: {
      get: () => Promise.resolve(JSON.stringify({ updatedAt: timestamp, taskId: 'task-11996' })),
    },
    DATABASE: {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        return {
          bind(...args: SQLInputValue[]) {
            const run = () => statement.all(...args);
            queries.push(run);
            return { all: () => Promise.resolve({ results: run() }) };
          },
        };
      },
    },
  } as unknown as Env;
  const page = await selectStuckTaskCandidates(env, 5);
  expect(page.tasks.map((task) => task.id)).toEqual([
    'task-11997',
    'task-11998',
    'task-11999',
    'pending-00000',
    'pending-00001',
  ]);
  expect(page.wrapped).toBe(true);
  expect(queries).toHaveLength(2);
  await bench('50 cursor pages with wraparound among 18.2k tasks', () => {
    for (let i = 0; i < 50; i++) {
      for (const run of queries) run();
    }
  }).run();
});
