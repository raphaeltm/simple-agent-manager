/** Actual installations -> requireAuth -> real settings/BetterAuth; only D1 I/O is gated. */
import { symmetricEncrypt } from 'better-auth/crypto';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { getBetterAuthSecret } from '../../src/lib/secrets';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { githubRoutes } from '../../src/routes/github';
import {
  __resetAdminSettingsCacheForTest,
  cache,
} from '../../src/services/admin-settings-resolution';
import { __resetPlatformConfigCacheForTest } from '../../src/services/platform-config';
import {
  INTEGRATION_CREDENTIAL_TYPE,
  SECRET_KINDS,
} from '../../src/services/platform-config-store';
import { createSessionCookieForUser } from '../../src/services/session-factory';
import {
  createAllSchemaTables,
  createSqliteD1,
  withNumberedD1Bindings,
} from '../helpers/sqlite-d1';

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const CANARY = 'secret-cookie-sql-credential-canary';
const nativeFailure = () =>
  new Error('D1_ERROR: Network connection lost.', {
    cause: new Error(CANARY),
  });

describe('real-route auth configuration bootstrap', () => {
  let sqlite: Database.Database;
  let env: Env;
  let cookie: string;
  let warn: ReturnType<typeof vi.spyOn>;
  let errorLog: ReturnType<typeof vi.spyOn>;
  let infoLog: ReturnType<typeof vi.spyOn>;
  const app = new Hono<{ Bindings: Env }>();
  app.onError(handleAppError);
  app.route('/api/github', githubRoutes);
  const request = (sessionCookie = cookie) =>
    app.request(
      'https://api.example.com/api/github/installations',
      {
        headers: { cookie: sessionCookie, origin: 'https://app.example.com' },
      },
      env
    );
  const diagnostics = () =>
    warn.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter((entry) => entry.event === 'auth_read.unavailable');

  beforeEach(async () => {
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    env = {
      DATABASE: withNumberedD1Bindings(createSqliteD1(sqlite)),
      BASE_DOMAIN: 'example.com',
      ENCRYPTION_KEY: 'test-encryption-key',
      GITHUB_CLIENT_ID: 'fixture-client',
      GITHUB_CLIENT_SECRET: CANARY,
      KV: { get: async () => null, put: async () => undefined },
    } as unknown as Env;
    sqlite
      .prepare(
        `INSERT INTO users (id,email,email_verified,name,role,status,created_at,updated_at)
      VALUES ('owner','owner@example.com',1,'Owner','user','active',1,1)`
      )
      .run();
    __resetPlatformConfigCacheForTest();
    __resetAdminSettingsCacheForTest();
    cookie = (await createSessionCookieForUser(env, 'owner')).sessionCookie;
    sqlite
      .prepare(
        `INSERT INTO accounts (id,account_id,provider_id,user_id,access_token,
      access_token_expires_at,scope,created_at,updated_at) VALUES ('link','777','github','owner',?,?,'read:user',1,1)`
      )
      .run(
        await symmetricEncrypt({ key: getBetterAuthSecret(env), data: CANARY }),
        Date.now() + 3_600_000
      );
    __resetPlatformConfigCacheForTest();
    __resetAdminSettingsCacheForTest();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    infoLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const outgoing = new Request(input, init);
        const url = new URL(outgoing.url);
        expect(url.origin).toBe('https://api.github.com');
        if (url.pathname === '/user')
          return Response.json({ id: 777, login: 'owner', type: 'User' });
        if (url.pathname === '/user/installations')
          return Response.json({ installations: [], total_count: 0 });
        throw new Error('Unexpected upstream request');
      })
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sqlite.close();
  });

  function settingsIO(load: () => Promise<never> | Promise<D1Result<unknown>>) {
    const prepare = env.DATABASE.prepare.bind(env.DATABASE);
    env.DATABASE = {
      ...env.DATABASE,
      prepare: (sql) => {
        const stmt = prepare(sql);
        if (sql.includes('FROM platform_settings')) stmt.all = load as typeof stmt.all;
        return stmt;
      },
    };
  }
  async function assertUnavailable(response: Response) {
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ error: 'AUTH_UNAVAILABLE' });
    expect(body).not.toContain(CANARY);
    expect(body).not.toContain(cookie);
    expect(fetch).not.toHaveBeenCalled();
  }
  function assertSafe() {
    const logs = JSON.stringify([warn.mock.calls, errorLog.mock.calls, infoLog.mock.calls]);
    expect(logs).not.toMatch(/secret-cookie|Network connection|D1_ERROR|owner@example/);
    expect(logs).not.toContain(cookie);
  }

  it('retains the isolated native D1 cause on terminal attempt two', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let loads = 0;
    settingsIO(async () => {
      loads++;
      vi.setSystemTime(Date.now() + 37);
      throw nativeFailure();
    });
    await assertUnavailable(await request());
    expect(loads).toBe(2);
    expect(diagnostics()).toEqual([
      expect.objectContaining({
        attemptsUsed: 2,
        sessionLookups: 0,
        d1Category: 'd1_transient',
        operation: 'settings_read',
        reason: 'd1',
        elapsedMs: 37,
      }),
    ]);
    const events = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
    const boundaries = events.filter(
      (entry) =>
        entry.event === 'admin_settings.bootstrap_unavailable' &&
        entry.operation === 'settings_read'
    );
    expect(boundaries).toHaveLength(2);
    expect(events.indexOf(boundaries[1])).toBeLessThan(
      events.findIndex((entry) => entry.event === 'auth_read.unavailable')
    );
    assertSafe();
  });

  it('retains the cause when a second request starts the terminal attempt shared flight', async () => {
    const terminalReady = barrier();
    const joinTerminal = barrier();
    const terminalJoined = barrier();
    const secondFlightReady = barrier();
    const failSecond = barrier();
    const retryPeer = barrier();
    let loads = 0;
    settingsIO(async () => {
      loads++;
      if (loads === 2) {
        secondFlightReady.release();
        await failSecond.promise;
      }
      throw nativeFailure();
    });
    const read = cache.read.bind(cache);
    let reads = 0;
    vi.spyOn(cache, 'read').mockImplementation(async (...args) => {
      const ordinal = ++reads;
      // A's auth + limits are reads 1/2. Suspend its terminal bootstrap BEFORE it
      // joins; B's actual route starts flight 2. All cache/error logic stays real.
      if (ordinal === 3) {
        terminalReady.release();
        await joinTerminal.promise;
      }
      if (ordinal >= 6) await retryPeer.promise;
      const pending = read(...args);
      if (ordinal === 3) terminalJoined.release();
      return pending;
    });
    const first = request();
    let second: ReturnType<typeof request> | undefined;
    try {
      await terminalReady.promise;
      second = request();
      await secondFlightReady.promise;
      joinTerminal.release();
      // The delegate has entered the real cache and joined B's still blocked D1 read.
      await terminalJoined.promise;
      expect(reads).toBe(5);
      failSecond.release();
      await assertUnavailable(await first);
      expect(diagnostics()[0]).toMatchObject({
        attemptsUsed: 2,
        sessionLookups: 0,
        d1Category: 'd1_transient',
        operation: 'settings_read',
        reason: 'd1',
        elapsedMs: expect.any(Number),
      });
      expect(loads).toBe(2);
      assertSafe();
    } finally {
      joinTerminal.release();
      failSecond.release();
      retryPeer.release();
      await first;
      if (second) await assertUnavailable(await second);
    }
  });

  it.each(['invalid_result', 'invalid_shape', 'unexpected'] as const)(
    'names settings %s without retaining result or exception values',
    async (reason) => {
      settingsIO(async () => {
        if (reason === 'unexpected') throw new Error(CANARY);
        return {
          success: reason !== 'invalid_result',
          results: [{ value: CANARY }],
          meta: {},
        } as unknown as D1Result<unknown>;
      });
      await assertUnavailable(await request());
      expect(diagnostics()[0]).toMatchObject({
        operation: 'settings_read',
        reason,
        attemptsUsed: 2,
        sessionLookups: 0,
      });
      expect(diagnostics()[0]).not.toHaveProperty('d1Category');
      assertSafe();
    }
  );

  it('names credential read failure at its shared boundary', async () => {
    const prepare = env.DATABASE.prepare.bind(env.DATABASE);
    env.DATABASE = {
      ...env.DATABASE,
      prepare: (sql) => {
        const stmt = prepare(sql);
        if (sql.includes('FROM platform_credentials')) {
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values) => {
            const bound = bind(...values);
            bound.all = async () => {
              throw nativeFailure();
            };
            return bound;
          };
        }
        return stmt;
      },
    };
    await assertUnavailable(await request());
    expect(diagnostics()[0]).toMatchObject({
      operation: 'credential_read',
      reason: 'd1',
      d1Category: 'd1_transient',
      attemptsUsed: 2,
      sessionLookups: 0,
    });
    assertSafe();
  });

  it('skips a malformed unrelated credential while authenticated installations succeeds', async () => {
    sqlite
      .prepare(
        `INSERT INTO platform_credentials (id,provider,credential_type,credential_kind,encrypted_token,iv,is_enabled,updated_at,created_at)
      VALUES ('malformed',?,?,?,?,?,1,'now','now')`
      )
      .run(CANARY, INTEGRATION_CREDENTIAL_TYPE, CANARY, CANARY, Buffer.from(CANARY));
    __resetAdminSettingsCacheForTest();
    expect((await request()).status).toBe(200);
    expect(fetch).toHaveBeenCalled();
    expect(diagnostics()).toEqual([]);
    const skips = warn.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter((entry) => entry.event === 'admin_settings.credential_row_skipped');
    expect(skips).toHaveLength(1);
    expect(skips[0]).toMatchObject({
      context: 'platform_credentials',
      reason: 'invalid_shape',
      field: 'iv',
    });
    assertSafe();
  });

  it('names credential decryption failure without logging ciphertext, key or exception', async () => {
    sqlite
      .prepare(
        `INSERT INTO platform_credentials (id,provider,credential_type,credential_kind,encrypted_token,iv,is_enabled,updated_at,created_at)
      VALUES ('bad','github',?,?,?,?,1,'now','now')`
      )
      .run(INTEGRATION_CREDENTIAL_TYPE, SECRET_KINDS.githubClientSecret, CANARY, CANARY);
    __resetAdminSettingsCacheForTest();
    await assertUnavailable(await request());
    expect(diagnostics()[0]).toMatchObject({
      operation: 'credential_decrypt',
      reason: 'decryption_failed',
      attemptsUsed: 2,
      sessionLookups: 0,
    });
    assertSafe();
  });

  it('recovers on attempt two and still denies invalid and suspended sessions', async () => {
    const prepare = env.DATABASE.prepare.bind(env.DATABASE);
    let loads = 0;
    settingsIO(async () => {
      if (++loads === 1) throw nativeFailure();
      return prepare(
        'SELECT key,value,updated_at AS updatedAt,updated_by AS updatedBy FROM platform_settings'
      ).all();
    });
    expect((await request()).status).toBe(200);
    expect(loads).toBe(2);
    expect(diagnostics()).toEqual([]);
    expect(fetch).toHaveBeenCalled();
    vi.mocked(fetch).mockClear();
    expect((await request('invalid=canary')).status).toBe(401);
    sqlite.prepare("UPDATE users SET status='suspended' WHERE id='owner'").run();
    expect((await request()).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
    assertSafe();
  });
});
