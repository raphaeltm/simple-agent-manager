import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  bootstrapInstallation,
  bootstrapUsers,
  type D1Like,
  findDatabaseIdByName,
  installationDatabaseName,
} from '../deploy/bootstrap-staging-installation';
import { resolveInstallationZone } from '../deploy/resolve-installation-zone.mjs';
import {
  credentialEnvironmentFor,
  resolveInstallation,
  SECONDARY_CREDENTIAL_ENVIRONMENTS,
  SECONDARY_INSTALLATIONS,
  workflowTargetFor,
} from '../deploy/staging-installations.mjs';
import { resolveResourceNames } from '../deploy/workflow-resource-names.mjs';

const MIGRATIONS_DIR = new URL('../../apps/api/src/db/migrations/', import.meta.url);

/** A database built from the real D1 migration chain, so every column and index is production's. */
function migratedDatabase(): { db: DatabaseSync; d1: D1Like } {
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(new URL(file, MIGRATIONS_DIR), 'utf8'));
  }
  const d1: D1Like = {
    all: async <T>(sql: string, params: unknown[] = []) =>
      db.prepare(sql).all(...(params as never[])) as T[],
    run: async (sql: string, params: unknown[] = []) => {
      db.prepare(sql).run(...(params as never[]));
    },
  };
  return { db, d1 };
}

const PRIMARY = { baseDomain: 'sammy.party', prefix: 'sam', stack: 'staging' };

describe('resolveInstallation', () => {
  it('passes the environment through as its own primary installation', () => {
    expect(
      resolveInstallation({ environment: 'staging', installation: '', primary: PRIMARY })
    ).toEqual({
      installation: 'staging',
      secondary: false,
    });
    expect(
      resolveInstallation({
        environment: 'production',
        installation: 'production',
        primary: PRIMARY,
      })
    ).toMatchObject({ secondary: false });
  });

  it('resolves the registered second staging with the staging credentials', () => {
    const result = resolveInstallation({
      environment: 'staging',
      installation: 'staging2',
      primary: PRIMARY,
    });
    expect(result).toMatchObject({
      installation: 'staging2',
      secondary: true,
      entry: { baseDomain: 'sammy2.party', resourcePrefix: 'sam2', stack: 'staging2' },
    });
  });

  it.each([
    ['production credentials', 'production', 'staging2'],
    ['production alias as environment', 'prod', 'staging2'],
    ['production-like installation name', 'staging', 'prod2'],
    ['unregistered installation', 'staging', 'staging9'],
    ['wrong credential environment', 'development', 'staging2'],
    ['uppercase name', 'staging', 'Staging2'],
    ['injection attempt', 'staging', 'staging2\nname=x'],
  ])('refuses %s', (_label, environment, installation) => {
    expect(() => resolveInstallation({ environment, installation, primary: PRIMARY })).toThrow();
  });

  it.each([
    ['domain', { ...PRIMARY, baseDomain: 'SAMMY2.party' }],
    ['prefix', { ...PRIMARY, prefix: 'sam2' }],
    ['stack', { ...PRIMARY, stack: 'staging2' }],
  ])('refuses a secondary that would reuse the primary %s', (_label, primary) => {
    expect(() =>
      resolveInstallation({ environment: 'staging', installation: 'staging2', primary })
    ).toThrow(/reuse the primary/);
  });

  it('registers no installation that could reach production', () => {
    const domains = new Set<string>();
    expect(SECONDARY_CREDENTIAL_ENVIRONMENTS).toEqual(['staging']);
    for (const [name, entry] of Object.entries(SECONDARY_INSTALLATIONS)) {
      expect(SECONDARY_CREDENTIAL_ENVIRONMENTS).toContain(entry.credentialEnvironment);
      for (const value of [name, entry.credentialEnvironment, entry.stack, entry.resourcePrefix]) {
        expect(value).not.toMatch(/prod/i);
      }
      expect(domains.has(entry.baseDomain)).toBe(false);
      domains.add(entry.baseDomain);
    }
    expect(domains.size).toBeGreaterThan(0);
  });
});

