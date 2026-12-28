import { readdirSync, readFileSync } from 'node:fs';

import type Database from 'better-sqlite3';
import { is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';

/** Execute the shipped migration, so behavioral tests validate actual SQL constraints. */
export function applySqliteMigration(sqlite: Database.Database, migration: URL): void {
  sqlite.exec(readFileSync(migration, 'utf8'));
}

interface ExecutableStatement {
  run(): Promise<unknown>;
  runSync(): unknown;
}

/**
 * Create tables in an in-memory SQLite database directly from the drizzle schema
 * definitions, so a test database can never drift from the columns production
 * queries actually select (`db.select().from(table)` selects every column).
 *
 * Only column names/affinities and the primary key are emitted. FK, NOT NULL and
 * DEFAULT constraints are intentionally omitted so tests can seed narrow fixtures
 * without materialising every referenced table. The point of this helper is that
 * real WHERE predicates get evaluated by a real SQL engine — a mock whose
 * `.where()` ignores its arguments cannot prove an ownership guard filters.
 */
export function createSchemaTables(sqlite: Database.Database, tables: SQLiteTable[]): void {
  for (const table of tables) {
    const config = getTableConfig(table);
    const inlinePrimaryKey = config.columns.filter((column) => column.primary);
    const definitions = config.columns.map((column) => {
      // Only inline PRIMARY KEY when exactly one column claims it; SQLite rejects
      // multiple inline primary keys, so composite keys become a table constraint.
      const primary = column.primary && inlinePrimaryKey.length === 1 ? ' PRIMARY KEY' : '';
      return `"${column.name}" ${column.getSQLType()}${primary}`;
    });

    if (inlinePrimaryKey.length > 1) {
      definitions.push(
        `PRIMARY KEY (${inlinePrimaryKey.map((column) => `"${column.name}"`).join(', ')})`
      );
    }
    for (const compositeKey of config.primaryKeys) {
      definitions.push(
        `PRIMARY KEY (${compositeKey.columns.map((column) => `"${column.name}"`).join(', ')})`
      );
    }

    sqlite.exec(`CREATE TABLE "${config.name}" (${definitions.join(', ')})`);
  }
}

/**
 * Materialise every table exported by a drizzle schema module. Use this for route-level tests,
 * where a handler's incidental reads (profile hints, activity, dependencies) would otherwise
 * force the test to enumerate — and keep re-enumerating — tables it does not care about.
 */
export function createAllSchemaTables(
  sqlite: Database.Database,
  schemaModule: Record<string, unknown>
): void {
  const tables = Object.values(schemaModule).filter((value): value is SQLiteTable =>
    is(value, SQLiteTable)
  );
  createSchemaTables(sqlite, tables);
}

/**
 * Create the schema's declared plain-column indexes, which `createSchemaTables` omits. Use it
 * for query-plan tests: production D1 has no planner statistics, so a secondary index the
 * fixture lacks can win a plan that the fixture never sees. Expression indexes are skipped and
 * partial indexes lose their WHERE clause, so this set is a superset of production's.
 */
export function createDeclaredIndexes(sqlite: Database.Database, tables: SQLiteTable[]): void {
  for (const table of tables) {
    const config = getTableConfig(table);
    for (const index of config.indexes) {
      const names = index.config.columns.map((column) => (column as { name?: unknown }).name);
      if (!names.every((name): name is string => typeof name === 'string')) continue;
      sqlite.exec(
        `CREATE ${index.config.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS "${index.config.name}" ` +
          `ON "${config.name}" (${names.map((name) => `"${name}"`).join(', ')})`
      );
    }
  }
}

/** Faithful D1 boundary adapter backed by a real in-memory SQLite engine. */
export function createSqliteD1(sqlite: Database.Database): D1Database {
  const normalize = (params: unknown[]) =>
    params.map((value) => (value === undefined ? null : value));

  const bound = (sql: string, params: unknown[]): ExecutableStatement & Record<string, unknown> => {
    const runSync = () => {
      const statement = sqlite.prepare(sql);
      // D1's `batch()` returns a populated `results` array for row-returning statements, and
      // drizzle's D1 driver reads `result.results` straight back out of each batch entry.
      // Reporting `results: []` unconditionally would silently turn every batched SELECT into
      // "no rows" — the kind of infidelity `.claude/rules/28` bans, since a guard fed an empty
      // result set rejects for the wrong reason.
      if (statement.reader) {
        return {
          success: true,
          results: statement.all(...normalize(params)),
          meta: { changes: 0, last_row_id: 0 },
        };
      }
      const info = statement.run(...normalize(params));
      return {
        success: true,
        results: [],
        meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
      };
    };
    return {
      runSync,
      run: async () => runSync(),
      all: async () => ({
        success: true,
        results: sqlite.prepare(sql).all(...normalize(params)),
        meta: {},
      }),
      raw: async () =>
        sqlite
          .prepare(sql)
          .raw()
          .all(...normalize(params)),
      first: async (column?: string) => {
        const row = sqlite.prepare(sql).get(...normalize(params)) as
          Record<string, unknown> | undefined;
        return column === undefined ? (row ?? null) : (row?.[column] ?? null);
      },
    };
  };

  const statement = (sql: string) => ({
    bind: (...params: unknown[]) => bound(sql, params),
    ...bound(sql, []),
  });

  const batch = async (statements: ExecutableStatement[]) =>
    sqlite.transaction((items: ExecutableStatement[]) => items.map((item) => item.runSync()))(
      statements
    );

  const database = {
    prepare: statement,
    batch,
    exec: async (sql: string) => {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
    dump: async () => new ArrayBuffer(0),
    /**
     * Shape-fidelity shim for the Sessions API so `lib/d1-session.ts` can be exercised in
     * node-environment tests. It is NOT a replica simulator: there is one engine, so every
     * query is trivially "consistent". Replica routing, bookmark propagation and
     * read-after-write across a real session must be proven on workerd
     * (`tests/workers/`), per `.claude/rules/69`.
     *
     * Shares `prepare`/`batch` with the binding by reference rather than re-implementing
     * them, so a session can never drift from what the binding itself does.
     */
    withSession: () => ({ prepare: statement, batch, getBookmark: () => null }),
  };

  return database as unknown as D1Database;
}

/**
 * D1 adapter wrapper that fails when one statement exceeds Cloudflare's bind parameter limit.
 * It cannot enforce D1's expression-depth cap of 100 (better-sqlite3 allows 1000); prove deep
 * statements on Miniflare's D1, as `tests/workers/composable-authority-d1-expression-depth.test.ts` does.
 */
export function createSqliteD1WithBindLimit(
  sqlite: Database.Database,
  maxBoundParameters: number
): D1Database {
  const database = createSqliteD1(sqlite) as D1Database & {
    prepare(sql: string): D1PreparedStatement;
  };

  const prepare = (sql: string) => {
    const statement = database.prepare(sql);
    return {
      ...statement,
      bind: (...params: unknown[]) => {
        if (params.length > maxBoundParameters) {
          throw new Error(
            `D1 bind parameter limit exceeded: ${params.length} > ${maxBoundParameters}`
          );
        }
        return statement.bind(...params);
      },
    };
  };

  return {
    ...database,
    prepare,
    // A session must not be an escape hatch from the very limit this wrapper exists to
    // enforce: inheriting `createSqliteD1`'s `withSession` through the spread would hand
    // back the unlimited `prepare` and silently pass statements this helper is meant to
    // reject.
    withSession: () => ({ prepare, batch: database.batch, getBookmark: () => null }),
  } as unknown as D1Database;
}

/**
 * Small stateful KV boundary fake that preserves JSON get/put semantics. Like KV, `get` takes
 * the value type either as a string or as `{ type }`.
 */
export function createMemoryKv(): KVNamespace {
  const values = new Map<string, string>();
  return {
    get: async (key: string, options?: string | { type?: string }) => {
      const type = typeof options === 'string' ? options : options?.type;
      const value = values.get(key) ?? null;
      return type === 'json' && value !== null ? JSON.parse(value) : value;
    },
    put: async (key: string, value: string) => {
      values.set(key, value);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
    list: async ({ prefix = '' }: { prefix?: string } = {}) => ({
      keys: [...values.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  } as unknown as KVNamespace;
}

/** Adapt D1 numbered/repeated bindings for BetterAuth integration tests on better-sqlite3. */
export function withNumberedD1Bindings(database: ReturnType<typeof createSqliteD1>) {
  return new Proxy(database, {
    get(target, key) {
      if (key !== 'prepare') return Reflect.get(target, key);
      return (sql: string) => {
        const order = [...sql.matchAll(/\?(\d+)/g)].map((match) => Number(match[1]));
        if (!order.length) return database.prepare(sql);
        const statement = database.prepare(sql.replace(/\?\d+/g, '?'));
        return {
          ...statement,
          bind: (...params: unknown[]) => statement.bind(...order.map((n) => params[n - 1])),
        };
      };
    },
  });
}

/**
 * Apply the whole shipped migration chain, so query-plan tests see exactly the indexes
 * production has (partial and expression indexes included) and, like production, no planner
 * statistics until a test runs `ANALYZE` itself. With `before` it stops below that number, and with
 * `from` it goes on there, so that a test can put rows in between.
 */
export function applyAllMigrations(
  sqlite: Database.Database,
  { from = '', before = ':' }: { from?: string; before?: string } = {}
): void {
  const directory = new URL('../../src/db/migrations/', import.meta.url);
  for (const file of readdirSync(directory)
    .filter((name) => name.endsWith('.sql') && name >= from && name < before)
    .sort()) {
    applySqliteMigration(sqlite, new URL(file, directory));
  }
}

/** Every statement the code under test bound, so a test can `EXPLAIN` the SQL that really ran. */
export function recordStatements(database: D1Database): {
  database: D1Database;
  statements: { sql: string; params: unknown[] }[];
} {
  const statements: { sql: string; params: unknown[] }[] = [];
  const prepare = (sql: string) => {
    const statement = database.prepare(sql);
    return {
      ...statement,
      bind: (...params: unknown[]) => {
        statements.push({ sql, params });
        return statement.bind(...params);
      },
    } as D1PreparedStatement;
  };
  return { database: { ...database, prepare } as D1Database, statements };
}

/** The steps of a statement's query plan, one string each. */
export function queryPlan(
  sqlite: Database.Database,
  statement: { sql: string; params: unknown[] }
): string[] {
  return (
    sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params) as {
      detail: string;
    }[]
  ).map((step) => step.detail);
}
