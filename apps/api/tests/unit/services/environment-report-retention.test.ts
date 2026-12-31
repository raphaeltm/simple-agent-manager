import { readdirSync, readFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Env } from '../../../src/env';
import { purgeExpiredErrors } from '../../../src/services/observability-summary';
import { createSqliteD1WithBindLimit, queryPlan, recordStatements } from '../../helpers/sqlite-d1';

// Real shipped SQL and query plans; the D1 adapter explicitly models the 100-bind ceiling
// that better-sqlite3 does not enforce. Worker/network wall time is not simulated here.
describe('environment report retention at the shared row target', () => {
  let sqlite: Database.Database;
  let binding: ReturnType<typeof recordStatements>;
  const now = Date.now();
  beforeEach(() => {
    sqlite = new Database(':memory:');
    const directory = new URL('../../../src/db/migrations/observability/', import.meta.url);
    for (const file of readdirSync(directory)
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      sqlite.exec(readFileSync(new URL(file, directory), 'utf8'));
    }
    binding = recordStatements(createSqliteD1WithBindLimit(sqlite, 100));
  });
  afterEach(() => sqlite.close());

  function seed(ordinary: number, reports: number) {
    const insert = sqlite.prepare(`INSERT INTO platform_errors
      (id, source, level, message, timestamp, created_at) VALUES (?, 'api', 'error', 'retention fixture', ?, ?)`);
    sqlite.transaction(() => {
      for (let index = 0; index < ordinary; index++)
        insert.run(`ordinary:${index}`, now, now - 20_000 + index);
      for (let index = 0; index < reports; index++)
        insert.run(`environment-report:${index}`, now, now + index);
    })();
  }

  it('selects one excess report through shipped indexes without sorting the whole table', async () => {
    seed(100_000, 1);
    const result = await purgeExpiredErrors(binding.database, {} as Env);
    expect(result.deletedByCount).toBe(1);
    expect(
      sqlite.prepare("SELECT count(*) n FROM platform_errors WHERE id LIKE 'ordinary:%'").get()
    ).toEqual({ n: 100_000 });
    const selection = binding.statements.find(
      ({ sql }) => /WITH excess/i.test(sql) || (/select/i.test(sql) && !/count\(\*\)/i.test(sql))
    );
    expect(selection).toBeDefined();
    const plan = queryPlan(sqlite, selection!);
    expect(plan.filter((step) => /idx_platform_errors_created_at/.test(step))).toHaveLength(3);
    expect(plan.join('\n')).not.toContain('TEMP B-TREE');
  });

  it('keeps deleting valid rows around a legacy NULL ID without a new row-parser failure', async () => {
    seed(3, 0);
    sqlite
      .prepare(
        `INSERT INTO platform_errors (id, source, level, message, timestamp, created_at)
      VALUES (NULL, 'client', 'error', 'fixture', ?, ?)`
      )
      .run(now, now - 30_000);
    const result = await purgeExpiredErrors(binding.database, {
      OBSERVABILITY_ERROR_MAX_ROWS: '1',
    } as Env);
    // Legacy NULL IDs are not deleted by an ID predicate; count only actual changes.
    expect(result.deletedByCount).toBe(2);
    expect(sqlite.prepare('SELECT count(*) n FROM platform_errors').get()).toEqual({ n: 2 });
    expect(
      sqlite.prepare("SELECT id FROM platform_errors WHERE id = 'ordinary:2'").get()
    ).toBeDefined();
  });

  it('deletes a burst in three bounded writes and preserves ordinary rows until reports run out', async () => {
    seed(99_999, 202);
    const result = await purgeExpiredErrors(binding.database, {} as Env);
    expect(result.deletedByCount).toBe(201);
    expect(sqlite.prepare('SELECT count(*) n FROM platform_errors').get()).toEqual({ n: 100_000 });
    expect(
      sqlite.prepare("SELECT count(*) n FROM platform_errors WHERE id LIKE 'ordinary:%'").get()
    ).toEqual({ n: 99_999 });
    const deletes = binding.statements.filter(
      ({ sql }) => /^delete/i.test(sql) && /\bid\b/i.test(sql)
    );
    expect(deletes).toHaveLength(3);
    expect(deletes.map(({ params }) => params.length)).toEqual([100, 100, 1]);
    const second = await purgeExpiredErrors(binding.database, {
      OBSERVABILITY_ERROR_MAX_ROWS: '99998',
    } as Env);
    expect(second.deletedByCount).toBe(2);
    expect(
      sqlite
        .prepare("SELECT count(*) n FROM platform_errors WHERE id LIKE 'environment-report:%'")
        .get()
    ).toEqual({ n: 0 });
    expect(
      sqlite.prepare("SELECT id FROM platform_errors WHERE id = 'ordinary:0'").get()
    ).toBeUndefined();
    expect(
      sqlite.prepare("SELECT id FROM platform_errors WHERE id = 'ordinary:1'").get()
    ).toBeDefined();
  });
});