describe('resolveResourceNames with an installation', () => {
  const stagingEnv = {
    DEPLOY_ENVIRONMENT: 'staging',
    RESOURCE_PREFIX: 'sam',
    BASE_DOMAIN: 'sammy.party',
  };

  it('keeps the primary staging names unchanged', () => {
    const names = resolveResourceNames(stagingEnv, 'deploy');
    expect(names).toMatchObject({
      environment: 'staging',
      installation: 'staging',
      credential_environment: 'staging',
      secondary: 'false',
      stack: 'staging',
      api_worker: 'sam-api-staging',
      pulumi_state_bucket: 'sam-pulumi-state',
    });
    expect(names).not.toHaveProperty('zone_name');
  });

  it('gives staging2 its own names and the primary state bucket', () => {
    const names = resolveResourceNames({ ...stagingEnv, INSTALLATION: 'staging2' }, 'deploy');
    expect(names).toMatchObject({
      environment: 'staging2',
      installation: 'staging2',
      credential_environment: 'staging',
      secondary: 'true',
      stack: 'staging2',
      prefix: 'sam2',
      base_domain: 'sammy2.party',
      zone_name: 'sammy2.party',
      api_worker: 'sam2-api-staging2',
      tail_worker: 'sam2-tail-worker-staging2',
      web_pages_project: 'sam2-web-staging2',
      ai_gateway: 'sam2',
      analytics_dataset: 'sam2_analytics',
      assets_bucket: 'sam2-staging2-assets',
      pulumi_state_bucket: 'sam-pulumi-state',
    });
    for (const value of Object.values(names)) {
      expect(value).not.toMatch(/^sam-.*staging$/);
    }
  });

  it('refuses staging2 when the job runs with production credentials', () => {
    expect(() =>
      resolveResourceNames(
        {
          DEPLOY_ENVIRONMENT: 'production',
          BASE_DOMAIN: 'simple-agent-manager.org',
          INSTALLATION: 'staging2',
        },
        'teardown'
      )
    ).toThrow(/production/);
  });
});

