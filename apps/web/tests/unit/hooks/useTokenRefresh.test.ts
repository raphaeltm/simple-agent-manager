import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTokenRefresh } from '../../../src/hooks/useTokenRefresh';
import { cleanupAuthSecrets, resetAuthRevoked } from '../../../src/lib/auth-cleanup';

describe('useTokenRefresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should fetch token on mount when enabled', async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const fetchToken = vi.fn().mockResolvedValue({ token: 'tok-123', expiresAt });

    const { result } = renderHook(() => useTokenRefresh({ fetchToken, enabled: true }));

    // Let the microtask (Promise resolution) flush
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchToken).toHaveBeenCalledTimes(1);
    expect(result.current.token).toBe('tok-123');
    expect(result.current.error).toBeNull();
  });

  it('should not fetch when disabled', async () => {
    const fetchToken = vi.fn().mockResolvedValue({
      token: 'tok',
      expiresAt: new Date().toISOString(),
    });

    const { result } = renderHook(() => useTokenRefresh({ fetchToken, enabled: false }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.token).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(fetchToken).not.toHaveBeenCalled();
  });

  it('should set error on fetch failure', async () => {
    const fetchToken = vi.fn().mockRejectedValue(new Error('Network error'));

    const { result } = renderHook(() => useTokenRefresh({ fetchToken, enabled: true }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.error).toBe('Network error');
    expect(result.current.token).toBeNull();
  });

  it('should schedule refresh before expiry', async () => {
    const now = Date.now();
    // Token expires in 10 minutes, buffer is 5 minutes => refresh in ~5 minutes
    const expiresAt = new Date(now + 10 * 60 * 1000).toISOString();
    const refreshedExpiresAt = new Date(now + 70 * 60 * 1000).toISOString();

    const fetchToken = vi
      .fn()
      .mockResolvedValueOnce({ token: 'tok-1', expiresAt })
      .mockResolvedValueOnce({ token: 'tok-2', expiresAt: refreshedExpiresAt });

    const { result } = renderHook(() =>
      useTokenRefresh({ fetchToken, enabled: true, refreshBufferMs: 5 * 60 * 1000 })
    );

    // Wait for initial fetch
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.token).toBe('tok-1');
    expect(fetchToken).toHaveBeenCalledTimes(1);

    // Advance to just past the refresh point (~5 minutes from initial fetch)
    await act(async () => {
      vi.advanceTimersByTime(5 * 60 * 1000 + 500);
    });

    // The timer fires and starts the async fetch; flush microtask queue
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchToken).toHaveBeenCalledTimes(2);
    expect(result.current.token).toBe('tok-2');
  });

  it('should support manual refresh', async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const fetchToken = vi
      .fn()
      .mockResolvedValueOnce({ token: 'tok-1', expiresAt })
      .mockResolvedValueOnce({ token: 'tok-refreshed', expiresAt });

    const { result } = renderHook(() => useTokenRefresh({ fetchToken, enabled: true }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.token).toBe('tok-1');

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.token).toBe('tok-refreshed');
    expect(fetchToken).toHaveBeenCalledTimes(2);
  });

  it('should enforce minimum delay for nearly-expired tokens', async () => {
    const now = Date.now();
    // Token expires in 1 second (well within the 5-min buffer), so delay would be negative
    // The hook enforces MIN_REFRESH_DELAY_MS = 1000ms
    const expiresAt = new Date(now + 1000).toISOString();
    const laterExpiry = new Date(now + 60 * 60 * 1000).toISOString();

    const fetchToken = vi
      .fn()
      .mockResolvedValueOnce({ token: 'tok-short', expiresAt })
      .mockResolvedValueOnce({ token: 'tok-long', expiresAt: laterExpiry });

    const { result } = renderHook(() => useTokenRefresh({ fetchToken, enabled: true }));

    // Wait for initial fetch
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.token).toBe('tok-short');
    expect(fetchToken).toHaveBeenCalledTimes(1);

    // Advance past the minimum delay (1 second)
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchToken).toHaveBeenCalledTimes(2);
    expect(result.current.token).toBe('tok-long');
  });

  it('should clean up timer on unmount', async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const fetchToken = vi.fn().mockResolvedValue({ token: 'tok', expiresAt });

    const { unmount } = renderHook(() => useTokenRefresh({ fetchToken, enabled: true }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchToken).toHaveBeenCalledTimes(1);

    unmount();

    // Advance time — no additional fetch should happen since we unmounted
    await act(async () => {
      vi.advanceTimersByTime(60 * 60 * 1000);
    });

    expect(fetchToken).toHaveBeenCalledTimes(1);
  });

  // The VM agent now ends a browser session when the token that created it expires, so a
  // tab must not be left holding a stale token after one failed refresh.
  describe('after a failed refresh', () => {
    afterEach(() => {
      resetAuthRevoked();
    });

    it('retries and recovers without a manual refresh', async () => {
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const fetchToken = vi
        .fn()
        .mockRejectedValueOnce(new Error('Network error'))
        .mockResolvedValueOnce({ token: 'tok-retry', expiresAt });

      const { result } = renderHook(() =>
        useTokenRefresh({ fetchToken, enabled: true, retryDelayMs: 1_000 })
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.error).toBe('Network error');
      expect(fetchToken).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(999);
      });
      expect(fetchToken).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(fetchToken).toHaveBeenCalledTimes(2);
      expect(result.current.token).toBe('tok-retry');
      expect(result.current.error).toBeNull();
    });

    it('doubles the retry delay up to its cap, and a success resets it', async () => {
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const fetchToken = vi
        .fn()
        .mockRejectedValueOnce(new Error('down'))
        .mockRejectedValueOnce(new Error('down'))
        .mockRejectedValueOnce(new Error('down'))
        .mockRejectedValueOnce(new Error('down'))
        .mockResolvedValueOnce({ token: 'tok-ok', expiresAt })
        .mockRejectedValueOnce(new Error('down again'))
        .mockResolvedValue({
          token: 'tok-ok-2',
          expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
        });

      const { result } = renderHook(() =>
        useTokenRefresh({
          fetchToken,
          enabled: true,
          refreshBufferMs: 0,
          retryDelayMs: 1_000,
          maxRetryDelayMs: 3_000,
        })
      );

      const advance = async (ms: number) => {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      };

      await advance(0);
      expect(fetchToken).toHaveBeenCalledTimes(1); // failure 1 -> retry in 1s
      await advance(1_000);
      expect(fetchToken).toHaveBeenCalledTimes(2); // failure 2 -> retry in 2s
      await advance(1_999);
      expect(fetchToken).toHaveBeenCalledTimes(2);
      await advance(1);
      expect(fetchToken).toHaveBeenCalledTimes(3); // failure 3 -> 4s capped to 3s
      await advance(2_999);
      expect(fetchToken).toHaveBeenCalledTimes(3);
      await advance(1);
      expect(fetchToken).toHaveBeenCalledTimes(4); // failure 4 -> still capped at 3s
      await advance(3_000);
      expect(fetchToken).toHaveBeenCalledTimes(5);
      expect(result.current.token).toBe('tok-ok');

      // 9s have passed; the next scheduled refresh (at expiry, buffer 0) fails, and the
      // backoff starts again at 1s.
      await advance(10 * 60 * 1000 - 9_000);
      expect(fetchToken).toHaveBeenCalledTimes(6);
      expect(result.current.error).toBe('down again');
      await advance(1_000);
      expect(fetchToken).toHaveBeenCalledTimes(7);
      expect(result.current.token).toBe('tok-ok-2');
    });

    it('does not retry a fetch that fails after the hook was disabled', async () => {
      // The workspace stops while a token request is in flight; the token endpoint then
      // refuses the stopped workspace, and that refusal must not start a retry loop.
      let rejectInFlight: (err: Error) => void = () => {};
      const fetchToken = vi.fn(
        () =>
          new Promise<{ token: string; expiresAt: string }>((_resolve, reject) => {
            rejectInFlight = reject;
          })
      );

      const { result, rerender } = renderHook(
        ({ enabled }) => useTokenRefresh({ fetchToken, enabled, retryDelayMs: 1_000 }),
        { initialProps: { enabled: true } }
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchToken).toHaveBeenCalledTimes(1);

      rerender({ enabled: false });
      await act(async () => {
        rejectInFlight(new Error('workspace is not running'));
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      });

      expect(fetchToken).toHaveBeenCalledTimes(1);
      expect(result.current.error).toBeNull();
      expect(result.current.token).toBeNull();
    });

    it('fetches again when re-enabled after a disable left a request in flight', async () => {
      let rejectFirst: (err: Error) => void = () => {};
      const fetchToken = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectFirst = reject;
            })
        )
        .mockResolvedValue({
          token: 'tok-again',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        });

      const { result, rerender } = renderHook(
        ({ enabled }) => useTokenRefresh({ fetchToken, enabled }),
        { initialProps: { enabled: true } }
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      rerender({ enabled: false });
      rerender({ enabled: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchToken).toHaveBeenCalledTimes(2);
      expect(result.current.token).toBe('tok-again');

      // The stale first request failing late changes nothing.
      await act(async () => {
        rejectFirst(new Error('late'));
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fetchToken).toHaveBeenCalledTimes(2);
      expect(result.current.token).toBe('tok-again');
      expect(result.current.error).toBeNull();
    });

    it('keeps loading while a re-enabled fetch is pending, even when the stale one settles first', async () => {
      let resolveFirst: (value: { token: string; expiresAt: string }) => void = () => {};
      let resolveSecond: (value: { token: string; expiresAt: string }) => void = () => {};
      const fetchToken = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSecond = resolve;
            })
        );
      const expiresAt = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

      const { result, rerender } = renderHook(
        ({ enabled }) => useTokenRefresh({ fetchToken, enabled }),
        { initialProps: { enabled: true } }
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      rerender({ enabled: false });
      rerender({ enabled: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchToken).toHaveBeenCalledTimes(2);
      expect(result.current.loading).toBe(true);

      // The stale first request settles while the second is still pending.
      await act(async () => {
        resolveFirst({ token: 'tok-stale', expiresAt: expiresAt() });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.loading).toBe(true);
      expect(result.current.token).toBeNull();

      await act(async () => {
        resolveSecond({ token: 'tok-current', expiresAt: expiresAt() });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.loading).toBe(false);
      expect(result.current.token).toBe('tok-current');
    });

    it('clears loading when the user signs out mid-fetch', async () => {
      const fetchToken = vi.fn(() => new Promise<never>(() => {}));
      const { result } = renderHook(() => useTokenRefresh({ fetchToken, enabled: true }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.loading).toBe(true);

      act(() => {
        cleanupAuthSecrets();
      });
      expect(result.current.loading).toBe(false);
      expect(result.current.token).toBeNull();
    });

    it('stops retrying once the user signs out', async () => {
      const fetchToken = vi.fn().mockRejectedValue(new Error('Network error'));

      const { result } = renderHook(() =>
        useTokenRefresh({ fetchToken, enabled: true, retryDelayMs: 1_000 })
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchToken).toHaveBeenCalledTimes(1);

      act(() => {
        cleanupAuthSecrets();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      });
      expect(fetchToken).toHaveBeenCalledTimes(1);
      expect(result.current.token).toBeNull();
    });
  });

  describe('when the tab becomes visible or the browser comes back online', () => {
    const setVisibility = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    };

    afterEach(() => {
      setVisibility('visible');
    });

    async function renderWithTenMinuteToken() {
      const now = Date.now();
      const fetchToken = vi
        .fn()
        .mockResolvedValueOnce({
          token: 'tok-1',
          expiresAt: new Date(now + 10 * 60 * 1000).toISOString(),
        })
        .mockResolvedValue({
          token: 'tok-2',
          expiresAt: new Date(now + 70 * 60 * 1000).toISOString(),
        });
      const hook = renderHook(() =>
        useTokenRefresh({ fetchToken, enabled: true, refreshBufferMs: 5 * 60 * 1000 })
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(hook.result.current.token).toBe('tok-1');
      return { fetchToken, ...hook };
    }

    it('does not refresh before the token is due', async () => {
      const { fetchToken, result } = await renderWithTenMinuteToken();

      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(fetchToken).toHaveBeenCalledTimes(1);
      expect(result.current.token).toBe('tok-1');
    });

    it('refreshes at once on becoming visible when the timer has not fired yet', async () => {
      const { fetchToken, result } = await renderWithTenMinuteToken();

      // A background tab's timer can fire late: move the clock past the due time without
      // running timers, as a throttled tab would.
      vi.setSystemTime(Date.now() + 6 * 60 * 1000);
      setVisibility('hidden');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchToken).toHaveBeenCalledTimes(1);

      setVisibility('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(fetchToken).toHaveBeenCalledTimes(2);
      expect(result.current.token).toBe('tok-2');
    });

    it('a hidden tab does not retry a failed fetch until it is shown again', async () => {
      const fetchToken = vi
        .fn()
        .mockRejectedValueOnce(new Error('Network error'))
        .mockResolvedValue({
          token: 'tok-shown',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        });

      const { result } = renderHook(() =>
        useTokenRefresh({ fetchToken, enabled: true, retryDelayMs: 1_000 })
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchToken).toHaveBeenCalledTimes(1);

      setVisibility('hidden');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      });
      expect(fetchToken).toHaveBeenCalledTimes(1);
      expect(result.current.error).toBe('Network error');

      setVisibility('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchToken).toHaveBeenCalledTimes(2);
      expect(result.current.token).toBe('tok-shown');
      expect(result.current.error).toBeNull();
    });

    it('refreshes at once on coming back online while a retry is pending', async () => {
      const fetchToken = vi
        .fn()
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue({
          token: 'tok-online',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        });

      const { result } = renderHook(() =>
        useTokenRefresh({ fetchToken, enabled: true, retryDelayMs: 60_000 })
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.error).toBe('offline');

      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(fetchToken).toHaveBeenCalledTimes(2);
      expect(result.current.token).toBe('tok-online');
    });
  });
});
