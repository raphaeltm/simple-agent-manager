import { readdirSync, readFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Env } from '../../../src/env';
import { purgeExpiredErrors } from '../../../src/services/observability-summary';
import { createSqliteD1WithBindLimit } from '../../helpers/sqlite-d1';

describe('Observability Purge with shipped observability SQL', () => {
  let sqlite: Database.Database;
  let db: D1Database;
  beforeEach(() => {
    sqlite = new Database(':memory:');
    const directory = new URL('../../../src/db/migrations/observability/', import.meta.url);
    for (const file of readdirSync(directory)
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      sqlite.exec(readFileSync(new URL(file, directory), 'utf8'));
    }
    db = createSqliteD1WithBindLimit(sqlite, 100);
  });
  afterEach(() => sqlite.close());
  function seed(total: number, daysOld = 0) {
    const insert = sqlite.prepare(`INSERT INTO platform_errors
      (id, source, level, message, timestamp, created_at) VALUES (?, 'api', 'error', 'fixture', ?, ?)`);
    const now = Date.now() - daysOld * 86_400_000;
    sqlite.transaction(() => {
      for (let index = 0; index < total; index++) insert.run(`row-${index}`, now, now);
    })();
  }
  const count = () => sqlite.prepare('SELECT count(*) n FROM platform_errors').get();

  it('deletes rows older than configured retention days', async () => {
    seed(1, 8);
    await purgeExpiredErrors(db, { OBSERVABILITY_ERROR_RETENTION_DAYS: '7' } as Env);
    expect(count()).toEqual({ n: 0 });
  });
  it('uses default 30-day retention', async () => {
    seed(1, 29);
    sqlite
      .prepare(
        `INSERT INTO platform_errors (id, source, level, message, timestamp, created_at)
      VALUES ('expired', 'api', 'error', 'fixture', 0, ?)`
      )
      .run(Date.now() - 31 * 86_400_000);
    await purgeExpiredErrors(db, {} as Env);
    expect(count()).toEqual({ n: 1 });
  });
  it('deletes excess rows when count exceeds the default maximum', async () => {
    seed(100_201);
    expect(await purgeExpiredErrors(db, {} as Env)).toMatchObject({ deletedByCount: 201 });
    expect(count()).toEqual({ n: 100_000 });
  });
  it('does not delete by count under the maximum', async () => {
    seed(500);
    expect(await purgeExpiredErrors(db, {} as Env)).toMatchObject({ deletedByCount: 0 });
    expect(count()).toEqual({ n: 500 });
  });
  it('respects the configurable maximum rows', async () => {
    seed(60);
    expect(
      await purgeExpiredErrors(db, { OBSERVABILITY_ERROR_MAX_ROWS: '50' } as Env)
    ).toMatchObject({ deletedByCount: 10 });
    expect(count()).toEqual({ n: 50 });
  });
  it('returns both counters for an empty database', async () => {
    expect(await purgeExpiredErrors(db, {} as Env)).toEqual({ deletedByAge: 0, deletedByCount: 0 });
  });
});
