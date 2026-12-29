import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import { d1ErrorCategory } from '../../src/lib/d1-error-code';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { handleGitHubWebhook } from '../../src/routes/github-webhook';
import { invalidateAdminSettings } from '../../src/services/admin-settings';
import { resolvePlatformConfig } from '../../src/services/platform-config';
import * as projectDataService from '../../src/services/project-data';
import { seedInstallation, seedProject, seedUser } from './helpers/seed-d1';

const SECRET = 'synthetic-webhook-test-secret';
const nativeFailure = () => new Error('D1_ERROR: Network connection lost.');
// Production form (2026-12-15): the native driver's result stream dropped mid-response.
const RPC_DISCONNECT = 'ReadableStream received over RPC disconnected prematurely.';
const rpcDisconnect = () => new Error(`D1_ERROR: ${RPC_DISCONNECT}`);
// Native transport interruptions with an unknown outcome; every one must take the same recovery.
const TRANSIENT_FORMS = [
  { form: 'lost connection', error: nativeFailure },
  { form: 'RPC stream disconnect', error: rpcDisconnect },
];

// Keep real D1 SQL, transactions and DO admission; inject only the storage transport failure.
function failingD1(
  database: D1Database,
  fault: {
    sql: string;
    remaining: number;
    afterCommit?: boolean;
    error?: () => Error;
    onFailure?: () => void;
    stall?: boolean;
    wait?: Promise<void>;
    succeed?: boolean;
    onComplete?: () => void;
  }
) {
  let failures = 0;
  let roundTrips = 0;
  let intakeRoundTrips = 0;
  const prepare = (sql: string): D1PreparedStatement => {
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(statement, {
        get(target, property) {
          if (property === 'bind') return (...args: unknown[]) => wrap(target.bind(...args));
          const value = Reflect.get(target, property);
          if (typeof value !== 'function') return value;
          return async (...args: unknown[]) => {
            roundTrips++;
            const fail = sql.toLowerCase().includes(fault.sql.toLowerCase()) && fault.remaining > 0;
            if (fail) {
              fault.remaining--;
              failures++;
              fault.onFailure?.();
              if (fault.wait) await fault.wait;
              if (fault.stall) return new Promise(() => {});
            }
            if (fail && !fault.afterCommit && !fault.succeed)
              throw (fault.error ?? nativeFailure)();
            const result = await value.apply(target, args);
            if (fail) fault.onComplete?.();
            if (sql.includes('INSERT OR IGNORE INTO github_trigger_inbox'))
              intakeRoundTrips = roundTrips;
            if (fail && !fault.succeed) throw (fault.error ?? nativeFailure)();
            return result;
          };
        },
      });
    return wrap(database.prepare(sql));
  };
  return {
    database: new Proxy(database, {
      get(target, property) {
        if (property === 'prepare') return prepare;
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    failures: () => failures,
    roundTrips: () => roundTrips,
    intakeRoundTrips: () => intakeRoundTrips,
  };
}

async function fixture() {
  const id = crypto.randomUUID();
  const userId = `wh-user-${id}`;
  const installationId = `wh-installation-${id}`;
  const projectId = `wh-project-${id}`;
  const repository = `retry-test/${id}`;
  await seedUser(userId);
  await seedInstallation(installationId, userId);
  await seedProject(projectId, userId, installationId, { repository });
  const testEnv = {
    ...env,
    GITHUB_WEBHOOK_SECRET: SECRET,
    GITHUB_TRIGGERS_ENABLED: 'true',
  } as unknown as Env;
  return { testEnv, projectId, repository };
}

function payload(repository: string) {
  return {
    action: 'opened',
    repository: { full_name: repository },
    pull_request: {
      number: 7,
      html_url: `https://github.com/${repository}/pull/7`,
      title: 'Retry fixture',
      state: 'open',
      head: { ref: 'topic', sha: 'a'.repeat(40) },
      base: { ref: 'main' },
      user: { login: 'test' },
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:01:00Z',
    },
  };
}

async function deliver(
  testEnv: Env,
  body: unknown,
  deliveryId = crypto.randomUUID(),
  event = 'pull_request',
  valid = true,
  beforeDrain?: () => Promise<void>
) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const digest = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw));
  const signature = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  let caught: Error | undefined;
  const app = new Hono<{ Bindings: Env }>();
  app.onError((error, c) => {
    caught = error;
    return handleAppError(error, c);
  });
  app.post('/api/github/webhook', handleGitHubWebhook);
  const context = createExecutionContext();
  const response = await app.request(
    '/api/github/webhook',
    {
      method: 'POST',
      body: raw,
      headers: {
        'x-hub-signature-256': `sha256=${valid ? signature : '0'.repeat(64)}`,
        'x-github-event': event,
        'x-github-delivery': deliveryId,
      },
    },
    testEnv,
    context
  );
  await beforeDrain?.();
  await waitOnExecutionContext(context);
  return { response, caught };
}

