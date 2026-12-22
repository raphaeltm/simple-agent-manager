/**
 * Shared harness for the two-factor vertical slices: the production `/api/auth` and
 * `/api/two-factor` routes mounted as `src/index.ts` mounts them, the real better-auth emailOTP
 * sign-in, and a real SQL engine. See `tests/integration/two-factor-*.test.ts`.
 */
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { expect, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { optionalAuth } from '../../src/middleware/auth';
import { adminTwoFactorRoutes } from '../../src/routes/admin-two-factor';
import { apiTokenRoutes } from '../../src/routes/api-tokens';
import { authRoutes } from '../../src/routes/auth';
import { deviceFlowRoutes } from '../../src/routes/device-flow';
import { twoFactorChallengeRoutes } from '../../src/routes/two-factor-challenge';
import { twoFactorSettingsRoutes } from '../../src/routes/two-factor-settings';
import { workspaceSubdomainProxy } from '../../src/routes/workspace-subdomain-proxy';
import { __resetPlatformConfigCacheForTest } from '../../src/services/platform-config';
import {
  createAllSchemaTables,
  createDeclaredIndexes,
  createMemoryKv,
  createSqliteD1,
} from './sqlite-d1';

export const API_ORIGIN = 'https://api.example.com';
export const APP_ORIGIN = 'https://app.example.com';
export const OWNER = 'owner@example.com';
export const START = Date.UTC(2026, 11, 18, 12, 0, 0);

export function buildTwoFactorApp() {
  // Mounted, and its errors handled, exactly as `src/index.ts` does.
  const app = new Hono<{ Bindings: Env }>();
  app.onError(handleAppError);
  app.use('*', workspaceSubdomainProxy);
  // A probe for optionalAuth, which no production route exposes on its own.
  app.get('/api/test/optional-auth', optionalAuth(), (c) =>
    c.json({ signedIn: Boolean(c.get('auth')) })
  );
  app.route('/api/auth', apiTokenRoutes);
  app.route('/api/auth', deviceFlowRoutes);
  app.route('/api/auth', authRoutes);
  app.route('/api/two-factor', twoFactorChallengeRoutes);
  app.route('/api/two-factor', twoFactorSettingsRoutes);
  app.route('/api/admin/two-factor', adminTwoFactorRoutes);
  return app;
}

export async function totpCode(secret: string, atMs: number): Promise<string> {
  return createOTP(base32.decode(secret), { digits: 6, period: 30 }).hotp(
    Math.floor(atMs / 30_000)
  );
}

function passThrough<T extends object>(target: T, wrap: (key: PropertyKey) => unknown): T {
  return new Proxy(target, {
    get(obj, key) {
      const wrapped = wrap(key);
      if (wrapped !== undefined) return wrapped;
      const value = Reflect.get(obj, key) as unknown;
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
}

/**
 * A D1 binding whose `.first()` waits for `gate` on statements containing `match`. `onWait` runs
 * as each read starts waiting, so a test can release the gate once every racer is parked on it.
 */
export function holdReads(
  db: D1Database,
  match: string,
  gate: Promise<void>,
  onWait?: () => void
): D1Database {
  return passThrough(db, (key) =>
    key === 'prepare'
      ? (sql: string) => {
          const statement = db.prepare(sql);
          if (!sql.includes(match)) return statement;
          return passThrough(statement, (k) =>
            k === 'bind'
              ? (...values: unknown[]) => {
                  const bound = statement.bind(...values);
                  return passThrough(bound, (kk) =>
                    kk === 'first'
                      ? async (...args: []) => {
                          onWait?.();
                          await gate;
                          return bound.first(...args);
                        }
                      : undefined
                  );
                }
              : undefined
          );
        }
      : undefined
  );
}

/**
 * A D1 binding that runs `hook` once, immediately before the first execution of a statement whose
 * SQL contains `match` (alone, or anywhere in a batch). This is how a test lands a concurrent write
 * at the exact point between a request's checks and its commit, which real interleaving produces
 * only by luck. A hook that throws makes that execution fail, as a request dying there would.
 */
export function interceptBefore(
  db: D1Database,
  match: string,
  hook: () => void | Promise<void>
): D1Database {
  const sqlOf = new WeakMap<object, string>();
  let fired = false;
  const fire = async (sql: string | undefined) => {
    if (fired || !sql?.includes(match)) return;
    fired = true;
    await hook();
  };
  const track = <T extends object>(statement: T, sql: string): T => {
    const wrapped = passThrough(statement, (key) => {
      if (key === 'bind') {
        return (...values: unknown[]) =>
          track((statement as unknown as D1PreparedStatement).bind(...values), sql);
      }
      if (key === 'run' || key === 'first' || key === 'all' || key === 'raw') {
        return async (...args: unknown[]) => {
          await fire(sql);
          const method = Reflect.get(statement, key) as (...a: unknown[]) => unknown;
          return method.apply(statement, args);
        };
      }
      return undefined;
    });
    sqlOf.set(wrapped, sql);
    return wrapped;
  };
  return passThrough(db, (key) => {
    if (key === 'prepare') return (sql: string) => track(db.prepare(sql), sql);
    if (key === 'batch') {
      return async (statements: D1PreparedStatement[]) => {
        for (const statement of statements) await fire(sqlOf.get(statement));
        return db.batch(statements);
      };
    }
    return undefined;
  });
}

interface SentEmail {
  text: string;
}

/**
 * One isolated installation per test: in-memory database, KV, captured sign-in emails and a fake
 * clock. Call `setup()` in `beforeEach` and `teardown()` in `afterEach`.
 */
export function createTwoFactorHarness() {
  const app = buildTwoFactorApp();
  const state = {
    sqlite: undefined as unknown as Database.Database,
    env: undefined as unknown as Env,
    sent: [] as SentEmail[],
    now: START,
  };

  function setup() {
    vi.useFakeTimers({ toFake: ['Date'] });
    state.now = START;
    vi.setSystemTime(state.now);
    state.sqlite = new Database(':memory:');
    createAllSchemaTables(state.sqlite, schema);
    // The two-factor writes rely on their unique indexes (one owner per passkey credential).
    createDeclaredIndexes(state.sqlite, [
      schema.userPasskeys,
      schema.userRecoveryCodes,
      schema.userTotpFactors,
      schema.userTwoFactorAttempts,
    ]);
    state.sent = [];
    state.env = {
      DATABASE: createSqliteD1(state.sqlite),
      KV: createMemoryKv(),
      BASE_DOMAIN: 'example.com',
      ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
      BOOTSTRAP_OWNER_EMAIL: OWNER,
      AGENT_EMAIL: {
        async send(message: SentEmail) {
          state.sent.push(message);
          return { messageId: `m-${state.sent.length}` };
        },
      } as unknown as SendEmail,
    } as Env;
    __resetPlatformConfigCacheForTest();
  }

  function teardown() {
    state.sqlite.close();
    vi.useRealTimers();
  }

  function advance(ms: number) {
    state.now += ms;
    vi.setSystemTime(state.now);
  }

  /** A fresh browser: sign in with an emailed code and return its session cookie. */
  async function signIn(email = OWNER): Promise<string> {
    const headers = { 'content-type': 'application/json', origin: APP_ORIGIN };
    await app.request(
      `${API_ORIGIN}/api/auth/email-otp/send-verification-otp`,
      { method: 'POST', headers, body: JSON.stringify({ email, type: 'sign-in' }) },
      state.env
    );
    await vi.waitFor(() => expect(state.sent.length).toBeGreaterThan(0));
    const otp = /\b(\d{6})\b/.exec(state.sent.at(-1)?.text ?? '')?.[1];
    state.sent = [];
    const response = await app.request(
      `${API_ORIGIN}/api/auth/sign-in/email-otp`,
      { method: 'POST', headers, body: JSON.stringify({ email, otp }) },
      state.env
    );
    expect(response.status).toBe(200);
    return response.headers
      .getSetCookie()
      .map((value) => value.split(';', 1)[0])
      .join('; ');
  }

  async function call(
    cookie: string,
    method: string,
    path: string,
    body?: unknown,
    env: Env = state.env
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await app.request(
      `${API_ORIGIN}${path}`,
      {
        method,
        headers: {
          cookie,
          origin: APP_ORIGIN,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env
    );
    const text = await response.text();
    return {
      status: response.status,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    };
  }

  /** Turn on an authenticator app for the signed-in user; returns its secret and codes. */
  async function enrollTotp(cookie: string) {
    const setup = await call(cookie, 'POST', '/api/two-factor/totp/setup');
    expect(setup.status).toBe(200);
    const secret = String(setup.body.secret);
    const confirm = await call(cookie, 'POST', '/api/two-factor/totp/confirm', {
      code: await totpCode(secret, state.now),
    });
    expect(confirm.status).toBe(200);
    const recoveryCodes = confirm.body.recoveryCodes as string[];
    expect(recoveryCodes).toHaveLength(10);
    return { secret, recoveryCodes };
  }

  /** The owner's user id (the bootstrap owner signs in first). */
  function userIdOf(email = OWNER): string {
    const row = state.sqlite.prepare('SELECT id FROM users WHERE email = ?').get(email) as
      { id: string } | undefined;
    if (!row) throw new Error(`no user ${email}`);
    return row.id;
  }

  /** The session row id behind a cookie. */
  function sessionIdOf(cookie: string): string {
    const token = decodeURIComponent(/session_token=([^;]+)/.exec(cookie)?.[1] ?? '').split('.')[0];
    const row = state.sqlite.prepare('SELECT id FROM sessions WHERE token = ?').get(token) as
      { id: string } | undefined;
    if (!row) throw new Error('no session for cookie');
    return row.id;
  }

  return {
    app,
    state,
    setup,
    teardown,
    advance,
    signIn,
    call,
    enrollTotp,
    userIdOf,
    sessionIdOf,
  };
}
