import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { D1_MIGRATION_ALIAS_REPAIRS } from '../deploy/d1-migration-aliases';
import {
  type D1MigrationSafetyRunner,
  type D1TableCount,
  DEFAULT_D1_MIGRATION_CHURNING_TABLE_MAX_DECREASE_PERCENT,
  DEFAULT_D1_MIGRATION_CHURNING_TABLES,
  discoverProtectedTables,
  parseAllowlist,
  parseChurningTableMaxDecreasePercent,
  parseChurningTableMaxDecreaseRows,
  parseChurningTableSelectors,
  parseWranglerJsonOutput,
  runSafeRemoteMigrations,
  verifyNoUnexpectedProtectedTableDecrease,
} from '../deploy/d1-migration-safety';

class FakeRunner implements D1MigrationSafetyRunner {
  public readonly commands: string[] = [];
  public batchQueries = 0;
  private readonly migrationCountsByDb = new Map<string, number>();
  private readonly migrationNamesByDb: Record<string, Set<string>>;

  constructor(
    private readonly tablesByDb: Record<string, string[] | string[][]>,
    private readonly countsByDbAndTable: Record<string, number[]>,
    private readonly pendingMigrationsByDb: Record<string, number> = {},
    migrationNamesByDb: Record<string, string[]> = {},
    private readonly columnsByDbAndTable: Record<string, string[]> = {}
  ) {
    this.migrationNamesByDb = Object.fromEntries(
      Object.entries(migrationNamesByDb).map(([db, names]) => [db, new Set(names)])
    );
    for (const [database, configuredTables] of Object.entries(tablesByDb)) {
      const firstTables = Array.isArray(configuredTables[0])
        ? (configuredTables[0] as string[])
        : (configuredTables as string[]);
      this.migrationCountsByDb.set(database, firstTables.includes('d1_migrations') ? 100 : 0);
      this.migrationNamesByDb[database] ??= new Set();
    }
  }

  executeJson(command: string, args: string[]): unknown {
    this.commands.push([command, ...args].join(' '));
    const dbName = args[4];
    const sql = args.at(-2) ?? '';

    if (sql.includes('sqlite_master')) {
      const configured = this.tablesByDb[dbName] as string[] | string[][];
      const tables = Array.isArray(configured[0])
        ? ((configured as string[][]).shift() ?? [])
        : (configured as string[]);
      return [{ results: tables.map((name) => ({ name })) }];
    }

    if (sql.includes('FROM "d1_migrations"') && sql.includes('WHERE name IN')) {
      const requestedNames = [...sql.matchAll(/'([^']+)'/g)].map((match) => match[1]);
      const appliedNames = this.migrationNamesByDb[dbName] ?? new Set<string>();
      return [
        {
          results: requestedNames
            .filter((name) => appliedNames.has(name))
            .map((name) => ({ name })),
        },
      ];
    }

    const tableInfoMatch = sql.match(/PRAGMA table_info\("([^"]+)"\)/);
    if (tableInfoMatch) {
      const key = `${dbName}:${tableInfoMatch[1]}`;
      return [{ results: (this.columnsByDbAndTable[key] ?? []).map((name) => ({ name })) }];
    }

    const batched = [...sql.matchAll(/\(SELECT COUNT\(\*\) FROM "([^"]+)"\) AS "(c\d+)"/g)];
    if (batched.length > 0) {
      this.batchQueries += 1;
      const keys = batched.map((match) => `${dbName}:${match[1]}`);
      // A batch fails as a whole when any table cannot be counted, like D1 would.
      if (
        keys.some((key) => !key.endsWith(':d1_migrations') && !this.countsByDbAndTable[key]?.length)
      )
        throw new Error(`batch count failure for ${keys.join(',')}`);
      const row: Record<string, number | undefined> = {};
      batched.forEach((match, index) => {
        const key = keys[index] as string;
        row[match[2] as string] =
          match[1] === 'd1_migrations'
            ? (this.migrationCountsByDb.get(dbName) ?? 0)
            : this.countsByDbAndTable[key]?.shift();
      });
      return [{ results: [row] }];
    }

    const countMatch = sql.match(/SELECT COUNT\(\*\) as count FROM "([^"]+)"/);
    if (!countMatch) throw new Error(`unexpected SQL: ${sql}`);

    const table = countMatch[1];
    if (table === 'd1_migrations') {
      return [{ results: [{ count: this.migrationCountsByDb.get(dbName) ?? 0 }] }];
    }

    const key = `${dbName}:${table}`;
    const counts = this.countsByDbAndTable[key];
    if (!counts || counts.length === 0) throw new Error(`count failure for ${key}`);
    return [{ results: [{ count: counts.shift() }] }];
  }