async function counts(projectId: string, deliveryId: string, testEnv: Env) {
  const pr = await env.DATABASE.prepare(
    'SELECT count(*) AS n FROM pull_requests WHERE project_id = ?'
  )
    .bind(projectId)
    .first('n');
  const intake = await env.DATABASE.prepare(
    'SELECT count(*) AS n FROM github_trigger_inbox WHERE id = ?'
  )
    .bind(deliveryId)
    .first('n');
  const status = await projectDataService.getProjectEventRecentStatus(testEnv, projectId);
  return { pr, intake, events: status.events.length };
}

describe('real GitHub webhook D1 recovery', () => {
  it('recovers the auto-configured trigger path with disabled config caches', async () => {
    const { testEnv, projectId, repository } = await fixture();
    delete testEnv.GITHUB_TRIGGERS_ENABLED;
    testEnv.PLATFORM_CONFIG_CACHE_MS = '0';
    const binding = failingD1(env.DATABASE, {
      sql: 'SELECT provider,credential_kind',
      remaining: 1,
      stall: true,
    });
    testEnv.DATABASE = binding.database;
    const deliveryId = crypto.randomUUID();
    expect((await deliver(testEnv, payload(repository), deliveryId)).response.status).toBe(200);
    expect(binding.failures()).toBe(1);
    expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 1, intake: 1, events: 1 });
  }, 15000);

  it('leaves a late committed intake pending for cron rather than starting processing after expiry', async () => {
    const { testEnv, projectId, repository } = await fixture();
    let release!: () => void;
    let completed!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const committed = new Promise<void>((resolve) => {
      completed = resolve;
    });
    const binding = failingD1(env.DATABASE, {
      sql: 'INSERT OR IGNORE INTO github_trigger_inbox',
      remaining: 1,
      wait,
      succeed: true,
      onComplete: completed,
    });
    testEnv.DATABASE = binding.database;
    const deliveryId = crypto.randomUUID();
    try {
      expect((await deliver(testEnv, payload(repository), deliveryId)).response.status).toBe(503);
    } finally {
      release();
    }
    await committed;
    // Let continuations run: an absence assertion sampled immediately could miss processing.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      await env.DATABASE.prepare('SELECT state FROM github_trigger_inbox WHERE id=?')
        .bind(deliveryId)
        .first('state')
    ).toBe('pending');
    expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 1, intake: 1, events: 1 });
  }, 15000);

  it("does not inherit another caller's thirty-second config flight", async () => {
    const { testEnv, repository } = await fixture();
    await env.DATABASE.prepare(
      'INSERT OR REPLACE INTO platform_settings (key,value,updated_at) VALUES (?,?,?)'
    )
      .bind('performance.configReadTimeoutMs', '30000', new Date().toISOString())
      .run();
    invalidateAdminSettings(testEnv);
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const binding = failingD1(env.DATABASE, {
      sql: 'SELECT id, encrypted_token',
      remaining: 1,
      wait,
      onFailure: started,
    });
    testEnv.DATABASE = binding.database;
    const longRead = resolvePlatformConfig(testEnv).catch(() => undefined);
    await ready;
    try {
      const before = Date.now();
      expect((await deliver(testEnv, payload(repository))).response.status).toBe(200);
      expect(Date.now() - before).toBeLessThan(5000);
    } finally {
      release();
      await longRead;
      await env.DATABASE.prepare('DELETE FROM platform_settings WHERE key=?')
        .bind('performance.configReadTimeoutMs')
        .run();
      invalidateAdminSettings(testEnv);
    }
  });

  it('honors one configured attempt for a secret credential read', async () => {
    const { testEnv, repository } = await fixture();
    await env.DATABASE.prepare(
      'INSERT OR REPLACE INTO platform_settings (key,value,updated_at) VALUES (?,?,?)'
    )
      .bind('operations.githubWebhookD1Attempts', '1', new Date().toISOString())
      .run();
    invalidateAdminSettings(testEnv);
    const binding = failingD1(env.DATABASE, {
      sql: 'SELECT provider,credential_kind',
      remaining: 9,
    });
    testEnv.DATABASE = binding.database;
    try {
      expect((await deliver(testEnv, payload(repository))).response.status).toBe(503);
      expect(binding.failures()).toBe(1);
    } finally {
      await env.DATABASE.prepare('DELETE FROM platform_settings WHERE key=?')
        .bind('operations.githubWebhookD1Attempts')
        .run();
      invalidateAdminSettings(testEnv);
    }
  });

  it.each([undefined, '0'])(
    'counts foreground one-project PR round trips with config cache %s',
    async (cacheMs) => {
      const { testEnv, repository } = await fixture();
      testEnv.PLATFORM_CONFIG_CACHE_MS = cacheMs;
      const binding = failingD1(env.DATABASE, { sql: 'unused', remaining: 0 });
      testEnv.DATABASE = binding.database;
      let cold = 0;
      let warm = 0;
      expect(
        (
          await deliver(testEnv, payload(repository), undefined, undefined, true, async () => {
            cold = binding.intakeRoundTrips();
          })
        ).response.status
      ).toBe(200);
      const beforeWarm = binding.roundTrips();
      expect(
        (
          await deliver(testEnv, payload(repository), undefined, undefined, true, async () => {
            warm = binding.intakeRoundTrips() - beforeWarm;
          })
        ).response.status
      ).toBe(200);
      // One additional ProjectData admission RPC in each case.
      // PR persistence includes its previous-head read, head insert and checks update.
      expect({ cold, warm }).toEqual(
        cacheMs === '0' ? { cold: 15, warm: 14 } : { cold: 14, warm: 7 }
      );
    }
  );

  it.each([
    ['network', () => new Error('D1_ERROR: Network connection lost.')],
    ['overload', () => new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.')],
    ['unavailable', () => new Error('PRIVATE_SETTINGS_CANARY raw invalid server value')],
  ] as const)(
    'persists only safe correlated diagnostics for persistent %s reads',
    async (category, driver) => {
      const { testEnv, projectId, repository } = await fixture();
      const binding = failingD1(env.DATABASE, {
        sql: 'FROM platform_settings',
        remaining: 9,
        error: () =>
          new Error('Failed query: PRIVATE_SQL_CANARY\nparams: PRIVATE_PARAMETER_CANARY', {
            cause: driver(),
          }),
      });
      testEnv.DATABASE = binding.database;
      const deliveryId = crypto.randomUUID();
      const { response } = await deliver(testEnv, payload(repository), deliveryId);
      expect(response.status).toBe(503);
      const body = await response.json<{ requestId: string }>();
      const stored = await env.OBSERVABILITY_DATABASE.prepare(
        'SELECT message, stack, context FROM platform_errors WHERE context LIKE ?'
      )
        .bind(`%${body.requestId}%`)
        .first<{ message: string; stack: string | null; context: string }>();
      expect(stored).not.toBeNull();
      expect(JSON.parse(stored!.context)).toMatchObject({
        requestId: body.requestId,
        status: 503,
        configRead: { step: 'secret', category, operation: 'settings_read' },
      });
      expect(JSON.stringify({ body, stored })).not.toMatch(
        /PRIVATE_|synthetic-webhook-test-secret|D1_ERROR|params:/
      );
      expect(binding.failures()).toBe(category === 'unavailable' ? 1 : 3);
      expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 0, intake: 0, events: 0 });
    }
  );

  it.each([
    'FROM platform_settings',
    'SELECT provider,credential_kind',
    'SELECT id, encrypted_token',
  ])(
    'recovers one real read deadline at %s before accepting exactly once',
    async (sql) => {
      const { testEnv, projectId, repository } = await fixture();
      const binding = failingD1(env.DATABASE, { sql, remaining: 1, stall: true });
      testEnv.DATABASE = binding.database;
      const deliveryId = crypto.randomUUID();
      const startedAt = Date.now();
      const { response } = await deliver(testEnv, payload(repository), deliveryId);
      expect(response.status).toBe(200);
      expect(Date.now() - startedAt).toBeLessThan(9500);
      expect(binding.failures()).toBe(1);
      expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 1, intake: 1, events: 1 });
      expect((await deliver(testEnv, payload(repository), deliveryId)).response.status).toBe(200);
      expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 1, intake: 1, events: 1 });
    },
    15000
  );

  it('returns a correlated safe 503 within the deadline when reads keep stalling', async () => {
    const { testEnv, projectId, repository } = await fixture();
    const binding = failingD1(env.DATABASE, {
      sql: 'FROM platform_settings',
      remaining: 9,
      stall: true,
    });
    testEnv.DATABASE = binding.database;
    const deliveryId = crypto.randomUUID();
    const startedAt = Date.now();
    const { response } = await deliver(testEnv, payload(repository), deliveryId);
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('1');
    expect(Date.now() - startedAt).toBeLessThan(9500);
    expect(await response.json()).toMatchObject({
      error: 'GITHUB_WEBHOOK_UNAVAILABLE',
      requestId: expect.any(String),
    });
    expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 0, intake: 0, events: 0 });
  }, 15000);

  it('still rejects a bad signature after recovering a secret read deadline', async () => {
    const { testEnv, projectId, repository } = await fixture();
    const binding = failingD1(env.DATABASE, {
      sql: 'FROM platform_settings',
      remaining: 1,
      stall: true,
    });
    testEnv.DATABASE = binding.database;
    const deliveryId = crypto.randomUUID();
    const { response } = await deliver(
      testEnv,
      payload(repository),
      deliveryId,
      'pull_request',
      false
    );
    expect(response.status).toBe(401);
    expect(binding.failures()).toBe(1);
    expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 0, intake: 0, events: 0 });
  }, 15000);

  it.each(
    [
      { sql: 'platform_settings', afterCommit: false, remaining: 1 },
      { sql: 'platform_credentials', afterCommit: false, remaining: 1 },
      { sql: 'from "projects"', afterCommit: false, remaining: 1 },
      { sql: 'INSERT INTO pull_requests', afterCommit: true, remaining: 2 },
      { sql: 'INSERT OR IGNORE INTO github_trigger_inbox', afterCommit: true, remaining: 2 },
    ].flatMap((fault) => TRANSIENT_FORMS.map((form) => ({ ...fault, ...form })))
  )('fully ingests exactly once after $remaining $form failures at $sql', async (fault) => {
    const { testEnv, projectId, repository } = await fixture();
    const binding = failingD1(env.DATABASE, { ...fault });
    testEnv.DATABASE = binding.database;
    const deliveryId = crypto.randomUUID();
    const { response } = await deliver(
      testEnv,
      payload(repository),
      deliveryId,
      'pull_request',
      true,
      async () => {
        // Durable before the acknowledgment is handed back to GitHub.
        expect(await counts(projectId, deliveryId, testEnv)).toEqual({
          pr: 1,
          intake: 1,
          events: 1,
        });
      }
    );
    expect(response.status).toBe(200);
    expect(binding.failures()).toBe(fault.remaining);
    expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 1, intake: 1, events: 1 });
    expect((await deliver(testEnv, payload(repository), deliveryId)).response.status).toBe(200);
    expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 1, intake: 1, events: 1 });
  });

  it.each(TRANSIENT_FORMS)(
    'exhausts the shared budget visibly on a persistent $form without duplicating rows',
    async ({ error }) => {
      const { testEnv, projectId, repository } = await fixture();
      const binding = failingD1(env.DATABASE, {
        sql: 'INSERT OR IGNORE INTO github_trigger_inbox',
        remaining: 9,
        afterCommit: true,
        error,
      });
      testEnv.DATABASE = binding.database;
      const deliveryId = crypto.randomUUID();
      const { response, caught } = await deliver(testEnv, payload(repository), deliveryId);
      expect(response.status).toBe(503);
      expect(caught).toMatchObject({ step: 'trigger_intake', category: 'network' });
      expect(binding.failures()).toBe(3);
      expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 1, intake: 1, events: 1 });
    }
  );

  it.each([
    ['a missing table', 'D1_ERROR: no such table: synthetic_missing', 'no_such_table'],
    ['an unrelated application error', 'synthetic application failure', undefined],
    ['disconnect words without the native driver prefix', RPC_DISCONNECT, undefined],
    [
      'a unique constraint',
      'D1_ERROR: UNIQUE constraint failed: synthetic.id: SQLITE_CONSTRAINT',
      'constraint_unique',
    ],
    ['an authorization failure', 'D1_ERROR: not authorized: SQLITE_AUTH', 'sqlite_auth'],
    [
      'disconnect text spoofed through query parameters',
      `Failed query: select ?\nparams: D1_ERROR: ${RPC_DISCONNECT}`,
      undefined,
    ],
  ])('does not retry %s', async (_name, message, category) => {
    const { testEnv, projectId, repository } = await fixture();
    const binding = failingD1(env.DATABASE, {
      sql: 'from "projects"',
      remaining: 9,
      error: () => new Error(message),
    });
    testEnv.DATABASE = binding.database;
    const deliveryId = crypto.randomUUID();
    const { response, caught } = await deliver(testEnv, payload(repository), deliveryId);
    expect(response.status).toBe(500);
    expect(d1ErrorCategory(caught)).toBe(category);
    expect(binding.failures()).toBe(1);
    expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 0, intake: 0, events: 0 });
  });

  it('does not retry a unique constraint raised at an intake write', async () => {
    const { testEnv, projectId, repository } = await fixture();
    const binding = failingD1(env.DATABASE, {
      sql: 'INSERT INTO pull_requests',
      remaining: 9,
      error: () => new Error('D1_ERROR: UNIQUE constraint failed: synthetic.id: SQLITE_CONSTRAINT'),
    });
    testEnv.DATABASE = binding.database;
    const deliveryId = crypto.randomUUID();
    const { response, caught } = await deliver(testEnv, payload(repository), deliveryId);
    expect(response.status).toBe(500);
    expect(d1ErrorCategory(caught)).toBe('constraint_unique');
    expect(binding.failures()).toBe(1);
    expect((await counts(projectId, deliveryId, testEnv)).pr).toBe(0);
  });

  it('keeps invalid signature and malformed JSON responses', async () => {
    const { testEnv, repository } = await fixture();
    expect(
      (await deliver(testEnv, payload(repository), undefined, undefined, false)).response.status
    ).toBe(401);
    expect((await deliver(testEnv, '{')).response.status).toBe(400);
  });

  it('retries an ambiguously committed installation insert without a duplicate', async () => {
    const { testEnv } = await fixture();
    const userId = `installation-owner-${crypto.randomUUID()}`;
    await seedUser(userId, { githubId: '734321' });
    const binding = failingD1(env.DATABASE, {
      sql: 'insert into "github_installations"',
      remaining: 1,
      afterCommit: true,
    });
    testEnv.DATABASE = binding.database;
    const body = {
      action: 'created',
      sender: { id: 734321, login: 'test-owner' },
      installation: { id: 987654, account: { id: 734321, login: 'test-owner', type: 'User' } },
    };
    expect((await deliver(testEnv, body, undefined, 'installation')).response.status).toBe(200);
    expect(binding.failures()).toBe(1);
    expect(
      await env.DATABASE.prepare('SELECT count(*) AS n FROM github_installations WHERE user_id = ?')
        .bind(userId)
        .first('n')
    ).toBe(1);
  });

  it('retries a committed repository rename safely', async () => {
    const { testEnv, projectId, repository } = await fixture();
    await env.DATABASE.prepare('UPDATE projects SET github_repo_id = 919191 WHERE id = ?')
      .bind(projectId)
      .run();
    const binding = failingD1(env.DATABASE, {
      sql: 'update "projects"',
      remaining: 1,
      afterCommit: true,
    });
    testEnv.DATABASE = binding.database;
    const renamed = `${repository}-renamed`;
    expect(
      (
        await deliver(
          testEnv,
          { action: 'renamed', repository: { id: 919191, full_name: renamed } },
          undefined,
          'repository'
        )
      ).response.status
    ).toBe(200);
    expect(binding.failures()).toBe(1);
    expect(
      await env.DATABASE.prepare('SELECT repository FROM projects WHERE id = ?')
        .bind(projectId)
        .first('repository')
    ).toBe(renamed);
  });

  it('shares retries across project admission and trigger intake', async () => {
    const { testEnv, projectId, repository } = await fixture();
    const first = failingD1(env.DATABASE, { sql: 'from "projects"', remaining: 1 });
    const last = failingD1(first.database, {
      sql: 'INSERT OR IGNORE INTO github_trigger_inbox',
      remaining: 2,
    });
    testEnv.DATABASE = last.database;
    const deliveryId = crypto.randomUUID();
    expect((await deliver(testEnv, payload(repository), deliveryId)).response.status).toBe(503);
    expect(first.failures()).toBe(1);
    expect(last.failures()).toBe(2);
    expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 1, intake: 0, events: 1 });
  });

  it('uses the maximum configured budget to recover on attempt five', async () => {
    const { testEnv, projectId, repository } = await fixture();
    await env.DATABASE.prepare(
      'INSERT OR REPLACE INTO platform_settings (key, value, updated_at) VALUES (?, ?, ?)'
    )
      .bind('operations.githubWebhookD1Attempts', '5', new Date().toISOString())
      .run();
    const binding = failingD1(env.DATABASE, {
      sql: 'INSERT OR IGNORE INTO github_trigger_inbox',
      remaining: 4,
      afterCommit: true,
    });
    testEnv.DATABASE = binding.database;
    invalidateAdminSettings(testEnv);
    const deliveryId = crypto.randomUUID();
    try {
      expect((await deliver(testEnv, payload(repository), deliveryId)).response.status).toBe(200);
      expect(binding.failures()).toBe(4);
      expect(await counts(projectId, deliveryId, testEnv)).toEqual({ pr: 1, intake: 1, events: 1 });
    } finally {
      await env.DATABASE.prepare('DELETE FROM platform_settings WHERE key = ?')
        .bind('operations.githubWebhookD1Attempts')
        .run();
      invalidateAdminSettings(testEnv);
    }
  });

  it('honors a persisted retry-start window through the real route', async () => {
    const { testEnv, repository } = await fixture();
    await env.DATABASE.prepare(
      'INSERT OR REPLACE INTO platform_settings (key, value, updated_at) VALUES (?, ?, ?)'
    )
      .bind('operations.githubWebhookD1RetryWindowMs', '5000', new Date().toISOString())
      .run();
    await env.DATABASE.prepare(
      'INSERT OR REPLACE INTO platform_settings (key, value, updated_at) VALUES (?, ?, ?)'
    )
      .bind('operations.githubWebhookD1Attempts', '5', new Date().toISOString())
      .run();
    invalidateAdminSettings(testEnv);
    let now = 0;
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const binding = failingD1(env.DATABASE, {
      sql: 'INSERT OR IGNORE INTO github_trigger_inbox',
      remaining: 9,
      onFailure: () => {
        if (now === 0) now = 100;
        else if (now === 100) now = 3100;
        else now = 5100;
      },
    });
    testEnv.DATABASE = binding.database;
    try {
      expect((await deliver(testEnv, payload(repository))).response.status).toBe(503);
      // The persisted 5s override admits elapsed 3s; default 2s would stop early.
      // Stop at elapsed 5s before exhausting the configured five attempts.
      expect(binding.failures()).toBe(3);
    } finally {
      timer.mockRestore();
      await env.DATABASE.prepare('DELETE FROM platform_settings WHERE key = ?')
        .bind('operations.githubWebhookD1RetryWindowMs')
        .run();
      await env.DATABASE.prepare('DELETE FROM platform_settings WHERE key = ?')
        .bind('operations.githubWebhookD1Attempts')
        .run();
      invalidateAdminSettings(testEnv);
    }
  });

  it('honors a configured single-attempt budget', async () => {
    const { testEnv, repository } = await fixture();
    await env.DATABASE.prepare(
      'INSERT OR REPLACE INTO platform_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)'
    )
      .bind('operations.githubWebhookD1Attempts', '1', new Date().toISOString(), null)
      .run();
    invalidateAdminSettings(testEnv);
    const binding = failingD1(env.DATABASE, { sql: 'from "projects"', remaining: 2 });
    testEnv.DATABASE = binding.database;
    try {
      expect((await deliver(testEnv, payload(repository))).response.status).toBe(503);
      expect(binding.failures()).toBe(1);
    } finally {
      await env.DATABASE.prepare('DELETE FROM platform_settings WHERE key = ?')
        .bind('operations.githubWebhookD1Attempts')
        .run();
      invalidateAdminSettings(testEnv);
    }
  });
});
