/**
 * Two-factor writes that race each other, each driven through the production routes on a real SQL
 * engine with the competing write landed at the exact gap between a request's checks and its
 * commit (`interceptBefore`, `holdReads`). Every attack case has an owner-path control.
 * Review findings on PR #3173; see `src/services/two-factor/factors.ts` and `passkeys.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import { removePasskey, removeTotp, resetTwoFactor } from '../../src/services/two-factor/factors';
import { createSoftPasskey } from '../helpers/soft-webauthn';
import {
  APP_ORIGIN,
  createTwoFactorHarness,
  holdReads,
  interceptBefore,
  totpCode,
} from '../helpers/two-factor-harness';

describe('two-factor races', () => {
  const h = createTwoFactorHarness();
  beforeEach(h.setup);
  afterEach(h.teardown);

  const newPasskey = (countsSignatures = true) =>
    createSoftPasskey({ rpId: 'app.example.com', origin: APP_ORIGIN, countsSignatures });
  const count = (sql: string, ...params: unknown[]) =>
    (h.state.sqlite.prepare(sql).get(...params) as { n: number }).n;
  const withDatabase = (database: D1Database): Env => ({ ...h.state.env, DATABASE: database });
  const enabled = (userId: string) =>
    count('SELECT two_factor_enabled AS n FROM users WHERE id = ?', userId);
  const verifiedAt = (cookie: string) =>
    (
      h.state.sqlite
        .prepare('SELECT two_factor_verified_at AS v FROM sessions WHERE id = ?')
        .get(h.sessionIdOf(cookie)) as { v: number | null }
    ).v;

  function addMember(id = 'member', email = 'member@example.com') {
    h.state.sqlite
      .prepare(
        `INSERT INTO users (id, email, email_verified, name, role, status, created_at, updated_at)
         VALUES (?, ?, 1, 'Member', 'user', 'active', 0, 0)`
      )
      .run(id, email);
    return { id, email };
  }

  async function registerPasskey(cookie: string, passkey: Awaited<ReturnType<typeof newPasskey>>) {
    const options = await h.call(cookie, 'POST', '/api/two-factor/passkeys/registration-options');
    expect(options.status).toBe(200);
    return passkey.register(options.body.options as { challenge: string });
  }

  async function assertWith(cookie: string, passkey: Awaited<ReturnType<typeof newPasskey>>) {
    const options = await h.call(cookie, 'POST', '/api/two-factor/verify/passkey/options');
    expect(options.status).toBe(200);
    return passkey.authenticate(options.body.options as { challenge: string });
  }

  describe('passkey enrollment is one transaction, fenced by the asking session', () => {
    it('a reset that commits while a passkey is being added wins', async () => {
      await h.signIn(); // the bootstrap owner, so the member is an ordinary user
      const member = addMember();
      const cookie = await h.signIn(member.email);
      const passkey = await newPasskey();
      const registration = await registerPasskey(cookie, passkey);

      const racing = interceptBefore(h.state.env.DATABASE, 'INSERT INTO user_passkeys', () =>
        resetTwoFactor(h.state.env, member.id)
      );
      const created = await h.call(
        cookie,
        'POST',
        '/api/two-factor/passkeys',
        { name: 'Laptop', response: registration },
        withDatabase(racing)
      );
      expect(created.status).toBe(409);
      expect(count('SELECT COUNT(*) AS n FROM user_passkeys WHERE user_id = ?', member.id)).toBe(0);
      expect(
        count('SELECT COUNT(*) AS n FROM user_recovery_codes WHERE user_id = ?', member.id)
      ).toBe(0);
      expect(enabled(member.id)).toBe(0);

      // Owner-path control: the same flow with no reset in the gap enrolls.
      const again = await h.signIn(member.email);
      const control = await h.call(again, 'POST', '/api/two-factor/passkeys', {
        name: 'Laptop',
        response: await registerPasskey(again, passkey),
      });
      expect(control.status).toBe(201);
      expect(enabled(member.id)).toBe(1);
    });

    it('a failure while enrolling leaves no stored passkey, so the same key can be added again', async () => {
      const cookie = await h.signIn();
      const userId = h.userIdOf();
      const passkey = await newPasskey();
      const registration = await registerPasskey(cookie, passkey);

      const failing = interceptBefore(
        h.state.env.DATABASE,
        'INSERT INTO user_recovery_codes',
        () => {
          throw new Error('worker died mid-enrollment');
        }
      );
      const created = await h.call(
        cookie,
        'POST',
        '/api/two-factor/passkeys',
        { name: 'Laptop', response: registration },
        withDatabase(failing)
      );
      expect(created.status).toBe(500);
      expect(count('SELECT COUNT(*) AS n FROM user_passkeys WHERE user_id = ?', userId)).toBe(0);
      expect(enabled(userId)).toBe(0);

      // The same authenticator registers on retry (a stored half-enrollment would be a duplicate).
      const retry = await h.call(cookie, 'POST', '/api/two-factor/passkeys', {
        name: 'Laptop',
        response: await registerPasskey(cookie, passkey),
      });
      expect(retry.status).toBe(201);
      expect(retry.body.recoveryCodes).toHaveLength(10);
      expect(enabled(userId)).toBe(1);
    });
  });

  describe('passkey assertions bind to the stored passkey row', () => {
    async function ownerWithPasskey(countsSignatures = true) {
      const first = await h.signIn();
      const { secret } = await h.enrollTotp(first);
      const passkey = await newPasskey(countsSignatures);
      const created = await h.call(first, 'POST', '/api/two-factor/passkeys', {
        name: 'Phone',
        response: await registerPasskey(first, passkey),
      });
      expect(created.status).toBe(201);
      return { first, secret, passkey, passkeyId: String(created.body.id) };
    }

    it('a passkey removed while its assertion is being checked does not verify the session', async () => {
      const { passkey, passkeyId } = await ownerWithPasskey();
      const userId = h.userIdOf();

      // Owner-path control: the passkey verifies a pending session.
      const control = await h.signIn();
      const ok = await h.call(control, 'POST', '/api/two-factor/verify/passkey', {
        response: await assertWith(control, passkey),
      });
      expect(ok.status).toBe(200);

      const pending = await h.signIn();
      const assertion = await assertWith(pending, passkey);
      const racing = interceptBefore(h.state.env.DATABASE, 'UPDATE user_passkeys SET counter', () =>
        removePasskey(h.state.env, userId, passkeyId)
      );
      const verified = await h.call(
        pending,
        'POST',
        '/api/two-factor/verify/passkey',
        { response: assertion },
        withDatabase(racing)
      );
      expect(verified.status).toBe(400);
      // Still pending: the authenticator app remains, so two-factor is still on.
      expect(enabled(userId)).toBe(1);
      expect((await h.call(pending, 'GET', '/api/auth/me')).status).toBe(403);
    });

    it('a concurrent assertion cannot move the stored counter backwards', async () => {
      const { passkey, passkeyId } = await ownerWithPasskey();
      const pending = await h.signIn();
      const assertion = await assertWith(pending, passkey); // counter 1
      const racing = interceptBefore(
        h.state.env.DATABASE,
        'UPDATE user_passkeys SET counter',
        () => {
          // Another session's assertion with a higher counter landed first.
          h.state.sqlite
            .prepare('UPDATE user_passkeys SET counter = 5 WHERE id = ?')
            .run(passkeyId);
        }
      );
      const verified = await h.call(
        pending,
        'POST',
        '/api/two-factor/verify/passkey',
        { response: assertion },
        withDatabase(racing)
      );
      expect(verified.status).toBe(400);
      expect(count('SELECT counter AS n FROM user_passkeys WHERE id = ?', passkeyId)).toBe(5);
    });

    it('an authenticator that always reports 0 keeps working', async () => {
      const { passkey, passkeyId } = await ownerWithPasskey(false);
      for (const cookie of [await h.signIn(), await h.signIn()]) {
        const verified = await h.call(cookie, 'POST', '/api/two-factor/verify/passkey', {
          response: await assertWith(cookie, passkey),
        });
        expect(verified.status).toBe(200);
      }
      expect(count('SELECT counter AS n FROM user_passkeys WHERE id = ?', passkeyId)).toBe(0);
    });
  });

  it('a code from an authenticator replaced mid-check is not accepted', async () => {
    const first = await h.signIn();
    const { secret } = await h.enrollTotp(first);
    const userId = h.userIdOf();

    // Owner-path control: a fresh code verifies a pending session.
    h.advance(30_000);
    const control = await h.signIn();
    const ok = await h.call(control, 'POST', '/api/two-factor/verify/totp', {
      code: await totpCode(secret, h.state.now),
    });
    expect(ok.status).toBe(200);

    h.advance(30_000);
    const pending = await h.signIn();
    const racing = interceptBefore(
      h.state.env.DATABASE,
      'UPDATE user_totp_factors SET last_used_step',
      () => {
        // The app was removed and a new one set up while this request decrypted the old secret.
        h.state.sqlite
          .prepare(
            `UPDATE user_totp_factors SET secret_ciphertext = 'replaced', secret_iv = 'replaced',
               last_used_step = NULL WHERE user_id = ?`
          )
          .run(userId);
      }
    );
    const verified = await h.call(
      pending,
      'POST',
      '/api/two-factor/verify/totp',
      { code: await totpCode(secret, h.state.now) },
      withDatabase(racing)
    );
    expect(verified.status).toBe(400);
    expect(
      h.state.sqlite
        .prepare('SELECT last_used_step AS s FROM user_totp_factors WHERE user_id = ?')
        .get(userId)
    ).toEqual({ s: null });
    expect((await h.call(pending, 'GET', '/api/auth/me')).status).toBe(403);
  });

  it('a recovery code is not spent when the session could not be marked', async () => {
    const first = await h.signIn();
    const { recoveryCodes } = await h.enrollTotp(first);
    const code = recoveryCodes[0]!;
    const pending = await h.signIn();

    const dying = interceptBefore(
      h.state.env.DATABASE,
      'UPDATE sessions SET two_factor_verified_at',
      () => {
        throw new Error('worker died before the session was marked');
      }
    );
    const failed = await h.call(
      pending,
      'POST',
      '/api/two-factor/verify/recovery-code',
      { code },
      withDatabase(dying)
    );
    expect(failed.status).toBe(500);
    expect((await h.call(pending, 'GET', '/api/auth/me')).status).toBe(403);

    // The same code still works: spending it and granting the session are one transaction.
    const retry = await h.call(pending, 'POST', '/api/two-factor/verify/recovery-code', { code });
    expect(retry.status).toBe(200);
    expect((await h.call(pending, 'GET', '/api/auth/me')).status).toBe(200);
    expect((await h.call(pending, 'GET', '/api/two-factor')).body.recoveryCodesRemaining).toBe(9);
  });

  it('new recovery codes are refused once the last factor is removed mid-request', async () => {
    const first = await h.signIn();
    await h.enrollTotp(first);
    const userId = h.userIdOf();

    // Owner-path control: regenerating with two-factor on issues a fresh set.
    const control = await h.call(first, 'POST', '/api/two-factor/recovery-codes');
    expect(control.status).toBe(200);
    expect(control.body.recoveryCodes).toHaveLength(10);

    const racing = interceptBefore(h.state.env.DATABASE, 'INSERT INTO user_recovery_codes', () =>
      removeTotp(h.state.env, userId)
    );
    const refused = await h.call(
      first,
      'POST',
      '/api/two-factor/recovery-codes',
      undefined,
      withDatabase(racing)
    );
    expect(refused.status).toBe(400);
    expect(enabled(userId)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM user_recovery_codes WHERE user_id = ?', userId)).toBe(
      0
    );
  });

  it('only the confirmation that wins marks its session', async () => {
    const a = await h.signIn();
    const b = await h.signIn();
    const setup = await h.call(a, 'POST', '/api/two-factor/totp/setup');
    const code = await totpCode(String(setup.body.secret), h.state.now);

    // Both confirmations read the unconfirmed setup before either commits, in the same millisecond.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = 0;
    const held = withDatabase(
      holdReads(h.state.env.DATABASE, 'FROM user_totp_factors WHERE user_id', gate, () => {
        waiting += 1;
      })
    );
    const racing = Promise.all([
      h.call(a, 'POST', '/api/two-factor/totp/confirm', { code }, held),
      h.call(b, 'POST', '/api/two-factor/totp/confirm', { code }, held),
    ]);
    await vi.waitFor(() => expect(waiting).toBe(2));
    release();
    const [first, second] = await racing;

    expect([first.status, second.status].sort()).toEqual([200, 400]);
    const [winner, loser] = first.status === 200 ? [a, b] : [b, a];
    expect(verifiedAt(winner)).not.toBeNull();
    // The loser was told the setup expired; its session must not be marked by the winner's row.
    expect(verifiedAt(loser)).toBeNull();
  });
});