describe('bootstrapInstallation on the real migration chain', () => {
  let target: ReturnType<typeof migratedDatabase>;
  const logs: string[] = [];

  function run(overrides: Partial<Parameters<typeof bootstrapInstallation>[0]> = {}) {
    return bootstrapInstallation({
      installation: 'staging2',
      environment: 'staging',
      baseDomain: 'sammy2.party',
      target: target.d1,
      now: new Date('2026-11-15T20:00:00.000Z'),
      log: (message) => logs.push(message),
      ...overrides,
    });
  }

  function count(db: DatabaseSync, table: string): number {
    return (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  }

  beforeEach(() => {
    target = migratedDatabase();
    logs.length = 0;
  });

  it('seeds the two test users, opts them into the SAM AI proxy, and closes setup', async () => {
    const report = await run();

    expect(report).toEqual({
      users: ['staging2-agent-admin', 'staging2-agent-user'],
      proxyAgents: ['claude-code'],
    });
    const users = target.db
      .prepare(`SELECT id, email, role, status FROM users WHERE status != 'system' ORDER BY id`)
      .all();
    expect(users).toEqual([
      {
        id: 'staging2-agent-admin',
        email: 'agent-admin@sammy2.party',
        role: 'superadmin',
        status: 'active',
      },
      {
        id: 'staging2-agent-user',
        email: 'agent-user@sammy2.party',
        role: 'user',
        status: 'active',
      },
    ]);
    // The query isSetupCompleted() uses to close first-run setup.
    const owner = target.db
      .prepare(
        `SELECT id FROM users WHERE role = 'superadmin' AND status = 'active' AND id != 'system_anonymous_trials' LIMIT 1`
      )
      .get();
    expect(owner).toEqual({ id: 'staging2-agent-admin' });
    expect(
      target.db
        .prepare(`SELECT user_id, agent_type, provider_mode FROM agent_settings ORDER BY user_id`)
        .all()
    ).toEqual([
      { user_id: 'staging2-agent-admin', agent_type: 'claude-code', provider_mode: 'sam' },
      { user_id: 'staging2-agent-user', agent_type: 'claude-code', provider_mode: 'sam' },
    ]);
  });

  it('writes no credential, token or secret-bearing row', async () => {
    await run();
    for (const table of ['platform_credentials', 'credentials', 'smoke_test_tokens']) {
      expect(count(target.db, table)).toBe(0);
    }
  });

  it('is idempotent and leaves an admin change alone', async () => {
    await run();
    target.db.prepare(`UPDATE users SET role = 'user' WHERE id = 'staging2-agent-admin'`).run();
    target.db
      .prepare(
        `UPDATE agent_settings SET provider_mode = 'user-api-key' WHERE user_id = 'staging2-agent-user'`
      )
      .run();
    await run();
    expect(
      target.db.prepare(`SELECT role FROM users WHERE id = 'staging2-agent-admin'`).get()
    ).toEqual({ role: 'user' });
    expect(
      target.db
        .prepare(`SELECT provider_mode FROM agent_settings WHERE user_id = 'staging2-agent-user'`)
        .get()
    ).toEqual({ provider_mode: 'user-api-key' });
    expect(count(target.db, 'agent_settings')).toBe(2);
  });

  it.each([
    ['production environment', { environment: 'production' }],
    ['production-like installation', { installation: 'prod' }],
    ['the primary staging itself', { installation: 'staging' }],
    ['an unregistered installation', { installation: 'staging9' }],
    ['a domain other than the registered one', { baseDomain: 'simple-agent-manager.org' }],
    ['another environment', { environment: 'development' }],
  ])('refuses %s before writing anything', async (_label, overrides) => {
    await expect(run(overrides)).rejects.toThrow();
    expect(count(target.db, 'users')).toBe(1); // the migration-seeded system user only
    expect(count(target.db, 'agent_settings')).toBe(0);
  });

  it('names the users an agent sign-in trust can allow', () => {
    expect(bootstrapUsers('staging2', 'sammy2.party').map((u) => u.id)).toEqual([
      'staging2-agent-admin',
      'staging2-agent-user',
    ]);
  });
});

describe('findDatabaseIdByName', () => {
  function fakeFetch(status: number, body: unknown): typeof fetch {
    return (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
  }
  const lookup = (fetchImpl: typeof fetch) =>
    findDatabaseIdByName({ accountId: 'a', apiToken: 't', name: 'sam2-staging2', fetchImpl });

  it('names the registered database and returns the exact match only', async () => {
    expect(installationDatabaseName('staging2')).toBe('sam2-staging2');
    await expect(
      lookup(
        fakeFetch(200, {
          success: true,
          result: [
            { uuid: 'other', name: 'sam2-staging2-old' },
            { uuid: 'db-1', name: 'sam2-staging2' },
          ],
        })
      )
    ).resolves.toBe('db-1');
  });

  it.each([
    ['no database', { success: true, result: [] }, 200],
    [
      'two databases',
      {
        success: true,
        result: [
          { uuid: '1', name: 'sam2-staging2' },
          { uuid: '2', name: 'sam2-staging2' },
        ],
      },
      200,
    ],
    ['an API error', { success: false, result: [] }, 403],
  ])('fails closed on %s', async (_label, body, status) => {
    await expect(lookup(fakeFetch(status, body))).rejects.toThrow();
  });
});

describe('credentialEnvironmentFor', () => {
  it('maps staging2 to the staging credentials and leaves primaries alone', () => {
    expect(credentialEnvironmentFor('staging2')).toBe('staging');
    expect(credentialEnvironmentFor('staging')).toBe('staging');
    expect(credentialEnvironmentFor('production')).toBe('production');
  });

  it.each(['', 'Staging2', 'staging2\nx=y', '../staging'])('rejects %j', (value) => {
    expect(() => credentialEnvironmentFor(value)).toThrow();
  });
});

describe('workflowTargetFor (deploy-staging.yml)', () => {
  it('maps staging2 to the staging credentials and its own domain', () => {
    expect(workflowTargetFor('staging2', 'sammy.party')).toEqual({
      credential_environment: 'staging',
      installation: 'staging2',
      base_domain: 'sammy2.party',
    });
  });

  it('leaves the primary on its own environment and domain', () => {
    expect(workflowTargetFor('staging', 'sammy.party')).toEqual({
      credential_environment: 'staging',
      installation: '',
      base_domain: 'sammy.party',
    });
  });

  it.each(['production', 'prod', 'Production', 'preprod', 'live', 'prd', 'staging9', ''])(
    'refuses %j (allowlist, not deny-list)',
    (name) => {
      expect(() => workflowTargetFor(name, 'example.org')).toThrow(/staging workflows target only/);
    }
  );

  it('refuses a primary domain that could inject an output line', () => {
    expect(() => workflowTargetFor('staging', 'sammy.party\nbase_domain=evil')).toThrow(
      /valid domain/
    );
  });

  it.each(['production', 'prod'])('refuses %s', (name) => {
    expect(() => workflowTargetFor(name, 'example.org')).toThrow();
  });

  it('needs a domain for a primary', () => {
    expect(() => workflowTargetFor('staging', undefined)).toThrow(/valid domain/);
  });
});

describe('deploy-staging.yml smoke-token probe', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/deploy-staging.yml', import.meta.url),
    'utf8'
  );
  const probe =
    workflow.match(
      / {6}- name: Check smoke token on a secondary installation\n[\s\S]*?(?=\n {6}- name:)/
    )?.[0] ?? '';

  it('runs only for a secondary installation, never the primary', () => {
    expect(probe).not.toBe('');
    // workflowTargetFor gives the primary an empty installation and a secondary its name.
    expect(workflowTargetFor('staging', 'sammy.party').installation).toBe('');
    expect(workflowTargetFor('staging2', 'sammy.party').installation).toBe('staging2');
    expect(probe).toContain("needs.lease.outputs.installation != ''");
    expect(probe).not.toContain('needs.lease.outputs.credential_environment');
  });

  it('skips only on a refusal and never prints the token', () => {
    expect(probe).toContain('if [ "$status" = "401" ]; then');
    // Rule 83: the consumer reads each secret straight from its own environment and prints only
    // the HTTP status; neither value is formatted, piped or passed as an argument by the shell.
    expect(probe).toContain('process.env.SMOKE_TEST_TOKEN');
    expect(probe).toContain('process.env.DEPLOY_CHECK_HEADER_VALUE');
    expect(probe).toContain('process.stdout.write(String(res.status))');
    // A redirect would carry the header and the token body to another origin.
    expect(probe).toContain('redirect: "error"');
    expect(probe).not.toMatch(/echo[^\n]*SMOKE_TEST_TOKEN/);
    expect(probe).not.toMatch(/\$\{?DEPLOY_CHECK_HEADER_VALUE/);
    expect(probe).not.toMatch(/\$\{?SMOKE_TEST_TOKEN/);
  });
});

describe('deploy-staging.yml deploy-check secret scope', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/deploy-staging.yml', import.meta.url),
    'utf8'
  );
  const job = workflow.match(/\n {2}smoke-tests:\n[\s\S]*?(?=\n {2}[a-z][\w-]*:\n)/)?.[0] ?? '';
  const jobEnv = job.match(/\n {4}env:\n[\s\S]*?(?=\n {4}steps:)/)?.[0] ?? '';

  it('exposes the bypass secret only to the steps that send requests', () => {
    expect(job).not.toBe('');
    expect(jobEnv).not.toBe('');
    expect(jobEnv).not.toContain('DEPLOY_CHECK_HEADER_VALUE');
    const scopedSteps = job.match(/DEPLOY_CHECK_HEADER_VALUE: \$\{\{ secrets\./g) ?? [];
    // Token probe, smoke tests, performance audit, signed GitHub trigger sender.
    expect(scopedSteps).toHaveLength(4);
  });
});

describe('deploy-reusable.yml health check', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/deploy-reusable.yml', import.meta.url),
    'utf8'
  );
  const step =
    workflow.match(/ {6}- name: Health Check\n[\s\S]*?(?=\n {6}- name:|\n {6}#)/)?.[0] ?? '';

  it('sends the deploy-check header without the shell touching the secret', () => {
    expect(step).not.toBe('');
    expect(step).toContain('DEPLOY_CHECK_HEADER_VALUE: ${{ secrets.DEPLOY_CHECK_HEADER_VALUE }}');
    expect(step).toContain('process.env.DEPLOY_CHECK_HEADER_VALUE');
    expect(step).toContain('redirect: "error"');
    expect(step).not.toMatch(/\$\{?DEPLOY_CHECK_HEADER_VALUE/);
    expect(step).not.toMatch(/echo[^\n]*DEPLOY_CHECK_HEADER_VALUE/);
  });
});

describe('deploy-reusable.yml health check probe (run as the workflow runs it)', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/deploy-reusable.yml', import.meta.url),
    'utf8'
  );
  const step =
    workflow.match(/ {6}- name: Health Check\n[\s\S]*?(?=\n {6}- name:|\n {6}#)/)?.[0] ?? '';
  // The single-quoted `node -e` program inside health_body(), exactly as the shell passes it.
  const program = step.match(/node -e '\n([\s\S]*?)\n {12}'\n/)?.[1] ?? '';
  const SECRET = 'deploy-check-secret-value-0123456789';

  async function serve(status: number, headers: OutgoingHttpHeaders, body = '') {
    const seen: IncomingHttpHeaders[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(status, headers);
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
      url,
      seen,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  function probe(apiUrl: string, secret?: string) {
    // The step validates and exports the deadline before calling the program.
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      API_URL: apiUrl,
      DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: '15000',
    };
    if (secret) env.DEPLOY_CHECK_HEADER_VALUE = secret;
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, ['-e', program], { env }, (error, stdout, stderr) => {
        resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr });
      });
    });
  }

  it('extracts the program', () => {
    expect(program).toContain('process.env.DEPLOY_CHECK_HEADER_VALUE');
    expect(program).not.toContain("'");
  });

  it('logs the status and Cloudflare mitigation of a blocked request, never the secret', async () => {
    const api = await serve(403, { 'cf-mitigated': 'challenge' }, '<html>challenge</html>');
    try {
      const result = await probe(api.url, SECRET);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('HTTP 403 (cf-mitigated: challenge)');
      expect(api.seen[0]?.['x-sam-deploy-check']).toBe(SECRET);
    } finally {
      await api.close();
    }
  });

  it('reduces a hostile cf-mitigated value to a short token', async () => {
    const api = await serve(403, { 'cf-mitigated': 'challenge ::add-mask::x	"<b>' });
    try {
      expect((await probe(api.url, SECRET)).stderr).toBe(
        'HTTP 403 (cf-mitigated: challengeadd-maskxb)'
      );
    } finally {
      await api.close();
    }
  });

  it('echoes an unexpected 2xx status as one sanitised line', async () => {
    const api = await serve(200, {}, JSON.stringify({ status: 'x\n::add-mask::secret' }));
    const script = step
      .match(/run: \|\n([\s\S]*?)\n {8}env:/)?.[1]
      ?.split('\n')
      .map((line) => line.slice(10))
      .join('\n')
      .replace('{1..30}', '{1..1}')
      .replace(/sleep 10/g, 'true');
    expect(script).toBeTruthy();
    try {
      const result = await new Promise<{ stdout: string }>((resolve) => {
        execFile(
          'bash',
          ['-c', script ?? ''],
          { env: { PATH: process.env.PATH, API_URL: api.url } },
          (_error, stdout) => resolve({ stdout })
        );
      });
      const lines = result.stdout.trim().split('\n');
      expect(lines).toContain("Waiting for API... (1/30): HTTP 2xx, status 'xadd-masksecret'");
      expect(lines.some((line) => line.trimStart().startsWith('::'))).toBe(false);
    } finally {
      await api.close();
    }
  });

  it('logs a plain non-2xx status', async () => {
    const api = await serve(503, {});
    try {
      expect((await probe(api.url, SECRET)).stderr).toBe('HTTP 503');
    } finally {
      await api.close();
    }
  });

  it('prints the /health body on success, and sends no header without the secret', async () => {
    const api = await serve(200, { 'content-type': 'application/json' }, '{"status":"healthy"}');
    try {
      const result = await probe(api.url);
      expect(result).toEqual({ code: 0, stdout: '{"status":"healthy"}', stderr: '' });
      expect(api.seen[0]).not.toHaveProperty('x-sam-deploy-check');
    } finally {
      await api.close();
    }
  });

  it('refuses a redirect and says so', async () => {
    const target = await serve(200, {}, '{"status":"healthy"}');
    const api = await serve(302, { location: `${target.url}/health` });
    try {
      const result = await probe(api.url, SECRET);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe('redirect refused');
      expect(target.seen).toHaveLength(0);
    } finally {
      await api.close();
      await target.close();
    }
  });

  it('names a network failure by error class and code', async () => {
    const closed = await serve(200, {});
    await closed.close();
    const result = await probe(closed.url, SECRET);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe('TypeError ECONNREFUSED');
    expect(result.stderr).not.toContain(SECRET);
  });
});

