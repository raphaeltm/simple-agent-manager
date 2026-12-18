/**
 * Two-factor authentication, end to end: the production `/api/auth` and `/api/two-factor` routes,
 * the real better-auth emailOTP sign-in, the real `@simplewebauthn/server` ceremonies (answered by
 * a software passkey), and a real SQL engine. See `src/services/two-factor/`.
 */
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { createSoftPasskey } from '../helpers/soft-webauthn';
import {
  createAllSchemaTables,
  createDeclaredIndexes,
  createMemoryKv,
  createSqliteD1,
} from '../helpers/sqlite-d1';

const API_ORIGIN = 'https://api.example.com';
const APP_ORIGIN = 'https://app.example.com';
const OWNER = 'owner@example.com';
const START = Date.UTC(2026, 11, 18, 12, 0, 0);

interface SentEmail {
  text: string;
}

function buildApp() {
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

/** A D1 binding whose `.first()` waits for `gate` on statements containing `match`. */
function holdReads(db: D1Database, match: string, gate: Promise<void>): D1Database {
  const passThrough = <T extends object>(target: T, wrap: (key: PropertyKey) => unknown) =>
    new Proxy(target, {
      get(obj, key) {
        const wrapped = wrap(key);
        if (wrapped !== undefined) return wrapped;
        const value = Reflect.get(obj, key) as unknown;
        return typeof value === 'function' ? value.bind(obj) : value;
      },
    });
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

async function totpCode(secret: string, atMs: number): Promise<string> {
  return createOTP(base32.decode(secret), { digits: 6, period: 30 }).hotp(
    Math.floor(atMs / 30_000)
  );
}

describe('two-factor sign-in (vertical slice)', () => {
  let sqlite: Database.Database;
  let env: Env;
  let sent: SentEmail[];
  let now = START;
  const app = buildApp();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    now = START;
    vi.setSystemTime(now);
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    // The two-factor writes rely on their unique indexes (one owner per passkey credential).
    createDeclaredIndexes(sqlite, [
      schema.userPasskeys,
      schema.userRecoveryCodes,
      schema.userTotpFactors,
      schema.userTwoFactorAttempts,
    ]);
    sent = [];
    env = {
      DATABASE: createSqliteD1(sqlite),
      KV: createMemoryKv(),
      BASE_DOMAIN: 'example.com',
      ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
      BOOTSTRAP_OWNER_EMAIL: OWNER,
      AGENT_EMAIL: {
        async send(message: SentEmail) {
          sent.push(message);
          return { messageId: `m-${sent.length}` };
        },
      } as unknown as SendEmail,
    } as Env;
    __resetPlatformConfigCacheForTest();
  });

  afterEach(() => {
    sqlite.close();
    vi.useRealTimers();
  });

  function advance(ms: number) {
    now += ms;
    vi.setSystemTime(now);
  }

  /** A fresh browser: sign in with an emailed code and return its session cookie. */
  async function signIn(email = OWNER): Promise<string> {
    const headers = { 'content-type': 'application/json', origin: APP_ORIGIN };
    await app.request(
      `${API_ORIGIN}/api/auth/email-otp/send-verification-otp`,
      { method: 'POST', headers, body: JSON.stringify({ email, type: 'sign-in' }) },
      env
    );
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));
    const otp = /\b(\d{6})\b/.exec(sent.at(-1)?.text ?? '')?.[1];
    sent = [];
    const response = await app.request(
      `${API_ORIGIN}/api/auth/sign-in/email-otp`,
      { method: 'POST', headers, body: JSON.stringify({ email, otp }) },
      env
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
    body?: unknown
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

  /** Turn on an authenticator app for the signed-in owner; returns its secret and codes. */
  async function enrollTotp(cookie: string) {
    const setup = await call(cookie, 'POST', '/api/two-factor/totp/setup');
    expect(setup.status).toBe(200);
    const secret = String(setup.body.secret);
    expect(String(setup.body.uri)).toContain('otpauth://totp/');
    expect(String(setup.body.uri)).toContain('example.com');
    const confirm = await call(cookie, 'POST', '/api/two-factor/totp/confirm', {
      code: await totpCode(secret, now),
    });
    expect(confirm.status).toBe(200);
    const recoveryCodes = confirm.body.recoveryCodes as string[];
    expect(recoveryCodes).toHaveLength(10);
    return { secret, recoveryCodes };
  }

  /** Refresh a session's second-factor proof with the next code. */
  async function advanceAndStepUp(cookie: string, secret: string) {
    advance(30_000);
    const response = await call(cookie, 'POST', '/api/two-factor/verify/totp', {
      code: await totpCode(secret, now),
    });
    expect(response.status).toBe(200);
  }

  it('leaves sign-in unchanged for an account without a second factor', async () => {
    const cookie = await signIn();
    expect((await call(cookie, 'GET', '/api/auth/me')).status).toBe(200);
    const status = await call(cookie, 'GET', '/api/two-factor');
    expect(status.status).toBe(200);
    expect(status.body.enabled).toBe(false);
  });

  it('requires the authenticator code on the next sign-in, everywhere but the challenge', async () => {
    const first = await signIn();
    const { secret } = await enrollTotp(first);
    // The session that turned two-factor on keeps working.
    expect((await call(first, 'GET', '/api/auth/me')).status).toBe(200);

    advance(60_000);
    const second = await signIn();
    // The new session has proved only the first factor.
    for (const [method, path] of [
      ['GET', '/api/auth/me'],
      ['GET', '/api/auth/api-tokens'],
      ['GET', '/api/two-factor'],
      ['GET', '/api/auth/list-sessions'],
    ] as const) {
      const response = await call(second, method, path);
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(response.body.error ?? response.body.code).toBe('SECOND_FACTOR_REQUIRED');
    }
    // Liveness: the session exists and can read itself and its challenge.
    const session = await call(second, 'GET', '/api/auth/get-session');
    expect(session.status).toBe(200);
    expect((session.body.user as Record<string, unknown>).twoFactorEnabled).toBe(true);
    const challenge = await call(second, 'GET', '/api/two-factor/challenge');
    expect(challenge.body).toMatchObject({
      pending: true,
      methods: { totp: true, passkey: false, recoveryCode: true },
    });

    const wrong = await call(second, 'POST', '/api/two-factor/verify/totp', { code: '000000' });
    expect(wrong.status).toBe(400);
    const right = await call(second, 'POST', '/api/two-factor/verify/totp', {
      code: await totpCode(secret, now),
    });
    expect(right.status).toBe(200);
    expect((await call(second, 'GET', '/api/auth/me')).status).toBe(200);
    expect((await call(second, 'GET', '/api/auth/list-sessions')).status).toBe(200);
  });

  it('refuses a replayed authenticator code', async () => {
    const first = await signIn();
    const { secret } = await enrollTotp(first);
    advance(30_000);
    const code = await totpCode(secret, now);
    const a = await signIn();
    expect((await call(a, 'POST', '/api/two-factor/verify/totp', { code })).status).toBe(200);
    const b = await signIn();
    const replay = await call(b, 'POST', '/api/two-factor/verify/totp', { code });
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('INVALID_SECOND_FACTOR');
    expect((await call(b, 'GET', '/api/auth/me')).status).toBe(403);
  });

  it('accepts each recovery code once', async () => {
    const first = await signIn();
    const { recoveryCodes } = await enrollTotp(first);
    const code = recoveryCodes[0]!.toUpperCase().replace('-', ' ');
    const a = await signIn();
    expect((await call(a, 'POST', '/api/two-factor/verify/recovery-code', { code })).status).toBe(
      200
    );
    expect((await call(a, 'GET', '/api/auth/me')).status).toBe(200);
    const b = await signIn();
    expect((await call(b, 'POST', '/api/two-factor/verify/recovery-code', { code })).status).toBe(
      400
    );
    const status = await call(a, 'GET', '/api/two-factor');
    expect(status.body.recoveryCodesRemaining).toBe(9);
  });

  it('locks verification for the account after too many wrong codes, across sessions', async () => {
    const first = await signIn();
    const { secret } = await enrollTotp(first);
    // Two sessions share one budget: a fresh sign-in does not reset the count.
    const sessions = [await signIn(), await signIn()];
    for (let i = 0; i < 10; i++) {
      const response = await call(sessions[i % 2]!, 'POST', '/api/two-factor/verify/totp', {
        code: '111111',
      });
      expect(response.status).toBe(400);
    }
    advance(30_000);
    const locked = sessions[0]!;
    const blocked = await call(locked, 'POST', '/api/two-factor/verify/totp', {
      code: await totpCode(secret, now),
    });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe('SECOND_FACTOR_LOCKED');
    advance(15 * 60_000);
    const later = await call(locked, 'POST', '/api/two-factor/verify/totp', {
      code: await totpCode(secret, now),
    });
    expect(later.status).toBe(200);
  });

  it('registers a passkey and accepts it as the second factor', async () => {
    const passkey = await createSoftPasskey({ rpId: 'app.example.com', origin: APP_ORIGIN });
    const first = await signIn();
    const options = await call(first, 'POST', '/api/two-factor/passkeys/registration-options');
    expect(options.status).toBe(200);
    const registration = await passkey.register(options.body.options as { challenge: string });
    const created = await call(first, 'POST', '/api/two-factor/passkeys', {
      name: 'Laptop',
      response: registration,
    });
    expect(created.status).toBe(201);
    expect(created.body.recoveryCodes).toHaveLength(10);

    const second = await signIn();
    expect((await call(second, 'GET', '/api/auth/me')).status).toBe(403);
    const auth = await call(second, 'POST', '/api/two-factor/verify/passkey/options');
    const assertion = await passkey.authenticate(auth.body.options as { challenge: string });
    const verified = await call(second, 'POST', '/api/two-factor/verify/passkey', {
      response: assertion,
    });
    expect(verified.status).toBe(200);
    expect((await call(second, 'GET', '/api/auth/me')).status).toBe(200);

    // A challenge is single use: replaying the same assertion fails.
    const third = await signIn();
    await call(third, 'POST', '/api/two-factor/verify/passkey/options');
    const replay = await call(third, 'POST', '/api/two-factor/verify/passkey', {
      response: assertion,
    });
    expect(replay.status).toBe(400);
  });

  it("refuses another account's passkey", async () => {
    const intruderKey = await createSoftPasskey({ rpId: 'app.example.com', origin: APP_ORIGIN });
    const owner = await signIn();
    await enrollTotp(owner);
    // Register the intruder key on a second account.
    sqlite
      .prepare(
        `INSERT INTO users (id, email, email_verified, name, role, status, created_at, updated_at)
         VALUES ('other', 'other@example.com', 1, 'Other', 'user', 'active', 0, 0)`
      )
      .run();
    const other = await signIn('other@example.com');
    const otherOptions = await call(other, 'POST', '/api/two-factor/passkeys/registration-options');
    await call(other, 'POST', '/api/two-factor/passkeys', {
      name: 'Intruder',
      response: await intruderKey.register(otherOptions.body.options as { challenge: string }),
    });

    const pending = await signIn();
    // The owner has no passkey, so no options; forge a challenge row through the owner's own
    // options call being refused, then try the other account's assertion anyway.
    expect((await call(pending, 'POST', '/api/two-factor/verify/passkey/options')).status).toBe(
      400
    );
    const forged = await call(pending, 'POST', '/api/two-factor/verify/passkey', {
      response: await intruderKey.authenticate({ challenge: 'AAAA' }),
    });
    expect(forged.status).toBe(400);
    expect((await call(pending, 'GET', '/api/auth/me')).status).toBe(403);
  });

  it('asks for a recent second factor before removing one, then turns two-factor off', async () => {
    const first = await signIn();
    const { secret } = await enrollTotp(first);
    advance(11 * 60_000);
    const stale = await call(first, 'DELETE', '/api/two-factor/totp');
    expect(stale.status).toBe(403);
    expect(stale.body.error).toBe('SECOND_FACTOR_STEP_UP_REQUIRED');
    expect(
      (
        await call(first, 'POST', '/api/two-factor/verify/totp', {
          code: await totpCode(secret, now),
        })
      ).status
    ).toBe(200);
    expect((await call(first, 'DELETE', '/api/two-factor/totp')).status).toBe(200);
    const status = await call(first, 'GET', '/api/two-factor');
    expect(status.body).toMatchObject({ enabled: false, recoveryCodesRemaining: 0 });
    // The next sign-in no longer asks for a second factor.
    expect((await call(await signIn(), 'GET', '/api/auth/me')).status).toBe(200);
  });

  it('lets a personal access token sign in, but never as a recent second factor', async () => {
    const first = await signIn();
    await enrollTotp(first);
    const minted = await call(first, 'POST', '/api/auth/api-tokens', { name: 'cli' });
    expect(minted.status).toBe(201);
    const login = await app.request(
      `${API_ORIGIN}/api/auth/token-login`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: minted.body.token }),
      },
      env
    );
    expect(login.status).toBe(200);
    const cli = login.headers
      .getSetCookie()
      .map((value) => value.split(';', 1)[0])
      .join('; ');
    expect((await call(cli, 'GET', '/api/auth/me')).status).toBe(200);
    const stepUp = await call(cli, 'DELETE', '/api/two-factor/totp');
    expect(stepUp.status).toBe(403);
    expect(stepUp.body.error).toBe('SECOND_FACTOR_STEP_UP_REQUIRED');
  });

  it('lets a superadmin reset a locked-out user', async () => {
    const admin = await signIn(); // the installer owner is the first superadmin
    sqlite
      .prepare(
        `INSERT INTO users (id, email, email_verified, name, role, status, created_at, updated_at)
         VALUES ('member', 'member@example.com', 1, 'Member', 'user', 'active', 0, 0)`
      )
      .run();
    const member = await signIn('member@example.com');
    await enrollTotp(member);
    const lockedOut = await signIn('member@example.com');
    expect((await call(lockedOut, 'GET', '/api/auth/me')).status).toBe(403);

    // A non-admin cannot reset anyone.
    expect((await call(member, 'POST', '/api/admin/two-factor/users/member/reset')).status).toBe(
      403
    );
    const reset = await call(admin, 'POST', '/api/admin/two-factor/users/member/reset');
    expect(reset.status).toBe(200);
    // The pending session is signed out, never promoted: the person signs in again.
    expect((await call(lockedOut, 'GET', '/api/auth/me')).status).toBe(401);
    expect((await call(await signIn('member@example.com'), 'GET', '/api/auth/me')).status).toBe(
      200
    );
  });

  describe('every session reader refuses a pending session', () => {
    /** An owner with TOTP on, and one pending plus one verified session. */
    async function sessions() {
      const first = await signIn();
      const { secret } = await enrollTotp(first);
      advance(30_000);
      const verified = await signIn();
      expect(
        (
          await call(verified, 'POST', '/api/two-factor/verify/totp', {
            code: await totpCode(secret, now),
          })
        ).status
      ).toBe(200);
      const pending = await signIn();
      return { pending, verified };
    }

    it('CLI device approval', async () => {
      const { pending, verified } = await sessions();
      const start = async () => {
        const res = await app.request(
          `${API_ORIGIN}/api/auth/device/code`,
          { method: 'POST', headers: { 'CF-Connecting-IP': '203.0.113.9' } },
          env
        );
        return String(((await res.json()) as { userCode: string }).userCode);
      };
      const refused = await call(pending, 'POST', '/api/auth/device/approve', {
        userCode: await start(),
      });
      expect(refused.status).toBe(403);
      expect(refused.body.error).toBe('SECOND_FACTOR_REQUIRED');
      const approved = await call(verified, 'POST', '/api/auth/device/approve', {
        userCode: await start(),
      });
      expect(approved.status).toBe(200);
    });

    it('workspace subdomain proxy', async () => {
      const { pending, verified } = await sessions();
      const open = (cookie: string) =>
        app.request(
          'https://ws-01arz3ndektsv4rrffq69g5fav.example.com/',
          { headers: { cookie } },
          env
        );
      // Pending: treated as signed out, so no session identity reaches the workspace lookup.
      expect((await open(pending)).status).toBe(401);
      // Verified: the session is accepted and the lookup runs (no such workspace here).
      expect((await open(verified)).status).toBe(404);
    });

    it('account-link request', async () => {
      const { pending, verified } = await sessions();
      const refused = await call(pending, 'POST', '/api/auth/account-link/request', {
        provider: 'github',
      });
      expect(refused.status).toBe(403);
      expect(refused.body.error).toBe('SECOND_FACTOR_REQUIRED');
      const accepted = await call(verified, 'POST', '/api/auth/account-link/request', {
        provider: 'github',
      });
      expect(accepted.body.error).not.toBe('SECOND_FACTOR_REQUIRED');
    });

    it('optionalAuth treats a pending session as signed out', async () => {
      const { pending, verified } = await sessions();
      expect((await call(pending, 'GET', '/api/test/optional-auth')).body).toEqual({
        signedIn: false,
      });
      expect((await call(verified, 'GET', '/api/test/optional-auth')).body).toEqual({
        signedIn: true,
      });
    });

    it('BetterAuth account endpoints such as link-social', async () => {
      const { pending, verified } = await sessions();
      const body = { provider: 'github', callbackURL: `${APP_ORIGIN}/settings` };
      const refused = await call(pending, 'POST', '/api/auth/link-social', body);
      expect(refused.status).toBe(403);
      expect(refused.body.error).toBe('SECOND_FACTOR_REQUIRED');
      const other = await call(verified, 'POST', '/api/auth/link-social', body);
      expect(other.body.error).not.toBe('SECOND_FACTOR_REQUIRED');
    });
  });

  it("refuses another account's passkey signing this account's real challenge", async () => {
    const ownerKey = await createSoftPasskey({ rpId: 'app.example.com', origin: APP_ORIGIN });
    const intruderKey = await createSoftPasskey({ rpId: 'app.example.com', origin: APP_ORIGIN });
    const register = async (cookie: string, key: typeof ownerKey, name: string) => {
      const options = await call(cookie, 'POST', '/api/two-factor/passkeys/registration-options');
      const created = await call(cookie, 'POST', '/api/two-factor/passkeys', {
        name,
        response: await key.register(options.body.options as { challenge: string }),
      });
      expect(created.status).toBe(201);
      return String(created.body.id);
    };
    const owner = await signIn();
    const { secret } = await enrollTotp(owner);
    await advanceAndStepUp(owner, secret);
    const ownerPasskeyId = await register(owner, ownerKey, 'Owner laptop');
    sqlite
      .prepare(
        `INSERT INTO users (id, email, email_verified, name, role, status, created_at, updated_at)
         VALUES ('other', 'other@example.com', 1, 'Other', 'user', 'active', 0, 0)`
      )
      .run();
    const other = await signIn('other@example.com');
    await register(other, intruderKey, 'Intruder');

    const pending = await signIn();
    const options = await call(pending, 'POST', '/api/two-factor/verify/passkey/options');
    expect(options.status).toBe(200);
    const forged = await call(pending, 'POST', '/api/two-factor/verify/passkey', {
      response: await intruderKey.authenticate(options.body.options as { challenge: string }),
    });
    expect(forged.status).toBe(400);
    expect((await call(pending, 'GET', '/api/auth/me')).status).toBe(403);

    // Owner-path control: the owner's own key on a fresh challenge succeeds.
    const fresh = await call(pending, 'POST', '/api/two-factor/verify/passkey/options');
    const ok = await call(pending, 'POST', '/api/two-factor/verify/passkey', {
      response: await ownerKey.authenticate(fresh.body.options as { challenge: string }),
    });
    expect(ok.status).toBe(200);
    expect((await call(pending, 'GET', '/api/auth/me')).status).toBe(200);

    // Another account cannot delete the owner's passkey by id.
    const crossDelete = await call(other, 'DELETE', `/api/two-factor/passkeys/${ownerPasskeyId}`);
    expect(crossDelete.status).toBe(404);
    const status = await call(owner, 'GET', '/api/two-factor');
    expect((status.body.passkeys as Array<{ id: string }>).map((p) => p.id)).toContain(
      ownerPasskeyId
    );
  });

  it('asks for a recent second factor before every factor change', async () => {
    const first = await signIn();
    await enrollTotp(first);
    advance(11 * 60_000);
    for (const [method, path] of [
      ['POST', '/api/two-factor/recovery-codes'],
      ['POST', '/api/two-factor/passkeys/registration-options'],
      ['DELETE', '/api/two-factor/passkeys/anything'],
      ['DELETE', '/api/two-factor/totp'],
    ] as const) {
      const response = await call(first, method, path);
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(response.body.error).toBe('SECOND_FACTOR_STEP_UP_REQUIRED');
    }
  });

  it('parallel wrong codes cannot spend more than the attempt budget', async () => {
    const first = await signIn();
    await enrollTotp(first);
    const pending = await signIn();
    // Own the ordering (rule 62): every request that gets as far as reading the TOTP secret waits
    // there until all 15 have been dispatched. A check-then-act lockout lets all 15 through the
    // "not locked" read before any failure is recorded; a reservation refuses the extra 5 first.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    env = {
      ...env,
      DATABASE: holdReads(env.DATABASE, 'FROM user_totp_factors WHERE user_id', gate),
    };
    const inFlight = Promise.all(
      Array.from({ length: 15 }, () =>
        call(pending, 'POST', '/api/two-factor/verify/totp', { code: '111111' })
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    const statuses = (await inFlight).map((r) => r.status);
    expect(statuses.filter((s) => s === 400)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
  });

  it('two enrollments at once issue one set of recovery codes', async () => {
    const passkey = await createSoftPasskey({ rpId: 'app.example.com', origin: APP_ORIGIN });
    const cookie = await signIn();
    const setup = await call(cookie, 'POST', '/api/two-factor/totp/setup');
    const options = await call(cookie, 'POST', '/api/two-factor/passkeys/registration-options');
    const [totp, key] = await Promise.all([
      call(cookie, 'POST', '/api/two-factor/totp/confirm', {
        code: await totpCode(String(setup.body.secret), now),
      }),
      call(cookie, 'POST', '/api/two-factor/passkeys', {
        name: 'Laptop',
        response: await passkey.register(options.body.options as { challenge: string }),
      }),
    ]);
    expect(totp.status).toBe(200);
    expect(key.status).toBe(201);
    const issued = [totp.body.recoveryCodes, key.body.recoveryCodes].filter(Boolean);
    expect(issued).toHaveLength(1);
    const status = await call(cookie, 'GET', '/api/two-factor');
    expect(status.body).toMatchObject({ enabled: true, recoveryCodesRemaining: 10 });
  });

  it('refuses a passkey made for the bare domain instead of the app host', async () => {
    const wrongRp = await createSoftPasskey({ rpId: 'example.com', origin: APP_ORIGIN });
    const cookie = await signIn();
    const options = await call(cookie, 'POST', '/api/two-factor/passkeys/registration-options');
    const created = await call(cookie, 'POST', '/api/two-factor/passkeys', {
      name: 'Wrong relying party',
      response: await wrongRp.register(options.body.options as { challenge: string }),
    });
    expect(created.status).toBe(400);
  });

  it('removing the last factor signs out sessions still waiting for it', async () => {
    const first = await signIn();
    await enrollTotp(first);
    const pending = await signIn();
    expect((await call(pending, 'GET', '/api/auth/me')).status).toBe(403);
    expect((await call(first, 'DELETE', '/api/two-factor/totp')).status).toBe(200);
    // Not promoted to signed in by two-factor turning off.
    expect((await call(pending, 'GET', '/api/auth/me')).status).toBe(401);
    // Liveness: the session that removed it is still signed in.
    expect((await call(first, 'GET', '/api/auth/me')).status).toBe(200);
  });

  it('refuses two-factor writes from another origin, such as a workspace page', async () => {
    const cookie = await signIn();
    const foreign = await app.request(
      `${API_ORIGIN}/api/two-factor/totp/setup`,
      { method: 'POST', headers: { cookie, origin: 'https://ws-01abc--3000.example.com' } },
      env
    );
    expect(foreign.status).toBe(403);
    expect((await call(cookie, 'POST', '/api/two-factor/totp/setup')).status).toBe(200);
  });

  it('a lockout does not block signing in with a passkey', async () => {
    const passkey = await createSoftPasskey({ rpId: 'app.example.com', origin: APP_ORIGIN });
    const first = await signIn();
    const options = await call(first, 'POST', '/api/two-factor/passkeys/registration-options');
    await call(first, 'POST', '/api/two-factor/passkeys', {
      name: 'Laptop',
      response: await passkey.register(options.body.options as { challenge: string }),
    });
    const pending = await signIn();
    for (let i = 0; i < 10; i++) {
      await call(pending, 'POST', '/api/two-factor/verify/recovery-code', { code: 'wrong-guess' });
    }
    const locked = await call(pending, 'POST', '/api/two-factor/verify/recovery-code', {
      code: 'wrong-guess',
    });
    expect(locked.status).toBe(429);
    const auth = await call(pending, 'POST', '/api/two-factor/verify/passkey/options');
    const ok = await call(pending, 'POST', '/api/two-factor/verify/passkey', {
      response: await passkey.authenticate(auth.body.options as { challenge: string }),
    });
    expect(ok.status).toBe(200);
  });

  it('an authenticator setup expires if not confirmed in one sitting', async () => {
    const cookie = await signIn();
    const setup = await call(cookie, 'POST', '/api/two-factor/totp/setup');
    advance(11 * 60_000);
    const late = await call(cookie, 'POST', '/api/two-factor/totp/confirm', {
      code: await totpCode(String(setup.body.secret), now),
    });
    expect(late.status).toBe(400);
    expect((await call(cookie, 'GET', '/api/two-factor')).body.enabled).toBe(false);
  });
});
