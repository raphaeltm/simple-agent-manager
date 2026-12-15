import type { DBAdapter } from 'better-auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';

const mocks = vi.hoisted(() => ({ createAuth: vi.fn(), settings: vi.fn() }));
vi.mock('../../../src/auth', () => ({ createAuth: mocks.createAuth }));
vi.mock('../../../src/services/admin-settings', () => ({
  resolveAdminSettingDetailsMany: mocks.settings,
}));
import { createRequestScopedD1 } from '../../../src/lib/d1-session';
import { AppError } from '../../../src/middleware/error';
import { readAuthSession, withAuthReadDeadline } from '../../../src/services/read-auth-session';
import {
  type SessionReadRecovery,
  withSessionLookupRecovery,
} from '../../../src/services/session-lookup-recovery';

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.settings.mockResolvedValue([{ value: 100 }, { value: 2 }]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const env = { DATABASE: {} } as Env;
const request = () => new Request('https://api.example.com/api/auth/get-session');

describe('bounded session reads', () => {
  it('retries a stalled handler and returns the subsequent real session response', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.createAuth
      .mockResolvedValueOnce({ handler: () => new Promise(() => undefined) })
      .mockResolvedValueOnce({ handler: () => Response.json({ user: { id: 'current' } }) });
    const result = readAuthSession(env, request());
    await vi.advanceTimersByTimeAsync(101);
    expect(await (await result).json()).toEqual({ user: { id: 'current' } });
    expect(mocks.createAuth).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });
  it('bounds all attempts, returning an unavailable error rather than null session', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.createAuth.mockImplementation(() => new Promise(() => undefined));
    const result = readAuthSession(env, request());
    await vi.advanceTimersByTimeAsync(201);
    const response = await result;
    expect(response.status).toBe(503);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ error: 'AUTH_UNAVAILABLE' });
    expect(mocks.createAuth).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      event: 'auth_read.unavailable',
      failureKind: 'deadline',
      attemptsUsed: 2,
      sessionLookups: 0,
    });
  });
  it('bounds settings bootstrap and still permits recovery through the default budget', async () => {
    mocks.settings.mockImplementation(() => new Promise(() => undefined));
    mocks.createAuth.mockResolvedValue({
      handler: () => Response.json({ user: { id: 'recovered' } }),
    });
    const result = readAuthSession(env, request());
    await vi.advanceTimersByTimeAsync(5001);
    expect(await (await result).json()).toEqual({ user: { id: 'recovered' } });
  });
  it.each([401, 403])('returns denial HTTP%s unchanged without retrying', async (status) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.createAuth.mockResolvedValue({ handler: () => new Response('denied', { status }) });
    const response = await readAuthSession(env, request());
    expect(response.status).toBe(status);
    expect(await response.text()).toBe('denied');
    expect(mocks.createAuth).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });
  it('does not swallow caller cancellation or start a retry', async () => {
    const controller = new AbortController();
    mocks.createAuth.mockImplementation(() => new Promise(() => undefined));
    const result = readAuthSession(env, new Request(request(), { signal: controller.signal }));
    const rejected = expect(result).rejects.toThrow('leave');
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error('leave'));
    await rejected;
    expect(mocks.createAuth).toHaveBeenCalledOnce();
  });

  it.each(['deadline', 'caller cancellation'] as const)(
    'does not retry a late transient lookup after %s',
    async (ending) => {
      let rejectLookup!: (error: Error) => void;
      const pendingLookup = new Promise<never>((_, reject) => {
        rejectLookup = reject;
      });
      const firstLookup = vi
        .fn<DBAdapter['findOne']>()
        .mockImplementationOnce(() => pendingLookup)
        .mockResolvedValue({ user: { id: 'late' } });
      const nextLookup = vi
        .fn<DBAdapter['findOne']>()
        .mockResolvedValue({ user: { id: 'current' } });
      let instance = 0;
      mocks.createAuth.mockImplementation(
        async (_readEnv: Env, options: { sessionReadRecovery: SessionReadRecovery }) => {
          const findOne = instance++ === 0 ? firstLookup : nextLookup;
          // This handler only uses findOne; the production retry wrapper still runs unchanged.
          const adapter = withSessionLookupRecovery(
            { findOne } as DBAdapter,
            options.sessionReadRecovery
          );
          return {
            handler: async () =>
              Response.json(
                await adapter.findOne({
                  model: 'session',
                  join: { user: true },
                  where: [{ field: 'token', value: 'test-token' }],
                })
              ),
          };
        }
      );
      const controller = new AbortController();
      if (ending === 'caller cancellation') {
        // Cancellation during settings bootstrap never reaches the outer retry-loop catch.
        // The adapter must inherit the caller signal directly, independently of timeout cleanup.
        mocks.settings.mockImplementation(() => new Promise(() => undefined));
      }
      const result = readAuthSession(env, new Request(request(), { signal: controller.signal }));
      // Attach rejection handling before triggering cancellation.
      const outcome = result.then(
        (response) => ({ response }),
        (error: unknown) => ({ error })
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(firstLookup).toHaveBeenCalledOnce();

      if (ending === 'deadline') {
        await vi.advanceTimersByTimeAsync(101);
        const completed = await outcome;
        expect('response' in completed && (await completed.response.json())).toEqual({
          user: { id: 'current' },
        });
        expect(nextLookup).toHaveBeenCalledOnce();
      } else {
        const reason = new Error('left page');
        controller.abort(reason);
        expect(await outcome).toEqual({ error: reason });
        expect(nextLookup).not.toHaveBeenCalled();
      }

      // D1 cannot cancel an issued query. Its late error must not submit another one.
      rejectLookup(new Error('D1_ERROR: Network connection lost.'));
      await vi.advanceTimersByTimeAsync(0);
      expect(firstLookup).toHaveBeenCalledOnce();
      expect(mocks.createAuth).toHaveBeenCalledTimes(ending === 'deadline' ? 2 : 1);
    }
  );

  it('does not retry the expired first lookup when settings resolve after its deadline', async () => {
    let resolveSettings!: (settings: { value: number }[]) => void;
    mocks.settings.mockImplementation(
      () =>
        new Promise<{ value: number }[]>((resolve) => {
          resolveSettings = resolve;
        })
    );
    const firstLookup = vi
      .fn<DBAdapter['findOne']>()
      .mockRejectedValueOnce(new Error('D1_ERROR: Network connection lost.'))
      .mockResolvedValue({ user: { id: 'expired-attempt' } });
    const nextLookup = vi.fn<DBAdapter['findOne']>().mockResolvedValue({ user: { id: 'current' } });
    let instance = 0;
    mocks.createAuth.mockImplementation(
      async (_readEnv: Env, options: { sessionReadRecovery: SessionReadRecovery }) => {
        // Only findOne is used; keep the actual adapter recovery and deadline composition.
        const adapter = withSessionLookupRecovery(
          { findOne: instance++ === 0 ? firstLookup : nextLookup } as DBAdapter,
          options.sessionReadRecovery
        );
        return {
          handler: async () =>
            Response.json(
              await adapter.findOne({
                model: 'session',
                join: { user: true },
                where: [{ field: 'token', value: 'test-token' }],
              })
            ),
        };
      }
    );

    const result = readAuthSession(env, request());
    await vi.advanceTimersByTimeAsync(101);
    expect(firstLookup).toHaveBeenCalledOnce();
    resolveSettings([{ value: 100 }, { value: 2 }]);
    await vi.advanceTimersByTimeAsync(2);

    expect(firstLookup).toHaveBeenCalledOnce();
    expect(await (await result).json()).toEqual({ user: { id: 'current' } });
    expect(nextLookup).toHaveBeenCalledOnce();
  });

  it.each([1, 2])(
    'preserves a completed first session when delayed settings supply a %i-attempt budget',
    async (attempts) => {
      let resolveSettings!: (settings: { value: number }[]) => void;
      mocks.settings.mockImplementation(
        () =>
          new Promise<{ value: number }[]>((resolve) => {
            resolveSettings = resolve;
          })
      );
      const firstHandler = vi.fn(async () => Response.json({ user: { id: 'first-session' } }));
      const retryHandler = vi.fn(async () => Response.json({ user: { id: 'unexpected-retry' } }));
      mocks.createAuth
        .mockResolvedValueOnce({ handler: firstHandler })
        .mockResolvedValue({ handler: retryHandler });

      const result = readAuthSession(env, request());
      await vi.advanceTimersByTimeAsync(101);
      // Session work finished before settings resolved, within the bootstrap's own budget.
      expect(firstHandler).toHaveBeenCalledOnce();
      resolveSettings([{ value: 100 }, { value: attempts }]);
      await vi.advanceTimersByTimeAsync(2);

      const response = await result;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ user: { id: 'first-session' } });
      expect(mocks.createAuth).toHaveBeenCalledOnce();
      expect(retryHandler).not.toHaveBeenCalled();
    }
  );

  it.each(['success', 'persistent transient failure', 'stalled'] as const)(
    'shares three lookup attempts across transient and timeout recovery: %s',
    async (outcome) => {
      mocks.settings.mockResolvedValue([{ value: 100 }, { value: 3 }]);
      const lookup = vi
        .fn<DBAdapter['findOne']>()
        // The native RPC stream-disconnect form spends the same shared budget as a lost connection.
        .mockRejectedValueOnce(
          new Error('D1_ERROR: ReadableStream received over RPC disconnected prematurely.')
        )
        .mockImplementationOnce(() => new Promise(() => undefined));
      if (outcome === 'success') {
        lookup.mockResolvedValue({ user: { id: 'third-lookup' } });
      } else if (outcome === 'persistent transient failure') {
        lookup.mockRejectedValue(new Error('D1_ERROR: Network connection lost.'));
      } else {
        lookup.mockImplementation(() => new Promise(() => undefined));
      }
      mocks.createAuth.mockImplementation(
        async (_readEnv: Env, options: { sessionReadRecovery: SessionReadRecovery }) => {
          // Each outer attempt gets its own wrapper but must reserve from one request budget.
          const adapter = withSessionLookupRecovery(
            { findOne: lookup } as DBAdapter,
            options.sessionReadRecovery
          );
          return {
            handler: async () =>
              Response.json(
                await adapter.findOne({
                  model: 'session',
                  join: { user: true },
                  where: [{ field: 'token', value: 'test-token' }],
                })
              ),
          };
        }
      );

      const result = readAuthSession(env, request());
      await vi.advanceTimersByTimeAsync(0);
      // The first instance consumed one transient failure and started one stalled read.
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(mocks.createAuth).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(301);
      const response = await result;

      expect(lookup).toHaveBeenCalledTimes(3);
      expect(mocks.createAuth.mock.calls.length).toBeGreaterThanOrEqual(2);
      if (outcome === 'success') {
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ user: { id: 'third-lookup' } });
      } else {
        expect(response.status).toBeGreaterThanOrEqual(500);
      }
    }
  );
});

