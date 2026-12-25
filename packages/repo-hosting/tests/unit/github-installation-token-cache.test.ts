import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const jose = vi.hoisted(() => ({
  importPKCS8: vi.fn().mockResolvedValue('private-key'),
  sign: vi.fn().mockResolvedValue('app-jwt'),
}));

vi.mock('jose', () => ({
  importPKCS8: jose.importPKCS8,
  SignJWT: class {
    setProtectedHeader() {
      return this;
    }
    setIssuedAt() {
      return this;
    }
    setIssuer() {
      return this;
    }
    setExpirationTime() {
      return this;
    }
    sign = jose.sign;
  },
}));

import type { Env } from '../../src/env';
import {
  getInstallationPermissions,
  getInstallationToken,
  GitHubInstallationTokenError,
} from '../../src/github-app';
import { configureRepoHostingPort } from '../../src/ports';

// The worker resolves GitHub App settings through its platform-config port.
configureRepoHostingPort('platformConfig', {
  outboundMaxRedirects: async () => 3,
  githubApp: vi.fn().mockResolvedValue({
    appId: '123',
    privateKey: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----',
    slug: 'sam',
  }),
  githubOAuth: vi.fn(),
  gitlabOAuth: vi.fn(),
});

function makeEnv(cached?: unknown): Partial<Env> {
  return {
    GITHUB_INSTALLATION_TOKEN_CACHE_TTL_SECONDS: '99',
    KV: {
      get: vi.fn().mockResolvedValue(cached ?? null),
      put: vi.fn().mockResolvedValue(undefined),
    } as unknown as KVNamespace,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-19T00:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

const CACHE_KEY = 'github-installation-token:v1:inst-1:default';
const MINTED_TOKEN = { token: 'fresh-token', expiresAt: '2026-08-19T01:00:00Z' };

function stubGitHubMint(): void {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        Response.json({ token: MINTED_TOKEN.token, expires_at: MINTED_TOKEN.expiresAt })
      )
  );
}

