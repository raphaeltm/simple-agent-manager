/**
 * auth middleware — behavioral tests for `resolveSessionStatus`.
 *
 * `resolveSessionStatus` is module-private (not exported), so it is exercised
 * through the public `requireAuth` / `optionalAuth` middleware that call it when
 * projecting a BetterAuth session onto the request `auth` context.
 *
 * The function exists because `'system'` is the status of internal sentinel rows
 * (e.g. the system user `system_anonymous_trials`, seeded by migration 0043). `status` is an
 * input:false additionalField — only migrations write 'system' — so a real,
 * OAuth-authenticated request must never carry it. If a live session does, that is
 * an anomaly: the middleware logs `auth.system_status_anomaly` and falls back to the
 * least-privileged status ('pending') rather than coercing it to 'active' and
 * granting access. These tests assert each branch:
 *   1. 'system' -> 'pending' + a logged anomaly
 *   2. non-string -> 'active' (the safe default for absent/legacy status fields)
 *   3. any other string -> passed through verbatim
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../../src/auth', () => ({
  createAuth: vi.fn(() => ({
    api: { getSession: mocks.getSession },
  })),
}));

vi.mock('../../../src/lib/logger', () => ({
  createModuleLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: mocks.warn,
    error: vi.fn(),
  },
}));

import { optionalAuth, requireAuth } from '../../../src/middleware/auth';

interface SessionUser {
  id: string;
  email: string;
  name?: string | null;
  image?: string | null;
  role?: unknown;
  status?: unknown;
}

function makeSession(user: SessionUser) {
  return {
    user,
    session: {
      id: 'sess-1',
      expiresAt: new Date('2030-01-01T00:00:00Z'),
    },
  };
}

interface CapturedAuth {
  user: { id: string; role: string; status: string };
  session: { id: string };
}

function makeContext() {
  const store: Record<string, unknown> = {};
  const c = {
    env: { GITHUB_CLIENT_ID: 'x' } as Record<string, unknown>,
    req: { raw: new Request('https://api.example.com/private') },
    set: (key: string, value: unknown) => {
      store[key] = value;
    },
    get: (key: string) => store[key],
  };
  return { c, store };
}

describe('resolveSessionStatus via requireAuth', () => {
  beforeEach(() => {
    mocks.getSession.mockReset();
    mocks.warn.mockReset();
  });

  it("downgrades a 'system' session status to 'pending' and logs an anomaly", async () => {
    mocks.getSession.mockResolvedValue(
      makeSession({ id: 'sentinel-1', email: 's@x.internal', role: 'user', status: 'system' })
    );
    const { c, store } = makeContext();
    const next = vi.fn(async () => {});

    await requireAuth()(c as never, next as never);

    expect(mocks.getSession).toHaveBeenCalledWith(
      expect.objectContaining({ query: { disableCookieCache: true } })
    );
    expect((store.auth as CapturedAuth).user.status).toBe('pending');
    expect(mocks.warn).toHaveBeenCalledWith('auth.system_status_anomaly', { userId: 'sentinel-1' });
    expect(next).toHaveBeenCalledOnce();
  });

  it("defaults a non-string status to 'active' without logging an anomaly", async () => {
    mocks.getSession.mockResolvedValue(
      makeSession({ id: 'user-1', email: 'u@x.com', role: 'user', status: undefined })
    );
    const { c, store } = makeContext();

    await requireAuth()(c as never, vi.fn(async () => {}) as never);

    expect((store.auth as CapturedAuth).user.status).toBe('active');
    // This unit fixture omits settings storage; only the status anomaly belongs to this assertion.
    expect(mocks.warn).not.toHaveBeenCalledWith('auth.system_status_anomaly', expect.anything());
  });

  it('passes through an active status verbatim', async () => {
    const status = 'active';
    mocks.getSession.mockResolvedValue(
      makeSession({ id: 'user-2', email: 'a@x.com', role: 'user', status })
    );
    const { c, store } = makeContext();

    await requireAuth()(c as never, vi.fn(async () => {}) as never);

    expect((store.auth as CapturedAuth).user.status).toBe(status);
    // This unit fixture omits settings storage; only the status anomaly belongs to this assertion.
    expect(mocks.warn).not.toHaveBeenCalledWith('auth.system_status_anomaly', expect.anything());
  });

  it('rejects a suspended session before setting auth context', async () => {
    mocks.getSession.mockResolvedValue(
      makeSession({ id: 'user-3', email: 'b@x.com', role: 'admin', status: 'suspended' })
    );
    const { c, store } = makeContext();
    const next = vi.fn(async () => {});

    await expect(requireAuth()(c as never, next as never)).rejects.toMatchObject({
      statusCode: 403,
      error: 'FORBIDDEN',
    });

    expect(store.auth).toBeUndefined();
    expect(next).not.toHaveBeenCalled();
  });
});

describe('resolveSessionStatus via optionalAuth', () => {
  beforeEach(() => {
    mocks.getSession.mockReset();
    mocks.warn.mockReset();
  });

  it("downgrades a 'system' status to 'pending' and logs an anomaly", async () => {
    mocks.getSession.mockResolvedValue(
      makeSession({ id: 'sentinel-2', email: 's2@x.internal', role: 'user', status: 'system' })
    );
    const { c, store } = makeContext();
    const next = vi.fn(async () => {});

    await optionalAuth()(c as never, next as never);

    expect(mocks.getSession).toHaveBeenCalledWith(
      expect.objectContaining({ query: { disableCookieCache: true } })
    );
    expect((store.auth as CapturedAuth).user.status).toBe('pending');
    expect(mocks.warn).toHaveBeenCalledWith('auth.system_status_anomaly', { userId: 'sentinel-2' });
    expect(next).toHaveBeenCalledOnce();
  });

  it('treats suspended optional auth as unauthenticated and continues', async () => {
    mocks.getSession.mockResolvedValue(
      makeSession({
        id: 'user-4',
        email: 'suspended@x.com',
        role: 'superadmin',
        status: 'suspended',
      })
    );
    const { c, store } = makeContext();
    const next = vi.fn(async () => {});

    await optionalAuth()(c as never, next as never);

    expect(store.auth).toBeUndefined();
    expect(mocks.warn).toHaveBeenCalledWith(
      'optional_auth.check_failed',
      expect.objectContaining({ error: expect.stringContaining('Your account has been suspended') })
    );
    expect(next).toHaveBeenCalledOnce();
  });
});