it.each([
  ['disabled', 0],
  ['first-primary', 2],
] as const)('preserves D1 session mode %s while retrying', async (mode, expectedSessions) => {
  const sessionPrepare = vi.fn(() => ({}));
  const raw = {
    prepare: vi.fn(() => ({})),
    withSession: vi.fn(() => ({ prepare: sessionPrepare })),
  } as unknown as D1Database;
  const original = createRequestScopedD1(raw, mode);
  let calls = 0;
  mocks.createAuth.mockImplementation(async (readEnv: Env) => {
    readEnv.DATABASE.prepare('SELECT 1');
    calls++;
    return {
      handler: () =>
        calls === 1 ? new Promise(() => undefined) : Response.json({ user: { id: 'fresh' } }),
    };
  });
  const result = readAuthSession({ DATABASE: original, D1_SESSION_MODE: mode } as Env, request());
  await vi.advanceTimersByTimeAsync(101);
  expect((await result).status).toBe(200);
  expect(raw.withSession).toHaveBeenCalledTimes(expectedSessions);
  const retryDatabase = mocks.createAuth.mock.calls[1]![0].DATABASE;
  if (mode === 'disabled') expect(retryDatabase).toBe(raw);
  else expect(retryDatabase).not.toBe(original);
});

it('preserves a thrown authorization denial without converting it to an outage', async () => {
  mocks.createAuth.mockResolvedValue({});
  const denial = new AppError(403, 'FORBIDDEN', 'Denied');
  await expect(
    withAuthReadDeadline(env, request(), async () => {
      throw denial;
    })
  ).rejects.toBe(denial);
  expect(mocks.createAuth).toHaveBeenCalledOnce();
});