  execute(command: string, args: string[]): void {
    this.commands.push([command, ...args].join(' '));
    if (args.includes('execute')) {
      const dbName = args[4];
      const sql = args.at(-2) ?? '';
      const insertMatch = sql.match(
        /INSERT INTO "d1_migrations" \(name, applied_at\)[\s\S]*SELECT '([^']+)'/
      );
      if (insertMatch && !(this.migrationNamesByDb[dbName] ?? new Set()).has(insertMatch[1])) {
        this.migrationNamesByDb[dbName] ??= new Set();
        this.migrationNamesByDb[dbName].add(insertMatch[1]);
        this.migrationCountsByDb.set(dbName, (this.migrationCountsByDb.get(dbName) ?? 0) + 1);
      }
      return;
    }

    if (args.includes('migrations') && args.includes('apply')) {
      const dbName = args[5];
      const applied = this.pendingMigrationsByDb[dbName] ?? 1;
      this.migrationCountsByDb.set(dbName, (this.migrationCountsByDb.get(dbName) ?? 0) + applied);
    }
  }

  nowIso(): string {
    return '2026-08-05T00:00:00Z';
  }
}

function count(database: string, binding: string, table: string, value: number): D1TableCount {
  return { database, binding, table, count: value };
}

describe('D1 migration safety gates', () => {
  it('parses the first complete Wrangler JSON document when diagnostics follow it', () => {
    const output = `[
      {
        "results": [{"value": "bracket ] and quote \\" stay inside the string"}],
        "success": true
      }
    ]
    Wrangler wrote a trailing diagnostic after the JSON response`;

    expect(parseWranglerJsonOutput(output)).toEqual([
      {
        results: [{ value: 'bracket ] and quote " stay inside the string' }],
        success: true,
      },
    ]);
  });

  it('rejects Wrangler output that does not begin with a JSON object or array', () => {
    expect(() => parseWranglerJsonOutput('warning before output\n[{"results": []}]')).toThrow(
      /did not begin with JSON/
    );
  });

  it('rejects an incomplete Wrangler JSON document', () => {
    expect(() => parseWranglerJsonOutput('[{"results": []}')).toThrow(/incomplete JSON/);
  });

  it('dynamically discovers protected user tables and excludes SQLite/system tables', () => {
    const runner = new FakeRunner(
      { main: ['sqlite_sequence', 'users', 'd1_migrations', 'projects'] },
      {}
    );

    expect(
      discoverProtectedTables(runner, 'staging', { binding: 'DATABASE', name: 'main' })
    ).toEqual(['projects', 'users']);
  });

  it('fails closed on small-table row-count decreases', () => {
    expect(() =>
      verifyNoUnexpectedProtectedTableDecrease(
        [count('main', 'DATABASE', 'users', 2)],
        [count('main', 'DATABASE', 'users', 1)]
      )
    ).toThrow(/Protected table row-count decrease/);
  });

  it('fails closed on protected-table count failures', () => {
    const runner = new FakeRunner({ main: ['d1_migrations', 'users'] }, {});

    expect(() =>
      runSafeRemoteMigrations({
        environment: 'staging',
        databases: [{ binding: 'DATABASE', name: 'main' }],
        runner,
      })
    ).toThrow(/count failure for main:users/);
  });

  it('allows a clean install, then requires migrations to create protected tables', () => {
    const runner = new FakeRunner(
      { main: [[], ['d1_migrations', 'users']] },
      { 'main:users': [0] }
    );

    runSafeRemoteMigrations({
      environment: 'staging',
      databases: [{ binding: 'DATABASE', name: 'main' }],
      runner,
    });

    expect(runner.commands.filter((command) => command.includes('migrations apply'))).toHaveLength(
      1
    );
  });

  it('does not count rows after migrating a database that was empty before', () => {
    const runner = new FakeRunner(
      { main: [[], ['d1_migrations', 'users', 'projects', 'tasks']] },
      {}
    );

    runSafeRemoteMigrations({
      environment: 'staging',
      databases: [{ binding: 'DATABASE', name: 'main' }],
      runner,
    });

    expect(
      runner.commands.filter((command) =>
        /COUNT\(\*\)(?: as count)? FROM "(users|projects|tasks)"/.test(command)
      )
    ).toHaveLength(0);
    expect(runner.commands.filter((command) => command.includes('migrations apply'))).toHaveLength(
      1
    );
  });

  it('control: still counts rows after migrating a database that held tables before', () => {
    const runner = new FakeRunner({ main: ['d1_migrations', 'users'] }, { 'main:users': [3, 3] });

    runSafeRemoteMigrations({
      environment: 'production',
      databases: [{ binding: 'DATABASE', name: 'main' }],
      runner,
    });

    expect(
      runner.commands.filter((command) => command.includes('COUNT(*) FROM "users"'))
    ).toHaveLength(2);
  });

  it('counts many protected tables with one Wrangler call per batch, not one per table', () => {
    const tables = Array.from({ length: 140 }, (_, index) => `table_${index}`);
    const counts = Object.fromEntries(tables.map((table) => [`main:${table}`, [5, 5]]));
    const runner = new FakeRunner({ main: ['d1_migrations', ...tables] }, counts);

    runSafeRemoteMigrations({
      environment: 'production',
      databases: [{ binding: 'DATABASE', name: 'main' }],
      runner,
    });

    // 140 tables at the default batch size of 50: 3 queries before and 3 after.
    expect(runner.batchQueries).toBe(6);
    expect(
      runner.commands.filter((command) => command.includes('as count FROM "table_'))
    ).toHaveLength(0);
  });

  it('recounts a failed batch table by table so the error names the table', () => {
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'users', 'projects'] },
      { 'main:users': [2] }
    );

    expect(() =>
      runSafeRemoteMigrations({
        environment: 'production',
        databases: [{ binding: 'DATABASE', name: 'main' }],
        runner,
      })
    ).toThrow(/Failed to count DATABASE\.projects: count failure for main:projects/);
    expect(runner.commands.some((command) => command.includes('migrations apply'))).toBe(false);
  });

  it('recounts an incomplete batch and blocks migration when a table cannot be counted', () => {
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'users', 'projects'] },
      { 'main:users': [2] }
    );
    const executeJson = runner.executeJson.bind(runner);
    vi.spyOn(runner, 'executeJson').mockImplementation((command, args) => {
      if (args.at(-2)?.includes('AS "c0"')) {
        return [{ results: [{ c0: 2 }] }];
      }
      return executeJson(command, args);
    });

    expect(() =>
      runSafeRemoteMigrations({
        environment: 'production',
        databases: [{ binding: 'DATABASE', name: 'main' }],
        runner,
      })
    ).toThrow(/Failed to count DATABASE\.projects: count failure for main:projects/);
    expect(runner.commands.some((command) => command.includes('migrations apply'))).toBe(false);
  });

  it('rejects an invalid count batch size', () => {
    const previous = process.env.D1_MIGRATION_COUNT_BATCH_SIZE;
    process.env.D1_MIGRATION_COUNT_BATCH_SIZE = '0';
    try {
      const runner = new FakeRunner({ main: ['d1_migrations', 'users'] }, { 'main:users': [1, 1] });
      expect(() =>
        runSafeRemoteMigrations({
          environment: 'production',
          databases: [{ binding: 'DATABASE', name: 'main' }],
          runner,
        })
      ).toThrow(/D1_MIGRATION_COUNT_BATCH_SIZE/);
    } finally {
      if (previous === undefined) delete process.env.D1_MIGRATION_COUNT_BATCH_SIZE;
      else process.env.D1_MIGRATION_COUNT_BATCH_SIZE = previous;
    }
  });

  it('fails closed when an initialized upgrade database has no protected tables', () => {
    const runner = new FakeRunner({ main: ['d1_migrations'] }, {});

    expect(() =>
      runSafeRemoteMigrations({
        environment: 'production',
        databases: [{ binding: 'DATABASE', name: 'main' }],
        runner,
      })
    ).toThrow(/refusing to treat an upgrade as a clean install/);
    expect(runner.commands.some((command) => command.includes('migrations apply'))).toBe(false);
  });

  it('fails closed when a clean install remains empty after migrations', () => {
    const runner = new FakeRunner({ main: [[], ['d1_migrations']] }, {});

    expect(() =>
      runSafeRemoteMigrations({
        environment: 'staging',
        databases: [{ binding: 'DATABASE', name: 'main' }],
        runner,
      })
    ).toThrow(/No protected tables discovered.*refusing to migrate/);
    expect(runner.commands.filter((command) => command.includes('migrations apply'))).toHaveLength(
      1
    );
  });

  it('fails closed when a post-migration protected-table count cannot be read', () => {
    const runner = new FakeRunner({ main: ['d1_migrations', 'users'] }, { 'main:users': [3] });

    expect(() =>
      runSafeRemoteMigrations({
        environment: 'production',
        databases: [{ binding: 'DATABASE', name: 'main' }],
        runner,
      })
    ).toThrow(/count failure for main:users/);
    expect(runner.commands.filter((command) => command.includes('migrations apply'))).toHaveLength(
      1
    );
  });

  it('records the corrected workspace eviction migration when staging already has the old filename and columns', () => {
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'workspaces'] },
      { 'main:workspaces': [2] },
      { main: 0 },
      { main: ['0157_workspace_eviction_fencing.sql'] },
      {
        'main:workspaces': [
          'id',
          'eviction_generation',
          'eviction_finalized_at',
          'stop_runtime_confirmed_at',
        ],
      }
    );

    runSafeRemoteMigrations({
      environment: 'staging',
      databases: [{ binding: 'DATABASE', name: 'main' }],
      runner,
    });

    expect(runner.commands.join('\n')).toContain('INSERT INTO "d1_migrations" (name, applied_at)');
    expect(runner.commands.join('\n')).toContain('0164_workspace_eviction_fencing.sql');
    expect(runner.commands.filter((command) => command.includes('migrations apply'))).toHaveLength(
      1
    );
  });

  it('records the renumbered declined-permission archive migration when staging applied it as 0279', () => {
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'inbox_replies'] },
      { 'main:inbox_replies': [2] },
      { main: 0 },
      { main: ['0279_inbox_declined_permission_archive.sql'] },
      { 'main:inbox_replies': ['id', 'project_id', 'item_ref', 'archived_at'] }
    );

    runSafeRemoteMigrations({
      environment: 'staging',
      databases: [{ binding: 'DATABASE', name: 'main' }],
      runner,
    });

    const commands = runner.commands.join('\n');
    expect(commands).toContain('INSERT INTO "d1_migrations" (name, applied_at)');
    expect(commands).toContain('0280_inbox_declined_permission_archive.sql');
  });

  it('replays nothing for the declined-permission archive alias when the column is missing', () => {
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'inbox_replies'] },
      { 'main:inbox_replies': [2] },
      { main: 0 },
      { main: ['0279_inbox_declined_permission_archive.sql'] },
      { 'main:inbox_replies': ['id', 'project_id', 'item_ref'] }
    );

    runSafeRemoteMigrations({
      environment: 'staging',
      databases: [{ binding: 'DATABASE', name: 'main' }],
      runner,
    });

    expect(runner.commands.join('\n')).not.toContain(
      'INSERT INTO "d1_migrations" (name, applied_at)'
    );
  });

  it('points every alias at a migration file that exists, and never at its legacy name', () => {
    expect(D1_MIGRATION_ALIAS_REPAIRS.length).toBeGreaterThanOrEqual(3);
    const files = new Set(readdirSync(join(process.cwd(), 'apps/api/src/db/migrations')));
    for (const alias of D1_MIGRATION_ALIAS_REPAIRS) {
      expect(files.has(alias.currentName), alias.currentName).toBe(true);
      expect(files.has(alias.legacyName), alias.legacyName).toBe(false);
    }
  });

  it('does not record the corrected workspace eviction migration without the legacy ledger entry', () => {
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'workspaces'] },
      { 'main:workspaces': [2] },
      { main: 0 },
      {},
      {
        'main:workspaces': [
          'id',
          'eviction_generation',
          'eviction_finalized_at',
          'stop_runtime_confirmed_at',
        ],
      }
    );

    runSafeRemoteMigrations({
      environment: 'staging',
      databases: [{ binding: 'DATABASE', name: 'main' }],
      runner,
    });

    expect(runner.commands.join('\n')).not.toContain(
      'INSERT INTO "d1_migrations" (name, applied_at)'
    );
  });

  it('does not record the corrected workspace eviction migration when a required column is missing', () => {
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'workspaces'] },
      { 'main:workspaces': [2] },
      { main: 0 },
      { main: ['0157_workspace_eviction_fencing.sql'] },
      { 'main:workspaces': ['id', 'eviction_generation', 'eviction_finalized_at'] }
    );

    runSafeRemoteMigrations({
      environment: 'staging',
      databases: [{ binding: 'DATABASE', name: 'main' }],
      runner,
    });

    expect(runner.commands.join('\n')).not.toContain(
      'INSERT INTO "d1_migrations" (name, applied_at)'
    );
  });

  it('parses only JSON arrays for CLI decrease allowlists', () => {
    expect(parseAllowlist(undefined)).toEqual([]);
    expect(() => parseAllowlist('{"database":"main"}')).toThrow(/must be a JSON array/);
    expect(() => parseAllowlist('{not-json')).toThrow();
  });

  it('recognizes terminal GitHub recovery inbox retention without widening other selectors', () => {
    expect(parseChurningTableSelectors('DATABASE.github_trigger_inbox')).toEqual([
      'DATABASE.github_trigger_inbox',
    ]);
    expect(() => parseChurningTableSelectors('DATABASE.github_trigger_inbox_unreviewed')).toThrow(
      /not a reviewed churning/
    );
  });

  it('validates configurable churning-table selectors and decrease thresholds', () => {
    expect(parseChurningTableSelectors(undefined)).toEqual(
      expect.arrayContaining([
        'DATABASE.deployment_releases',
        'DATABASE.diagnostic_reconciliation_state',
        'DATABASE.session_snapshots',
        'DATABASE.project_files',
        'DATABASE.vm_provisioning_leases',
      ])
    );
    expect(parseChurningTableSelectors(undefined)).toContain(
      'OBSERVABILITY_DATABASE.platform_errors'
    );
    expect(
      parseChurningTableSelectors(' DATABASE.sessions,OBSERVABILITY_DATABASE.platform_errors ')
    ).toEqual(['DATABASE.sessions', 'OBSERVABILITY_DATABASE.platform_errors']);
    expect(() => parseChurningTableSelectors('DATABASE.users')).toThrow(/not a reviewed churning/);
    expect(() => parseChurningTableSelectors('DATABASE.accounts')).toThrow(
      /not a reviewed churning/
    );
    expect(() => parseChurningTableSelectors('platform_errors')).toThrow(
      /Expected <binding>\.<table>/
    );

    expect(parseChurningTableMaxDecreasePercent(undefined)).toBe(
      DEFAULT_D1_MIGRATION_CHURNING_TABLE_MAX_DECREASE_PERCENT
    );
    expect(parseChurningTableMaxDecreasePercent('12.5')).toBe(12.5);
    expect(() => parseChurningTableMaxDecreasePercent('-1')).toThrow(/between 0 and 100/);
    expect(() => parseChurningTableMaxDecreasePercent('101')).toThrow(/between 0 and 100/);
    expect(() => parseChurningTableMaxDecreasePercent('not-a-number')).toThrow(/between 0 and 100/);
  });

  it.each([
    'deployment_releases',
    'diagnostic_reconciliation_state',
    'session_snapshots',
    'project_files',
    'vm_provisioning_leases',
  ])('accepts routine retention churn for reviewed DATABASE.%s', (table) => {
    expect(() =>
      verifyNoUnexpectedProtectedTableDecrease(
        [count('main', 'DATABASE', table, 10)],
        [count('main', 'DATABASE', table, 5)],
        [],
        [`DATABASE.${table}`],
        50
      )
    ).not.toThrow();
  });

  it('allows a single lease release during a real migration run', () => {
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'vm_provisioning_leases', 'users'] },
      { 'main:vm_provisioning_leases': [1, 0], 'main:users': [1, 1] },
      { main: 1 }
    );
    expect(() =>
      runSafeRemoteMigrations({
        environment: 'production',
        databases: [{ binding: 'DATABASE', name: 'main' }],
        runner,
      })
    ).not.toThrow();
  });

  it('still blocks a one-row business-table loss during a migration', () => {
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'users'] },
      { 'main:users': [1, 0] },
      { main: 1 }
    );
    expect(() =>
      runSafeRemoteMigrations({
        environment: 'production',
        databases: [{ binding: 'DATABASE', name: 'main' }],
        runner,
      })
    ).toThrow(/DATABASE.users: 1 -> 0/);
  });

  it('validates the absolute allowance and supports disabling it', () => {
    expect(parseChurningTableMaxDecreaseRows(undefined)).toBe(1);
    expect(parseChurningTableMaxDecreaseRows('')).toBe(1);
    expect(parseChurningTableMaxDecreaseRows('0')).toBe(0);
    expect(parseChurningTableMaxDecreaseRows('7')).toBe(7);
    for (const value of ['-1', '1.5', 'Infinity', 'NaN', '9007199254740992']) {
      expect(() => parseChurningTableMaxDecreaseRows(value)).toThrow(/non-negative safe integer/);
    }
  });

  it.each([
    [undefined, 1, 0, true],
    ['0', 1, 0, false],
    ['3', 3, 0, true],
    ['3', 4, 0, false],
    ['3', 100, 49, false],
    ['3', 100, 50, true],
  ])(
    'applies the environment row allowance %s to a lease change %s -> %s',
    (override, before, after, accepted) => {
      if (override !== undefined)
        vi.stubEnv('D1_MIGRATION_CHURNING_TABLE_MAX_DECREASE_ROWS', override);
      const runner = new FakeRunner(
        { main: ['d1_migrations', 'vm_provisioning_leases'] },
        { 'main:vm_provisioning_leases': [before, after] },
        { main: 1 }
      );
      const run = () =>
        runSafeRemoteMigrations({
          environment: 'staging',
          databases: [{ binding: 'DATABASE', name: 'main' }],
          runner,
        });
      try {
        if (accepted) expect(run).not.toThrow();
        else expect(run).toThrow(/churning-table limit/);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it('prefers the explicit row allowance over the environment', () => {
    vi.stubEnv('D1_MIGRATION_CHURNING_TABLE_MAX_DECREASE_ROWS', '9');
    try {
      const runner = new FakeRunner(
        { main: ['d1_migrations', 'vm_provisioning_leases'] },
        { 'main:vm_provisioning_leases': [1, 0] },
        { main: 1 }
      );
      expect(() =>
        runSafeRemoteMigrations({
          environment: 'staging',
          databases: [{ binding: 'DATABASE', name: 'main' }],
          runner,
          maxChurningTableDecreaseRows: 0,
        })
      ).toThrow(/churning-table limit/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('blocks a churning-table decrease above the configured percentage limit', () => {
    expect(() =>
      verifyNoUnexpectedProtectedTableDecrease(
        [count('obs', 'OBSERVABILITY_DATABASE', 'platform_errors', 10)],
        [count('obs', 'OBSERVABILITY_DATABASE', 'platform_errors', 4)],
        [],
        ['OBSERVABILITY_DATABASE.platform_errors'],
        50
      )
    ).toThrow(/60\.000% decrease exceeds 50%/);

    expect(() =>
      verifyNoUnexpectedProtectedTableDecrease(
        [count('obs', 'OBSERVABILITY_DATABASE', 'platform_errors', 10)],
        [count('obs', 'OBSERVABILITY_DATABASE', 'platform_errors', 5)],
        [],
        ['OBSERVABILITY_DATABASE.platform_errors'],
        50
      )
    ).not.toThrow();
  });

  it('allows reviewed explicit row-count decrease allowlist entries', () => {
    expect(() =>
      verifyNoUnexpectedProtectedTableDecrease(
        [count('main', 'DATABASE', 'expired_events', 8)],
        [count('main', 'DATABASE', 'expired_events', 3)],
        [
          {
            database: 'main',
            table: 'expired_events',
            reviewedBy: 'reviewer@example.com',
            reason: 'Migration intentionally purges expired rows.',
          },
        ]
      )
    ).not.toThrow();
  });

  it('rejects malformed or duplicate decrease allowlist entries before migrations run', () => {
    const malformedRunner = new FakeRunner(
      { main: ['d1_migrations', 'users'] },
      { 'main:users': [4, 3] }
    );

    expect(() =>
      runSafeRemoteMigrations({
        environment: 'production',
        databases: [{ binding: 'DATABASE', name: 'main' }],
        runner: malformedRunner,
        allowlist: [
          {
            database: 'main',
            table: 'users',
            reviewedBy: '   ',
            reason: 'planned cleanup',
          },
        ],
      })
    ).toThrow(/requires non-empty string/);
    expect(malformedRunner.commands.some((command) => command.includes('migrations apply'))).toBe(
      false
    );

    expect(() =>
      verifyNoUnexpectedProtectedTableDecrease(
        [count('main', 'DATABASE', 'users', 4)],
        [count('main', 'DATABASE', 'users', 3)],
        [
          {
            database: 'main',
            table: 'users',
            reviewedBy: 'reviewer@example.com',
            reason: 'planned cleanup',
          },
          {
            database: 'main',
            table: 'users',
            reviewedBy: 'reviewer@example.com',
            reason: 'duplicate entry',
          },
        ]
      )
    ).toThrow(/Duplicate D1 migration decrease allowlist entry/);
  });

  it('counts and verifies both main and observability databases', () => {
    const runner = new FakeRunner(
      {
        main: ['d1_migrations', 'users'],
        obs: ['d1_migrations', 'platform_errors'],
      },
      {
        'main:users': [4, 4],
        'obs:platform_errors': [7, 7],
      }
    );

    runSafeRemoteMigrations({
      environment: 'production',
      databases: [
        { binding: 'DATABASE', name: 'main' },
        { binding: 'OBSERVABILITY_DATABASE', name: 'obs' },
      ],
      runner,
    });

    expect(runner.commands.join('\n')).toContain('main');
    expect(runner.commands.join('\n')).toContain('obs');
    expect(runner.commands.filter((command) => command.includes('migrations apply'))).toHaveLength(
      2
    );
  });

  it('does not block on a small churning-table decrease when no migrations were applied', () => {
    const runner = new FakeRunner(
      { obs: ['d1_migrations', 'platform_errors'] },
      { 'obs:platform_errors': [6306, 6305] },
      { obs: 0 }
    );

    expect(() =>
      runSafeRemoteMigrations({
        environment: 'staging',
        databases: [{ binding: 'OBSERVABILITY_DATABASE', name: 'obs' }],
        runner,
      })
    ).not.toThrow();
  });

  it('skips the post-migration comparison when the migration ledger does not advance', () => {
    const runner = new FakeRunner(
      { obs: ['d1_migrations', 'platform_errors'] },
      { 'obs:platform_errors': [6306] },
      { obs: 0 }
    );

    runSafeRemoteMigrations({
      environment: 'staging',
      databases: [{ binding: 'OBSERVABILITY_DATABASE', name: 'obs' }],
      runner,
    });

    expect(
      runner.commands.filter(
        (command) => command.includes('COUNT(*)') && command.includes('platform_errors')
      )
    ).toHaveLength(1);
  });

  it('compares only the database whose migration ledger advances', () => {
    const runner = new FakeRunner(
      {
        main: ['d1_migrations', 'users'],
        obs: ['d1_migrations', 'platform_errors'],
      },
      {
        'main:users': [4, 4],
        'obs:platform_errors': [6306],
      },
      { main: 1, obs: 0 }
    );

    runSafeRemoteMigrations({
      environment: 'staging',
      databases: [
        { binding: 'DATABASE', name: 'main' },
        { binding: 'OBSERVABILITY_DATABASE', name: 'obs' },
      ],
      runner,
    });

    const applicationCounts = runner.commands.filter((command) =>
      command.includes('SELECT COUNT(*)')
    );
    expect(applicationCounts.filter((command) => command.includes('FROM "users"'))).toHaveLength(2);
    expect(
      applicationCounts.filter((command) => command.includes('FROM "platform_errors"'))
    ).toHaveLength(1);
  });

  it('allows a small decrease in a churning table when a migration was applied', () => {
    const runner = new FakeRunner(
      { obs: ['d1_migrations', 'platform_errors'] },
      { 'obs:platform_errors': [6306, 6305] }
    );

    expect(() =>
      runSafeRemoteMigrations({
        environment: 'production',
        databases: [{ binding: 'OBSERVABILITY_DATABASE', name: 'obs' }],
        runner,
      })
    ).not.toThrow();
  });

  it('allows webhook pruning of pull request checks while a migration is applied', () => {
    // Production run 44010648016: an additive migration was applied while GitHub webhooks
    // pruned orphaned check observations, and the gate refused the deploy.
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'pull_request_checks', 'users'] },
      { 'main:pull_request_checks': [28243, 28201], 'main:users': [2, 2] }
    );

    expect(() =>
      runSafeRemoteMigrations({
        environment: 'production',
        databases: [{ binding: 'DATABASE', name: 'main' }],
        runner,
        churningTableSelectors: [...DEFAULT_D1_MIGRATION_CHURNING_TABLES],
      })
    ).not.toThrow();
  });

  it('still blocks a pull request checks decrease above the churning limit', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'pull_request_checks'] },
      { 'main:pull_request_checks': [28243, 10000] }
    );

    try {
      expect(() =>
        runSafeRemoteMigrations({
          environment: 'production',
          databases: [{ binding: 'DATABASE', name: 'main' }],
          runner,
          churningTableSelectors: [...DEFAULT_D1_MIGRATION_CHURNING_TABLES],
        })
      ).toThrow(/DATABASE\.pull_request_checks: 28243 -> 10000/);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('blocks protected-business-table loss and prints recovery timestamp and commands', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const runner = new FakeRunner(
      {
        main: ['d1_migrations', 'users'],
        obs: ['d1_migrations', 'platform_errors'],
      },
      {
        'main:users': [2, 1],
        'obs:platform_errors': [6306, 6305],
      }
    );

    try {
      expect(() =>
        runSafeRemoteMigrations({
          environment: 'production',
          databases: [
            { binding: 'DATABASE', name: 'main' },
            { binding: 'OBSERVABILITY_DATABASE', name: 'obs' },
          ],
          runner,
        })
      ).toThrow(/DATABASE\.users: 2 -> 1/);

      const recoveryOutput = errorSpy.mock.calls.flat().join('\n');
      expect(recoveryOutput).toContain('Pre-migration timestamp: 2026-08-05T00:00:00Z');
      expect(recoveryOutput).toContain('d1 time-travel restore main');
      expect(recoveryOutput).toContain('d1 time-travel restore obs');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('orders backup/counts before migrations and post-count verification after migrations', () => {
    const runner = new FakeRunner(
      { main: ['d1_migrations', 'users'] },
      {
        'main:users': [3, 3],
      }
    );

    runSafeRemoteMigrations({
      environment: 'staging',
      databases: [{ binding: 'DATABASE', name: 'main' }],
      runner,
    });

    const preCountIndex = runner.commands.findIndex((command) => command.includes('COUNT(*)'));
    const migrationIndex = runner.commands.findIndex((command) =>
      command.includes('migrations apply')
    );
    const postCountIndex = runner.commands.findLastIndex((command) => command.includes('COUNT(*)'));

    expect(preCountIndex).toBeGreaterThanOrEqual(0);
    expect(migrationIndex).toBeGreaterThan(preCountIndex);
    expect(postCountIndex).toBeGreaterThan(migrationIndex);
  });
});
