/** Real authenticated installations route -> BetterAuth -> per-user DO -> fake GitHub. */
import { symmetricEncrypt } from 'better-auth/crypto';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import { GitHubUserAccessTokenLock } from '../../src/durable-objects/github-user-access-token-lock';
import type { Env } from '../../src/env';
import { getBetterAuthSecret } from '../../src/lib/secrets';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { githubRoutes } from '../../src/routes/github';
import * as adminSettings from '../../src/services/admin-settings';
import { invalidateAdminSettings } from '../../src/services/admin-settings-resolution';
import { __resetPlatformConfigCacheForTest } from '../../src/services/platform-config';
import { createSessionCookieForUser } from '../../src/services/session-factory';
import {
  createAllSchemaTables,
  createSqliteD1,
  withNumberedD1Bindings,
} from '../helpers/sqlite-d1';

const API = 'https://api.example.com';
const NOW = Date.UTC(2026, 11, 10, 5, 14);

describe('GitHub refresh rate limit at the authenticated installations entry', () => {
  let sqlite: Database.Database;
  let env: Env;
  let cookie: string;
  let refreshCalls: number;
  let upstreamStatus: number;
  let retryAfter: string | null;
  let denyLiveAccess: boolean;
  let storageReadFails: boolean;
  let storageWriteFails: boolean;
  let resetAt: string | null;
  let remaining: string | null;
  let invalidGrant: boolean;
  const stores = new Map<string, Map<string, unknown>>();
  const locks = new Map<string, GitHubUserAccessTokenLock>();
  const app = new Hono<{ Bindings: Env }>();
  app.onError(handleAppError);
  app.route('/api/github', githubRoutes);

  function lock(userId: string) {
    let instance = locks.get(userId);
    if (!instance) {
      const data = stores.get(userId) ?? new Map<string, unknown>();
      stores.set(userId, data);
      instance = new GitHubUserAccessTokenLock(
        {
          waitUntil: (_promise: Promise<unknown>) => undefined,
          storage: {
            get: async (key: string) => {
              if (storageReadFails) throw new Error('Storage unavailable');
              return data.get(key);
            },
            put: async (key: string, value: unknown) => {
              if (storageWriteFails) throw new Error('Storage unavailable');
              data.set(key, value);
            },
            delete: async (key: string) => data.delete(key),
          },
        } as never,
        env
      );
      locks.set(userId, instance);
    }
    return instance;
  }

  async function seedUser(userId: string) {
    sqlite
      .prepare(
        `INSERT INTO users (id,email,email_verified,name,role,status,created_at,updated_at)
      VALUES (?, ?, 1, 'Owner','user','active',1,1)`
      )
      .run(userId, `${userId}@example.com`);
    const secret = getBetterAuthSecret(env);
    sqlite
      .prepare(
        `INSERT INTO accounts (id,account_id,provider_id,user_id,access_token,refresh_token,
      access_token_expires_at,refresh_token_expires_at,scope,created_at,updated_at)
      VALUES (?,?,'github',?,?,?,?,?,'read:user',1,1)`
      )
      .run(
        `link-${userId}`,
        '777',
        userId,
        await symmetricEncrypt({ key: secret, data: 'expired-access' }),
        await symmetricEncrypt({ key: secret, data: 'refresh-fixture' }),
        NOW - 60_000,
        NOW + 86_400_000
      );
    return (await createSessionCookieForUser(env, userId)).sessionCookie;
  }

  function request(sessionCookie = cookie) {
    return app.request(
      `${API}/api/github/installations`,
      {
        headers: { cookie: sessionCookie, origin: 'https://app.example.com' },
      },
      env
    );
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    stores.clear();
    locks.clear();
    refreshCalls = 0;
    upstreamStatus = 429;
    retryAfter = '120';
    denyLiveAccess = false;
    storageReadFails = false;
    storageWriteFails = false;
    resetAt = null;
    remaining = null;
    invalidGrant = false;
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    const database = createSqliteD1(sqlite);
    env = {
      // D1 supports numbered/repeated bindings; better-sqlite3 needs the expanded order.
      DATABASE: withNumberedD1Bindings(database),
      BASE_DOMAIN: 'example.com',
      ENCRYPTION_KEY: 'test-encryption-key',
      GITHUB_CLIENT_ID: 'Iv1.refresh-test',
      GITHUB_CLIENT_SECRET: 'refresh-test-secret',
      KV: { get: async () => null, put: async () => undefined },
      GITHUB_USER_ACCESS_TOKEN_LOCK: {
        idFromName: (id: string) => id,
        get: (id: string) => ({
          fetch: (url: string, init: RequestInit) => lock(id).fetch(new Request(url, init)),
        }),
      },
    } as unknown as Env;
    __resetPlatformConfigCacheForTest();
    cookie = await seedUser('owner');
    sqlite
      .prepare(
        `INSERT INTO github_installations
      (id,user_id,installation_id,external_installation_id,account_type,account_name,created_at,updated_at)
      VALUES ('stored-installation','owner','88','88','organization','example-org','before','before')`
      )
      .run();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const outgoing = new Request(input, init);
        const url = new URL(outgoing.url);
        if (url.href === 'https://github.com/login/oauth/access_token') {
          refreshCalls += 1;
          expect(outgoing.method).toBe('POST');
          const form = new URLSearchParams(await outgoing.text());
          expect(form.get('grant_type')).toBe('refresh_token');
          expect(form.get('refresh_token')).toBe('refresh-fixture');
          const headers = new Headers();
          if (retryAfter !== null) headers.set('Retry-After', retryAfter);
          if (resetAt !== null) headers.set('x-ratelimit-reset', resetAt);
          if (remaining !== null) headers.set('x-ratelimit-remaining', remaining);
          if (upstreamStatus !== 200)
            return Response.json(
              { message: 'do-not-expose-provider-body' },
              { status: upstreamStatus, headers }
            );
          if (invalidGrant)
            return Response.json({
              error: 'invalid_grant',
              error_description: 'do-not-expose-provider-body',
            });
          return Response.json({
            access_token: 'fresh-access',
            refresh_token: 'rotated-refresh',
            expires_in: 28800,
          });
        }
        if (url.origin === 'https://api.github.com') {
          expect(outgoing.headers.get('authorization')).toMatch(/fresh-access|expired-access/);
          if (denyLiveAccess) return Response.json({ message: 'Forbidden' }, { status: 403 });
          if (url.pathname === '/user')
            return Response.json({ id: 777, login: 'owner', type: 'User' });
          if (url.pathname === '/user/installations')
            return Response.json({ installations: [], total_count: 0 });
        }
        throw new Error(`Unexpected external request: ${url.origin}${url.pathname}`);
      })
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    sqlite.close();
  });

  it('diagnoses eager configuration failure before OAuth without exposing its cause', async () => {
    __resetPlatformConfigCacheForTest();
    const prepare = env.DATABASE.prepare.bind(env.DATABASE);
    env.DATABASE = {
      ...env.DATABASE,
      prepare: (sql) => {
        const statement = prepare(sql);
        if (sql.includes('FROM platform_settings')) {
          statement.all = async () => {
            throw new Error('D1_ERROR: Network connection lost.', {
              cause: new Error('secret-fixture-token-and-query-parameters'),
            });
          };
        }
        return statement;
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const response = await request();
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ error: 'AUTH_UNAVAILABLE' });
    const diagnostics = warn.mock.calls
      .map(([entry]) => JSON.parse(String(entry)))
      .filter((entry) => entry.event === 'auth_read.unavailable');
    expect(diagnostics).toEqual([
      expect.objectContaining({
        failureKind: 'admin_settings_unavailable',
        d1Category: 'd1_transient',
        attemptsUsed: 2,
        sessionLookups: 0,
      }),
    ]);
    expect(JSON.stringify(diagnostics) + body).not.toMatch(
      /secret-fixture|Network connection|D1_ERROR/
    );
    expect(refreshCalls).toBe(0);
    expect(sqlite.prepare('SELECT count(*) n FROM github_installations').get()).toEqual({ n: 1 });
  });

  it('coalesces concurrent429s, preserves cooldown after restart, then refreshes once and rotates', async () => {
    const rowsBefore = sqlite.prepare('SELECT access_token,refresh_token FROM accounts').all();
    const installationsBefore = sqlite.prepare('SELECT * FROM github_installations').all();
    const responses = await Promise.all([request(), request(), request()]);
    expect(responses.map((r) => r.status)).toEqual([503, 503, 503]);
    expect(refreshCalls).toBe(1);
    for (const response of responses) {
      expect(response.headers.get('retry-after')).toBe('120');
      const body = await response.text();
      expect(JSON.parse(body)).toMatchObject({ error: 'GITHUB_RATE_LIMITED' });
      expect(body).not.toMatch(/do-not-expose|expired-access|refresh-fixture/);
    }
    expect(sqlite.prepare('SELECT access_token,refresh_token FROM accounts').all()).toEqual(
      rowsBefore
    );
    expect(sqlite.prepare('SELECT * FROM github_installations').all()).toEqual(installationsBefore);
    locks.clear(); // Same durable storage, new object incarnation.
    vi.setSystemTime(NOW + 119_000);
    expect((await request()).headers.get('retry-after')).toBe('1');
    expect(refreshCalls).toBe(1);
    upstreamStatus = 200;
    vi.setSystemTime(NOW + 120_001);
    const recovered = await Promise.all([request(), request()]);
    expect(recovered.map((r) => r.status)).toEqual([200, 200]);
    expect(refreshCalls).toBe(2);
    expect(sqlite.prepare('SELECT access_token,refresh_token FROM accounts').all()).not.toEqual(
      rowsBefore
    );
    expect((sqlite.prepare('SELECT count(*) n FROM accounts').get() as { n: number }).n).toBe(1);
  });

  it('does not block a freshly renewed token or a different user during cooldown', async () => {
    expect((await request()).status).toBe(503);
    const otherCookie = await seedUser('other');
    upstreamStatus = 200;
    expect((await request(otherCookie)).status).toBe(200);
    sqlite
      .prepare('UPDATE accounts SET access_token_expires_at = ? WHERE user_id = ?')
      .run(NOW + 3_600_000, 'owner');
    expect((await request()).status).toBe(200);
    expect(refreshCalls).toBe(2);
  });

  it.each([401, 403, 500])(
    'does not retry or cache unrelated upstream%s as a429',
    async (status) => {
      upstreamStatus = status;
      const first = await request();
      expect(first.status).toBe(status === 500 ? 503 : 401);
      expect(first.headers.get('retry-after')).toBeNull();
      expect((await request()).status).toBe(status === 500 ? 503 : 401);
      expect(refreshCalls).toBe(2);
    }
  );

  it.each([null, 'invalid', '-1', 'Infinity'])(
    'uses a bounded one-minute fallback for hint%s',
    async (hint) => {
      retryAfter = hint;
      expect((await request()).headers.get('retry-after')).toBe('60');
      vi.setSystemTime(NOW + 59_999);
      expect((await request()).status).toBe(503);
      expect(refreshCalls).toBe(1);
      vi.setSystemTime(NOW + 60_001);
      expect((await request()).status).toBe(503);
      expect(refreshCalls).toBe(2); // Persistent429 creates a new bounded window.
    }
  );

  it('does not authorize from stored installation rows when live GitHub access denies', async () => {
    const before = sqlite.prepare('SELECT * FROM github_installations').all();
    upstreamStatus = 200;
    denyLiveAccess = true;
    // Installation discovery currently wraps the live403 as an internal error. The security
    // invariant here is that neither a cached token nor stored rows can turn it into200.
    expect((await request()).status).toBe(500);
    expect(refreshCalls).toBe(1);
    expect(sqlite.prepare('SELECT * FROM github_installations').all()).toEqual(before);
  });

  it('honors a long provider delay without shortening it to a local timeout', async () => {
    retryAfter = '7200';
    expect((await request()).headers.get('retry-after')).toBe('7200');
    vi.setSystemTime(NOW + 3_600_001);
    expect((await request()).status).toBe(503);
    expect(refreshCalls).toBe(1);
  });

  it.each(['date', 'reset'])('honors a validated%s hint', async (hint) => {
    retryAfter = hint === 'date' ? new Date(NOW + 180_000).toUTCString() : null;
    if (hint === 'reset') {
      remaining = '0';
      resetAt = String((NOW + 180_000) / 1000);
    }
    expect((await request()).headers.get('retry-after')).toBe('180');
    expect(refreshCalls).toBe(1);
  });

  it('ignores a reset hint that does not report exhausted quota', async () => {
    retryAfter = null;
    remaining = '1';
    resetAt = String((NOW + 180_000) / 1000);
    expect((await request()).headers.get('retry-after')).toBe('60');
  });

  it('uses the configured fallback when no provider hint is usable', async () => {
    sqlite
      .prepare(
        'INSERT INTO platform_settings (key,value,updated_at,updated_by) VALUES (?,?,?,NULL)'
      )
      .run('performance.githubRefreshRateLimitCooldownMs', '120000', '2026-12-10T00:00:00Z');
    invalidateAdminSettings(env);
    retryAfter = null;
    expect((await request()).headers.get('retry-after')).toBe('120');
  });

  it('fails closed before refresh if cooldown storage cannot be read', async () => {
    storageReadFails = true;
    expect((await request()).status).toBe(503);
    expect(refreshCalls).toBe(0);
  });

  it('protects queued requests in memory if cooldown persistence fails', async () => {
    storageWriteFails = true;
    expect((await request()).status).toBe(503);
    expect((await request()).status).toBe(503);
    expect(refreshCalls).toBe(1);
  });

  it('keeps invalid refresh grants as401 without retry timing or repeated work', async () => {
    upstreamStatus = 200;
    invalidGrant = true;
    const result = await request();
    expect(result.status).toBe(401);
    expect(result.headers.get('retry-after')).toBeNull();
    expect(refreshCalls).toBe(1);
    expect(await result.text()).not.toContain('do-not-expose');
  });

  it('requires a valid authenticated session before token work', async () => {
    expect((await request('invalid=fixture')).status).toBe(401);
    expect(refreshCalls).toBe(0);
  });

  it.each(['120', null])(
    'keeps cooldown if fallback settings become unavailable (hint%s)',
    async (hint) => {
      retryAfter = hint;
      const resolve = adminSettings.resolveAdminSettingDetailsMany;
      vi.spyOn(adminSettings, 'resolveAdminSettingDetailsMany').mockImplementation(
        async (binding, names) => {
          if (names.includes('performance.githubRefreshRateLimitCooldownMs'))
            throw new Error('Settings unavailable');
          return resolve(binding, names);
        }
      );
      const first = await request();
      expect(first.status).toBe(503);
      expect(first.headers.get('retry-after')).toBe(hint ?? '60');
      expect((await request()).status).toBe(503);
      expect(refreshCalls).toBe(1);
    }
  );
});
