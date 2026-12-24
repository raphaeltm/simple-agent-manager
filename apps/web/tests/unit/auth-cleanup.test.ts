import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  broadcastAuthRevocation,
  cleanupAuthSecrets,
  getAuthEpoch,
  initAuthBroadcastListener,
  isAuthRevoked,
  registerAuthCleanup,
  resetAuthRevoked,
  teardownAuthBroadcastListener,
} from '../../src/lib/auth-cleanup';

function mockBroadcastChannel() {
  const postMessage = vi.fn();
  const close = vi.fn();
  const instances: MockBroadcastChannel[] = [];
  class MockBroadcastChannel {
    postMessage = postMessage;
    close = close;
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor() {
      instances.push(this);
    }
  }
  vi.stubGlobal('BroadcastChannel', MockBroadcastChannel);
  initAuthBroadcastListener();
  return {
    postMessage,
    close,
    receive(type: string) {
      const listener = instances.at(-1)?.onmessage;
      if (!listener) throw new Error('BroadcastChannel listener was not initialized');
      listener(new MessageEvent('message', { data: { type } }));
    },
  };
}

describe('auth-cleanup', () => {
  beforeEach(() => {
    resetAuthRevoked();
    sessionStorage.clear();
    teardownAuthBroadcastListener();
  });

  afterEach(() => {
    resetAuthRevoked();
    teardownAuthBroadcastListener();
    vi.unstubAllGlobals();
  });

  describe('registerAuthCleanup', () => {
    it('calls registered cleanup functions on cleanupAuthSecrets', () => {
      const fn1 = vi.fn();
      const fn2 = vi.fn();
      const unreg1 = registerAuthCleanup(fn1);
      const unreg2 = registerAuthCleanup(fn2);

      cleanupAuthSecrets();

      expect(fn1).toHaveBeenCalledTimes(1);
      expect(fn2).toHaveBeenCalledTimes(1);

      unreg1();
      unreg2();
    });

    it('returns an unregister function that prevents future calls', () => {
      const fn = vi.fn();
      const unregister = registerAuthCleanup(fn);
      unregister();

      cleanupAuthSecrets();

      expect(fn).not.toHaveBeenCalled();
    });

    it('tolerates a throwing callback without blocking others', () => {
      const fn1 = vi.fn(() => {
        throw new Error('boom');
      });
      const fn2 = vi.fn();
      const unreg1 = registerAuthCleanup(fn1);
      const unreg2 = registerAuthCleanup(fn2);

      cleanupAuthSecrets();

      expect(fn1).toHaveBeenCalled();
      expect(fn2).toHaveBeenCalled();

      unreg1();
      unreg2();
    });
  });

  describe('epoch-based auth revocation', () => {
    it('starts in non-revoked state with even epoch', () => {
      expect(getAuthEpoch() % 2).toBe(0);
      expect(isAuthRevoked()).toBe(false);
    });

    it('odd epoch = revoked, even epoch = not revoked', () => {
      cleanupAuthSecrets();
      expect(getAuthEpoch() % 2).toBe(1);
      expect(isAuthRevoked()).toBe(true);

      resetAuthRevoked();
      expect(getAuthEpoch() % 2).toBe(0);
      expect(isAuthRevoked()).toBe(false);
    });

    it('epoch monotonically increases through cleanup/reset cycles', () => {
      const e0 = getAuthEpoch();
      cleanupAuthSecrets();
      const e1 = getAuthEpoch();
      resetAuthRevoked();
      const e2 = getAuthEpoch();
      cleanupAuthSecrets();
      const e3 = getAuthEpoch();

      expect(e1).toBeGreaterThan(e0);
      expect(e2).toBeGreaterThan(e1);
      expect(e3).toBeGreaterThan(e2);
    });

    it('resetAuthRevoked is a no-op when already in non-revoked state', () => {
      const epochBefore = getAuthEpoch();
      resetAuthRevoked();
      expect(getAuthEpoch()).toBe(epochBefore);
    });

    it('epoch captures identity boundary — stale epoch means different auth context', () => {
      const epochAtFetchStart = getAuthEpoch();
      cleanupAuthSecrets();
      resetAuthRevoked();
      expect(getAuthEpoch()).not.toBe(epochAtFetchStart);
    });
  });

  describe('cross-tab BroadcastChannel', () => {
    it('broadcastAuthRevocation sends a message without credential payload', () => {
      const channel = mockBroadcastChannel();
      broadcastAuthRevocation();

      expect(channel.postMessage).toHaveBeenCalledWith({ type: 'auth-revoked' });
      const sentPayload = channel.postMessage.mock.calls[0][0];
      expect(Object.keys(sentPayload)).toEqual(['type']);
      expect(sentPayload).not.toHaveProperty('token');
      expect(sentPayload).not.toHaveProperty('userId');
      expect(sentPayload).not.toHaveProperty('session');
    });

    it('receiving cross-tab revocation triggers local cleanup', () => {
      const fn = vi.fn();
      const unreg = registerAuthCleanup(fn);
      const channel = mockBroadcastChannel();

      expect(isAuthRevoked()).toBe(false);
      channel.receive('auth-revoked');
      expect(isAuthRevoked()).toBe(true);
      expect(fn).toHaveBeenCalledTimes(1);
      unreg();
    });

    it('ignores messages with wrong type', () => {
      const channel = mockBroadcastChannel();
      channel.receive('something-else');
      expect(isAuthRevoked()).toBe(false);
    });

    it('does not loop when already revoked from cross-tab signal', () => {
      const fn = vi.fn();
      const unreg = registerAuthCleanup(fn);
      const channel = mockBroadcastChannel();

      channel.receive('auth-revoked');
      resetAuthRevoked();
      channel.receive('auth-revoked');
      expect(fn).toHaveBeenCalledTimes(2);
      unreg();
    });

    it('cross-tab revocation is idempotent when already revoked', () => {
      const fn = vi.fn();
      const unreg = registerAuthCleanup(fn);
      const channel = mockBroadcastChannel();

      channel.receive('auth-revoked');
      channel.receive('auth-revoked');
      expect(fn).toHaveBeenCalledTimes(1);
      unreg();
    });

    it('teardown closes the channel', () => {
      const channel = mockBroadcastChannel();
      teardownAuthBroadcastListener();
      expect(channel.close).toHaveBeenCalledTimes(1);
    });

    it('gracefully handles environments without BroadcastChannel', () => {
      vi.stubGlobal('BroadcastChannel', undefined);
      expect(() => initAuthBroadcastListener()).not.toThrow();
      expect(() => broadcastAuthRevocation()).not.toThrow();
      expect(() => teardownAuthBroadcastListener()).not.toThrow();
    });
  });

  describe('idempotency', () => {
    it('can be called multiple times safely — stays revoked', () => {
      const fn = vi.fn();
      const unreg = registerAuthCleanup(fn);

      cleanupAuthSecrets();
      cleanupAuthSecrets();
      cleanupAuthSecrets();

      expect(fn).toHaveBeenCalledTimes(3);
      expect(isAuthRevoked()).toBe(true);

      unreg();
    });

    it('two consecutive calls do not flip revocation back to false', () => {
      cleanupAuthSecrets();
      expect(isAuthRevoked()).toBe(true);

      cleanupAuthSecrets();
      expect(isAuthRevoked()).toBe(true);
    });

    it('epoch only advances once per cleanup cycle (idempotent increment)', () => {
      const epochBefore = getAuthEpoch();
      cleanupAuthSecrets();
      const epochAfterFirst = getAuthEpoch();
      cleanupAuthSecrets();
      const epochAfterSecond = getAuthEpoch();

      expect(epochAfterFirst).toBe(epochBefore + 1);
      expect(epochAfterSecond).toBe(epochAfterFirst);
    });
  });

  describe('account-switch race (A→B isolation)', () => {
    it('epoch captured before async work detects same-tick cleanup+reset', () => {
      const epochAtFetchStart = getAuthEpoch();

      cleanupAuthSecrets();
      resetAuthRevoked();

      expect(isAuthRevoked()).toBe(false);
      expect(getAuthEpoch()).not.toBe(epochAtFetchStart);
    });

    it('stale epoch blocks token storage even when isAuthRevoked is false', () => {
      const epochAtFetchStart = getAuthEpoch();

      cleanupAuthSecrets();
      resetAuthRevoked();

      const shouldStore = !isAuthRevoked() && getAuthEpoch() === epochAtFetchStart;
      expect(shouldStore).toBe(false);
    });
  });
});
