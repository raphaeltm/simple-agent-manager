/**
 * The sweep step that closes a failed task's item once the task is no longer failed: which rows it
 * changes, and what it reads to find them. Production D1 has no planner statistics, and no index
 * leads to "tasks changed recently" except for the active and the failed ones, so the statement
 * read the whole task table twice on every run (18,477 rows on average, 2026-12-25).
 */
import Database from 'better-sqlite3';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../../src/env';
import { runInboxSystemErrorSweep } from '../../src/services/inbox/system-errors';
import {
  applyAllMigrations,
  createSqliteD1,
  queryPlan,
  recordStatements,
} from '../helpers/sqlite-d1';

const NOW = Date.UTC(2026, 11, 25, 6, 0, 0);
const MINUTE_MS = 60_000;
/** `inbox.errorLookbackMinutes` at its default. */
const LOOKBACK_MS = 30 * MINUTE_MS;
const PROJECTS = ['p1', 'p2', 'p3'];

/**
 * The statement this step ran until 2026-12-25, kept verbatim as the definition of which items
 * recovery closes. Binds: now, now, now, start of the lookback window.
 */
const REFERENCE_SQL = `UPDATE asks
      SET status = CASE WHEN status = 'open' THEN 'done' ELSE status END,
          answer_json = CASE WHEN status = 'open' THEN '{"resolution":"recovered"}' ELSE answer_json END,
          resolved_at = CASE WHEN status = 'open' THEN ? ELSE resolved_at END,
          notified_at = COALESCE(notified_at, ?), dedupe_key = NULL, updated_at = ?
    WHERE kind = 'error' AND status IN ('open', 'archived')
      AND (project_id, dedupe_key) IN (
        SELECT t.project_id, 'error:task:' || t.id FROM tasks t
         WHERE t.updated_at > ? AND t.status != 'failed')`;