describe('getInstallationToken KV cache', () => {
  // The clock is frozen at 00:00Z. GitHub installation tokens live for one hour;
  // the default refresh margin is 5 minutes and any margin is capped at 30.
  it.each([
    {
      name: 'reuses a cached token outside the default refresh margin',
      expiresAt: '2026-08-19T01:00:00Z',
      margin: undefined,
      mints: false,
    },
    {
      name: 'refreshes a cached token that has already expired',
      expiresAt: '2026-08-18T23:59:00.000Z',
      margin: undefined,
      mints: true,
    },
    {
      name: 'refreshes a cached token inside the default refresh margin',
      expiresAt: '2026-08-19T00:04:59.000Z',
      margin: undefined,
      mints: true,
    },
    {
      name: 'honours a configured refresh margin',
      expiresAt: '2026-08-19T00:02:00.000Z',
      margin: '60',
      mints: false,
    },
    {
      // Uncapped, a margin of the full lifetime would mint on every exchange.
      name: 'caps an oversized refresh margin so cached tokens are still reused',
      expiresAt: '2026-08-19T00:40:00.000Z',
      margin: '3600',
      mints: false,
    },
    {
      name: 'still refreshes inside the capped refresh margin',
      expiresAt: '2026-08-19T00:29:00.000Z',
      margin: '3600',
      mints: true,
    },
  ])('$name', async ({ expiresAt, margin, mints }) => {
    const cached = { token: 'cached-token', expiresAt };
    const env = makeEnv(cached);
    env.GITHUB_INSTALLATION_TOKEN_REFRESH_MARGIN_SECONDS = margin;
    stubGitHubMint();

    await expect(getInstallationToken('inst-1', env as Env)).resolves.toEqual(
      mints ? MINTED_TOKEN : cached
    );

    expect(fetch).toHaveBeenCalledTimes(mints ? 1 : 0);
    expect(jose.sign).toHaveBeenCalledTimes(mints ? 1 : 0);
    expect(vi.mocked(env.KV!.put).mock.calls).toEqual(
      mints ? [[CACHE_KEY, JSON.stringify(MINTED_TOKEN), { expirationTtl: 99 }]] : []
    );
  });

  it('mints and caches installation tokens on cache miss with the configured TTL', async () => {
    const env = makeEnv();
    stubGitHubMint();

    await expect(getInstallationToken('inst-1', env as Env)).resolves.toEqual(MINTED_TOKEN);

    expect(env.KV?.put).toHaveBeenCalledWith(CACHE_KEY, JSON.stringify(MINTED_TOKEN), {
      expirationTtl: 99,
    });
  });

  it('does not write installation tokens when the configured cache TTL is zero', async () => {
    const env = makeEnv();
    env.GITHUB_INSTALLATION_TOKEN_CACHE_TTL_SECONDS = '0';
    stubGitHubMint();

    await getInstallationToken('inst-1', env as Env);

    expect(env.KV?.put).not.toHaveBeenCalled();
  });

  // The caller's job runs this long, so the token must outlive it.
  it.each([
    {
      name: 'keeps a cached token that outlives the job',
      needs: 600,
      minutesLeft: 11,
      mints: false,
    },
    {
      name: 'replaces a cached token the job would outlive',
      needs: 600,
      minutesLeft: 9,
      mints: true,
    },
    { name: 'never weakens the refresh margin', needs: 1, minutesLeft: 4, mints: true },
    {
      name: 'replaces a nearly new token that a job of almost an hour would outlive',
      needs: 58 * 60,
      minutesLeft: 56,
      mints: true,
    },
    // No token lasts longer than an hour: demanding one would mint on every call.
    {
      name: 'accepts a nearly new token for a longer job',
      needs: 7200,
      minutesLeft: 56,
      mints: false,
    },
    { name: 'replaces an older token for a longer job', needs: 7200, minutesLeft: 50, mints: true },
  ])('$name', async ({ needs, minutesLeft, mints }) => {
    const cached = {
      token: 'cached-token',
      expiresAt: new Date(Date.now() + minutesLeft * 60_000).toISOString(),
    };
    stubGitHubMint();

    await expect(
      getInstallationToken('inst-1', makeEnv(cached) as Env, undefined, needs)
    ).resolves.toEqual(mints ? MINTED_TOKEN : cached);
  });

  it('reports the status GitHub refused a token with', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 422 })));
    await expect(getInstallationToken('inst-1', makeEnv() as Env)).rejects.toMatchObject({
      name: 'GitHubInstallationTokenError',
      status: 422,
    });
  });
});

describe('getInstallationPermissions', () => {
  const PERMISSIONS_KEY = 'github-installation-permissions:v1:inst-1';
  const granted = { contents: 'write', checks: 'read' };
  const stubDetail = (body: unknown, status = 200) =>
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status })));
  const detail = { id: 1, account: { id: 2, login: 'octo' }, permissions: granted };

  it('reads the grant from GitHub once and caches it', async () => {
    const env = makeEnv();
    stubDetail(detail);
    await expect(getInstallationPermissions('inst-1', env as Env)).resolves.toEqual(granted);
    expect(env.KV?.put).toHaveBeenCalledWith(PERMISSIONS_KEY, JSON.stringify(granted), {
      expirationTtl: 99,
    });
  });

  it('uses the cached grant, and replaces it when asked to refresh', async () => {
    const env = makeEnv({ contents: 'read' });
    stubDetail(detail);
    await expect(getInstallationPermissions('inst-1', env as Env)).resolves.toEqual({
      contents: 'read',
    });
    expect(fetch).not.toHaveBeenCalled();
    await expect(getInstallationPermissions('inst-1', env as Env, true)).resolves.toEqual(granted);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([404, 503])('reports status %s so the caller can name the reason', async (status) => {
    stubDetail({}, status);
    const failure = getInstallationPermissions('inst-1', makeEnv() as Env);
    await expect(failure).rejects.toBeInstanceOf(GitHubInstallationTokenError);
    await expect(failure).rejects.toMatchObject({ status });
  });
});