/** A step's `run: |` script, unindented, as the runner's bash receives it. */
function stepScript(step: string): string {
  return (
    step
      .match(/run: \|\n([\s\S]*?)\n {8}env:/)?.[1]
      ?.split('\n')
      .map((line) => line.slice(10))
      .join('\n') ?? ''
  );
}

function runBash(script: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number; stdout: string; stderr: string; ms: number }>((resolve) => {
    const started = Date.now();
    execFile(
      'bash',
      ['-e', '-c', script],
      { env: { PATH: process.env.PATH, ...env } },
      (error, stdout, stderr) =>
        resolve({
          code: error ? Number(error.code ?? 1) : 0,
          stdout,
          stderr,
          ms: Date.now() - started,
        })
    );
  });
}

/** A server that records each request and answers only after `delayMs` (never, when Infinity). */
async function slowServer(status: number, body: string, delayMs: number) {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests += 1;
    if (delayMs === Infinity) return;
    setTimeout(() => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body);
    }, delayMs);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// Codex P2 on #3014: the request deadlines are optional GitHub Environment variables, validated
// before any request, with the previous literals as defaults.
const INVALID_DEADLINES = ['abc', '0', '999', '015000', '1e4', '15000 ', '-1', '9999999'];

describe('deploy-reusable.yml health check deadline (DEPLOY_HEALTH_REQUEST_TIMEOUT_MS)', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/deploy-reusable.yml', import.meta.url),
    'utf8'
  );
  const step =
    workflow.match(/ {6}- name: Health Check\n[\s\S]*?(?=\n {6}- name:|\n {6}#)/)?.[0] ?? '';
  // One attempt, no sleeps: the loop is otherwise the workflow's own.
  const script = stepScript(step)
    .replace('{1..30}', '{1..1}')
    .replace(/sleep 10/g, 'true');

  it('reads the deadline from the environment variable, defaulting to 15 s', () => {
    expect(step).toContain(
      'DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: ${{ vars.DEPLOY_HEALTH_REQUEST_TIMEOUT_MS }}'
    );
    expect(script).toContain(
      'DEPLOY_HEALTH_REQUEST_TIMEOUT_MS="${DEPLOY_HEALTH_REQUEST_TIMEOUT_MS:-15000}"'
    );
    expect(step).not.toMatch(/AbortSignal\.timeout\(\d/);
  });

  it.each([...INVALID_DEADLINES, '100001', '999999'])(
    'fails once, before any request, on %j',
    async (value) => {
      const api = await slowServer(200, '{"status":"healthy"}', 0);
      try {
        const result = await runBash(script, {
          API_URL: api.url,
          DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: value,
        });
        expect(result.code).toBe(1);
        expect(result.stdout).toContain(
          '::error::DEPLOY_HEALTH_REQUEST_TIMEOUT_MS must be whole milliseconds from 1000 to 100000'
        );
        expect(result.stdout).not.toContain('Waiting for API...');
        expect(api.requests()).toBe(0);
      } finally {
        await api.close();
      }
    }
  );

  it.each(['1000', '100000'])('accepts the bound %s', async (value) => {
    const api = await slowServer(200, '{"status":"healthy"}', 0);
    try {
      const result = await runBash(script, {
        API_URL: api.url,
        DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: value,
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('API is healthy');
    } finally {
      await api.close();
    }
  });

  it('aborts a request at the configured deadline and names the timeout', async () => {
    const api = await slowServer(200, '{"status":"healthy"}', Infinity);
    try {
      const result = await runBash(script, {
        API_URL: api.url,
        DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: '1000',
      });
      expect(result.stdout).toContain('Waiting for API... (1/30): TimeoutError');
      expect(result.ms).toBeLessThan(8000);
      expect(api.requests()).toBe(1);
    } finally {
      await api.close();
    }
  });

  it('waits past a shorter deadline when the variable is unset', async () => {
    const api = await slowServer(200, '{"status":"healthy"}', 1500);
    try {
      const result = await runBash(script, { API_URL: api.url });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('API is healthy');
      // Control: the same slow response with a 1 s deadline times out.
      const short = await runBash(script, {
        API_URL: api.url,
        DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: '1000',
      });
      expect(short.stdout).toContain('TimeoutError');
    } finally {
      await api.close();
    }
  });
});

describe('deploy-staging.yml smoke-token check deadline (SMOKE_TOKEN_CHECK_TIMEOUT_MS)', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/deploy-staging.yml', import.meta.url),
    'utf8'
  );
  const step =
    workflow.match(
      / {6}- name: Check smoke token on a secondary installation\n[\s\S]*?(?=\n {6}- name:)/
    )?.[0] ?? '';
  const script = stepScript(step);

  function env(apiUrl: string, deadline?: string): NodeJS.ProcessEnv {
    return {
      SMOKE_TEST_API_URL: apiUrl,
      SMOKE_TEST_TOKEN: 'smoke-token',
      INSTALLATION: 'staging2',
      GITHUB_OUTPUT: '/dev/null',
      ...(deadline === undefined ? {} : { SMOKE_TOKEN_CHECK_TIMEOUT_MS: deadline }),
    };
  }

  it('reads the deadline from the environment variable, defaulting to 30 s', () => {
    expect(step).toContain(
      'SMOKE_TOKEN_CHECK_TIMEOUT_MS: ${{ vars.SMOKE_TOKEN_CHECK_TIMEOUT_MS }}'
    );
    expect(script).toContain(
      'SMOKE_TOKEN_CHECK_TIMEOUT_MS="${SMOKE_TOKEN_CHECK_TIMEOUT_MS:-30000}"'
    );
    expect(step).not.toMatch(/AbortSignal\.timeout\(\d/);
  });

  it.each([...INVALID_DEADLINES, '90001', '100000'])(
    'fails before any request on %j',
    async (value) => {
      const api = await slowServer(401, '{}', 0);
      try {
        const result = await runBash(script, env(api.url, value));
        expect(result.code).toBe(1);
        expect(result.stdout).toContain(
          '::error::SMOKE_TOKEN_CHECK_TIMEOUT_MS must be whole milliseconds from 1000 to 90000'
        );
        expect(api.requests()).toBe(0);
      } finally {
        await api.close();
      }
    }
  );

  it.each(['1000', '90000'])('accepts the bound %s', async (value) => {
    const api = await slowServer(401, '{}', 0);
    try {
      const result = await runBash(script, env(api.url, value));
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('The smoke token is not registered on staging2');
    } finally {
      await api.close();
    }
  });

  it('aborts at the configured deadline and still runs the tests', async () => {
    const api = await slowServer(401, '{}', Infinity);
    try {
      const result = await runBash(script, env(api.url, '1000'));
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('Smoke token check on staging2: HTTP request failed');
      expect(result.ms).toBeLessThan(8000);
    } finally {
      await api.close();
    }
  });

  it('waits past a shorter deadline when the variable is unset', async () => {
    const api = await slowServer(401, '{}', 1500);
    try {
      const result = await runBash(script, env(api.url));
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('The smoke token is not registered on staging2');
      const short = await runBash(script, env(api.url, '1000'));
      expect(short.stdout).toContain('HTTP request failed');
    } finally {
      await api.close();
    }
  });
});

describe('resolveInstallationZone', () => {
  const accountId = 'acct';
  function fakeCloudflare(zones: unknown[], subdomain: unknown = { subdomain: 'account-sub' }) {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      const result = url.includes('/workers/subdomain') ? subdomain : zones;
      return new Response(JSON.stringify({ success: true, result }), { status: 200 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it('returns the one active zone with that exact name in this account', async () => {
    const { fetchImpl, calls } = fakeCloudflare([
      { id: 'z-other', name: 'sammy2.party.example', status: 'active', account: { id: accountId } },
      { id: 'z1', name: 'sammy2.party', status: 'active', account: { id: accountId } },
    ]);
    await expect(
      resolveInstallationZone({
        zoneName: 'sammy2.party',
        accountId,
        token: 't',
        withWorkersSubdomain: true,
        fetchImpl,
      })
    ).resolves.toEqual({ zone_id: 'z1', workers_dev_subdomain: 'account-sub' });
    expect(calls[0]).toContain('name=sammy2.party');
    expect(calls.every((url) => !url.includes('method=PUT'))).toBe(true);
  });

  it.each([
    ['no zone', []],
    [
      'a zone in another account',
      [{ id: 'z', name: 'sammy2.party', status: 'active', account: { id: 'x' } }],
    ],
    [
      'a pending zone',
      [{ id: 'z', name: 'sammy2.party', status: 'pending', account: { id: accountId } }],
    ],
    [
      'two zones',
      [
        { id: 'a', name: 'sammy2.party', status: 'active', account: { id: accountId } },
        { id: 'b', name: 'sammy2.party', status: 'active', account: { id: accountId } },
      ],
    ],
  ])('fails closed on %s', async (_label, zones) => {
    const { fetchImpl } = fakeCloudflare(zones);
    await expect(
      resolveInstallationZone({ zoneName: 'sammy2.party', accountId, token: 't', fetchImpl })
    ).rejects.toThrow();
  });

  it('fails when the account has no workers.dev subdomain to share', async () => {
    const { fetchImpl } = fakeCloudflare(
      [{ id: 'z1', name: 'sammy2.party', status: 'active', account: { id: accountId } }],
      { subdomain: '' }
    );
    await expect(
      resolveInstallationZone({
        zoneName: 'sammy2.party',
        accountId,
        token: 't',
        withWorkersSubdomain: true,
        fetchImpl,
      })
    ).rejects.toThrow(/workers.dev/);
  });
});

describe('deploy-reusable.yml secondary installation wiring', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/deploy-reusable.yml', import.meta.url),
    'utf8'
  );
  const step = (name: string) =>
    workflow.match(
      new RegExp(String.raw`      - name: ${name}\n[\s\S]*?(?=\n      - name:|\n      # [A-Z=]|$)`)
    )?.[0] ?? '';

  it('never writes the account-wide workers.dev subdomain for a secondary installation', () => {
    expect(step('Ensure workers.dev Subdomain')).toContain(
      "steps.deploy_resources.outputs.secondary != 'true'"
    );
    expect(step('Resolve Installation Zone')).toContain(
      'node scripts/deploy/resolve-installation-zone.mjs --workers-subdomain'
    );
    expect(step('Set Pulumi Configuration')).toContain(
      'pulumi config set workersDevSubdomain "$WORKERS_DEV_SUBDOMAIN"'
    );
  });

  it('never falls back to the primary zone when the lookup produced nothing', () => {
    const zoneLines = workflow.match(/^ {10}CF_ZONE_ID: .*/gm) ?? [];
    expect(zoneLines.length).toBeGreaterThanOrEqual(3);
    for (const line of zoneLines) {
      expect(line.trim()).toBe(
        "CF_ZONE_ID: ${{ steps.deploy_resources.outputs.secondary == 'true' && (steps.installation_zone.outputs.zone_id || 'unresolved-zone') || secrets.CF_ZONE_ID }}"
      );
    }
  });

  it('does not hand the primary installation identity-bound secrets to a secondary one', () => {
    const configure = step('Configure Worker Secrets');
    for (const name of [
      'GH_CLIENT_ID',
      'GH_APP_PRIVATE_KEY',
      'GH_WEBHOOK_SECRET',
      'GOOGLE_LOGIN_CLIENT_SECRET',
    ]) {
      expect(configure).toContain(
        `${name}: \${{ steps.deploy_resources.outputs.secondary != 'true' && secrets.${name} || '' }}`
      );
    }
    // Installation keys reach no installation through CI: each one's keys live only in its Worker.
    for (const name of [
      'ENCRYPTION_KEY',
      'JWT_PRIVATE_KEY',
      'BETTER_AUTH_SECRET',
      'CREDENTIAL_ENCRYPTION_KEY',
      'DEPLOY_SIGNING_PRIVATE_KEY',
      'VAPID_PRIVATE_KEY',
    ])
      expect(configure).not.toContain(`secrets.${name} `);
    // The primary's trust never reaches a secondary, and an unset secondary trust leaves the
    // Worker secret alone instead of deleting it.
    expect(configure).toContain(
      "AGENT_SIGN_IN_TRUST: ${{ steps.deploy_resources.outputs.secondary != 'true' && secrets.AGENT_SIGN_IN_TRUST || '' }}"
    );
    expect(configure).toContain(
      "AGENT_SIGN_IN_TRUST_KEEP_WHEN_UNSET: ${{ steps.deploy_resources.outputs.secondary == 'true' && 'true' || '' }}"
    );
    // A secondary's own trust is passed straight in and written in the same bulk deployment.
    expect(configure).toContain(
      "SECONDARY_AGENT_SIGN_IN_TRUST: ${{ steps.deploy_resources.outputs.secondary == 'true' && steps.deploy_resources.outputs.installation == 'staging2' && secrets.AGENT_SIGN_IN_TRUST_STAGING2 || '' }}"
    );
    expect(workflow).not.toContain('wrangler secret put');
    expect(workflow).not.toMatch(/derive-trust|agent-sign-in-trust\.json/);
  });

  it('bootstraps secondary installations only and never production', () => {
    const bootstrap = step('Bootstrap Secondary Installation');
    expect(bootstrap).toContain("steps.deploy_resources.outputs.secondary == 'true'");
    expect(bootstrap).toContain("inputs.environment != 'production'");
    expect(bootstrap).toContain('run: pnpm tsx scripts/deploy/bootstrap-staging-installation.ts');
  });

  it('hands the bootstrap no key, token or Pulumi state (policy 795e72a6)', () => {
    const bootstrap = step('Bootstrap Secondary Installation');
    expect(bootstrap).not.toBe('');
    const secrets = [...bootstrap.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]).sort();
    expect(secrets).toEqual(['CF_ACCOUNT_ID', 'CF_API_TOKEN']);
    expect(bootstrap).not.toMatch(/pulumi|ENCRYPTION_KEY|SMOKE_TEST_TOKEN|AGENT_SIGN_IN_TRUST/);
  });
});