const databases: Database.Database[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

/** The shipped schema, built once: applying every migration takes seconds. */
let schema: Buffer;
beforeAll(() => {
  const sqlite = new Database(':memory:');
  applyAllMigrations(sqlite);
  schema = sqlite.serialize();
  sqlite.close();
}, 60_000);

function openCopy(contents: Buffer): Database.Database {
  const sqlite = new Database(contents);
  databases.push(sqlite);
  sqlite.pragma('foreign_keys = OFF');
  return sqlite;
}

function insert(sqlite: Database.Database, table: string, row: Record<string, unknown>) {
  const columns = Object.keys(row);
  sqlite
    .prepare(`INSERT INTO ${table} (${columns}) VALUES (${columns.map(() => '?')})`)
    .run(...Object.values(row));
}

/** No error message, so the filing half of the sweep never adds an item of its own. */
function task(
  sqlite: Database.Database,
  row: { id: string; project_id: string; status: string; updated_at: string }
) {
  insert(sqlite, 'tasks', { user_id: 'u', created_by: 'u', title: 't', ...row });
}

function ask(sqlite: Database.Database, row: Record<string, unknown>) {
  insert(sqlite, 'asks', {
    project_id: 'p1',
    kind: 'error',
    status: 'open',
    title: 'x',
    assignee_user_id: 'u',
    created_at: 1,
    updated_at: 1,
    ...row,
  });
}

function sweep(sqlite: Database.Database, database = createSqliteD1(sqlite)) {
  return runInboxSystemErrorSweep({ DATABASE: database } as unknown as Env, NOW);
}

const items = (sqlite: Database.Database) =>
  sqlite.prepare('SELECT * FROM asks ORDER BY id').all() as Record<string, unknown>[];

/** Small deterministic generator (mulberry32), so a failing seed can be replayed. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  return <T>(choices: readonly T[]): T => choices[Math.floor(next() * choices.length)] as T;
}

/** Tasks and items around every edge the predicate has. */
function seedRandom(sqlite: Database.Database, seed: number) {
  const pick = random(seed);
  const tasks: { id: string; project: string }[] = [];
  const edge = NOW - LOOKBACK_MS;
  for (let i = 0; i < 150; i += 1) {
    const id = `${pick(['t', 'T', 't:', 't%', 't_', 'é', 'error:task:'])}${i}`;
    const project = pick(PROJECTS);
    tasks.push({ id, project });
    const changed = pick([NOW, edge, edge - 1, edge + 1, NOW - MINUTE_MS, NOW - 90 * MINUTE_MS]);
    const iso = new Date(changed).toISOString();
    task(sqlite, {
      id,
      project_id: project,
      status: pick(['failed', 'failed', 'completed', 'in_progress', 'sleeping', 'cancelled']),
      // Both formats the table holds: ISO from the worker, and SQLite's CURRENT_TIMESTAMP.
      updated_at: pick([iso, iso, iso.slice(0, 19).replace('T', ' ')]),
    });
  }
  const used = new Set<string>();
  for (let i = 0; i < 400; i += 1) {
    const { id, project: own } = pick(tasks);
    // Sometimes an item that names another project's task, which must never close.
    const project = pick([own, own, pick(PROJECTS)]);
    const key = pick([
      `error:task:${id}`,
      `error:task:${id}`,
      `error:task:${id}`,
      `ERROR:TASK:${id}`,
      `error:task;${id}`,
      `error:task:${id} `,
      `error:wake:${id}`,
      'error:task:',
      `error:task:missing-${i}`,
      id,
      null,
    ]);
    // One row per key and project (`idx_asks_project_dedupe`).
    if (key !== null && used.has(`${project}|${key}`)) continue;
    if (key !== null) used.add(`${project}|${key}`);
    const status = pick(['open', 'open', 'archived', 'archived', 'done', 'answered']);
    const closedAt = status === 'open' ? null : pick([null, 5]);
    ask(sqlite, {
      id: `a${String(i).padStart(3, '0')}`,
      project_id: project,
      kind: pick(['error', 'error', 'error', 'result']),
      status,
      dedupe_key: key,
      answer_json: status === 'answered' ? '{"text":"x"}' : null,
      resolved_at: closedAt,
      notified_at: closedAt,
    });
  }
}

describe('closing the items of tasks that recovered', () => {
  it('changes exactly the rows the previous statement changed, on randomized data', async () => {
    let closedOpen = 0;
    let releasedArchived = 0;
    for (let seed = 1; seed <= 20; seed += 1) {
      const actual = openCopy(schema);
      actual.transaction(() => seedRandom(actual, seed))();
      const expected = openCopy(actual.serialize());
      const before = items(actual);
      const reference = expected
        .prepare(REFERENCE_SQL)
        .run(NOW, NOW, NOW, new Date(NOW - LOOKBACK_MS).toISOString());

      const stats = await sweep(actual);

      expect(items(actual), `seed ${seed}`).toEqual(items(expected));
      expect(stats).toMatchObject({ closed: reference.changes, filed: 0 });
      items(actual).forEach((row, index) => {
        if (row.updated_at !== NOW) return;
        if (before[index]?.status === 'open') closedOpen += 1;
        else releasedArchived += 1;
      });
    }
    // The comparison means nothing unless both kinds of change really happened, often.
    expect(closedOpen).toBeGreaterThan(100);
    expect(releasedArchived).toBeGreaterThan(100);
  }, 30_000);

  it('reads the held task keys and their tasks by primary key, not the task table', async () => {
    const sqlite = openCopy(schema);
    const recent = new Date(NOW - MINUTE_MS).toISOString();
    for (let i = 0; i < 300; i += 1) {
      task(sqlite, {
        id: `t${i}`,
        project_id: 'p1',
        status: 'completed',
        updated_at: '2026-12-01',
      });
    }
    // The rest of the inbox: results, and error items about other things that hold a key too.
    for (let i = 0; i < 300; i += 1) {
      const key = i % 2 ? `result:${i}` : `error:wake:chat-${i}`;
      ask(sqlite, { id: `other-${i}`, kind: i % 2 ? 'result' : 'error', dedupe_key: key });
    }
    task(sqlite, { id: 'recovered', project_id: 'p1', status: 'completed', updated_at: recent });
    ask(sqlite, { id: 'item', dedupe_key: 'error:task:recovered' });
    const { database, statements } = recordStatements(createSqliteD1(sqlite));

    expect(await sweep(sqlite, database)).toMatchObject({ closed: 1 });
    const close = statements.find(({ sql }) => /UPDATE asks[\s\S]*"recovered"/.test(sql));
    if (!close) throw new Error('The recovery step never ran');

    // Without planner statistics, as in production, then with them.
    for (const statistics of [false, true]) {
      if (statistics) sqlite.exec('ANALYZE');
      const plan = queryPlan(sqlite, close);
      expect(plan).toContainEqual(
        expect.stringContaining('idx_asks_error_key (dedupe_key>? AND dedupe_key<?)')
      );
      expect(plan).toContainEqual(
        expect.stringMatching(/^SEARCH t .*sqlite_autoindex_tasks_1 \(id=\?\)/)
      );
      expect(plan.filter((step) => step.startsWith('SCAN'))).toEqual([]);
    }
  });
});
