import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

async function mockSignOut(failure?: Error) {
  const callOrder: string[] = [];
  const cleanup = vi.fn(() => callOrder.push('cleanup'));
  const broadcast = vi.fn(() => callOrder.push('broadcast'));
  const reset = vi.fn();
  vi.doMock('../../src/lib/auth-cleanup', () => ({
    cleanupAuthSecrets: cleanup,
    broadcastAuthRevocation: broadcast,
    resetAuthRevoked: reset,
  }));
  vi.doMock('better-auth/react', () => ({
    createAuthClient: () => ({
      signIn: { social: vi.fn() },
      signOut: vi.fn(async (opts: { fetchOptions?: { onSuccess?: () => void } }) => {
        callOrder.push('signOut');
        if (failure) throw failure;
        opts.fetchOptions?.onSuccess?.();
      }),
      useSession: vi.fn(() => ({ data: null, isPending: false, error: null })),
    }),
  }));
  vi.doMock('../../src/lib/api/notifications', () => ({ unsubscribeWebPush: vi.fn() }));
  vi.doMock('../../src/lib/library-cache', () => ({
    clearLibraryCache: vi.fn(),
    clearLegacyLibraryCache: vi.fn(),
    buildLibraryCacheNamespace: vi.fn(),
  }));
  vi.stubGlobal('navigator', {
    serviceWorker: { getRegistration: vi.fn().mockResolvedValue(undefined) },
  });
  vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, href: '/' } as Location);
  const { signOut } = await import('../../src/lib/auth');
  return { signOut, cleanup, broadcast, reset, callOrder };
}

describe('signOut auth cleanup integration', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('calls cleanupAuthSecrets and broadcastAuthRevocation before the auth sign-out request', async () => {
    const { signOut, cleanup, broadcast, callOrder } = await mockSignOut();
    await signOut();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['cleanup', 'broadcast', 'signOut']);
  });

  it('resets authRevoked if sign-out throws (rollback)', async () => {
    const { signOut, reset } = await mockSignOut(new Error('network error'));
    await expect(signOut()).rejects.toThrow('network error');
    expect(reset).toHaveBeenCalledTimes(1);
  });
});
