import { useCallback, useEffect, useRef, useState } from 'react';

import { getAuthEpoch, isAuthRevoked, registerAuthCleanup } from '../lib/auth-cleanup';

/**
 * Default buffer before token expiry to trigger refresh (5 minutes).
 * Override via the `refreshBufferMs` option.
 */
const DEFAULT_REFRESH_BUFFER_MS = 5 * 60 * 1000;

/**
 * Minimum delay between refresh attempts (1 second).
 * Prevents infinite loop when token expires immediately.
 */
const MIN_REFRESH_DELAY_MS = 1_000;

/**
 * Delay before retrying a failed refresh (default 5 seconds), doubling per consecutive
 * failure up to `DEFAULT_MAX_RETRY_DELAY_MS`. Override via the `retryDelayMs` and
 * `maxRetryDelayMs` options.
 *
 * Retrying matters because the VM agent ends a browser session when the token that
 * created it expires: a tab left holding a stale token after one failed refresh would
 * otherwise get 401s from the workspace until someone reloads it.
 */
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 2 * 60 * 1000;

interface UseTokenRefreshOptions {
  /** Async function that fetches a new token. Returns token string and ISO expiry. */
  fetchToken: () => Promise<{ token: string; expiresAt: string }>;
  /** Whether the hook should be active (e.g., workspace is running). */
  enabled: boolean;
  /** Buffer time before expiry to trigger refresh (default: 5 minutes). */
  refreshBufferMs?: number;
  /** First retry delay after a failed fetch (default: 5 seconds), doubling per failure. */
  retryDelayMs?: number;
  /** Upper bound for the retry delay (default: 2 minutes). */
  maxRetryDelayMs?: number;
}

interface UseTokenRefreshResult {
  /** Current valid token, or null if not yet fetched. */
  token: string | null;
  /** Whether the initial token fetch is in progress. */
  loading: boolean;
  /** Error from the most recent fetch attempt, if any. */
  error: string | null;
  /** Manually trigger a token refresh (e.g., after a 401). */
  refresh: () => Promise<void>;
}

/**
 * Hook that fetches a token and proactively refreshes it before expiry.
 *
 * Addresses R3: WebSocket token expiry without refresh. The ACP
 * token is fetched once and then a timer is set to refresh it before the
 * `expiresAt` timestamp minus a configurable buffer (default 5 minutes).
 *
 * On 401 errors during reconnection, callers can invoke `refresh()` manually
 * to get a fresh token immediately.
 */
export function useTokenRefresh(options: UseTokenRefreshOptions): UseTokenRefreshResult {
  const {
    fetchToken,
    enabled,
    refreshBufferMs = DEFAULT_REFRESH_BUFFER_MS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    maxRetryDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
  } = options;

  const [token, setToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const fetchingRef = useRef(false);
  const fetchTokenRef = useRef(fetchToken);
  fetchTokenRef.current = fetchToken;
  /** When the current token is due for refresh (ms epoch); null until the first token. */
  const refreshDueAtRef = useRef<number | null>(null);
  const consecutiveFailuresRef = useRef(0);
  /**
   * Bumped whenever the hook is enabled, disabled or signed out. A fetch that started under
   * an older generation is dropped when it settles, so a request in flight when the
   * workspace stops cannot schedule a refresh or retry against a disabled hook.
   */
  const generationRef = useRef(0);
  const enabledRef = useRef(enabled);

  const clearRefreshTimer = useCallback(() => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  // doFetch is defined as a stable ref-based function to break the circular
  // dependency between doFetch and scheduleRefresh.
  const doFetchRef = useRef<() => Promise<void>>(undefined);

  const scheduleRefresh = useCallback(
    (expiresAt: string) => {
      clearRefreshTimer();

      const expiryMs = new Date(expiresAt).getTime();
      const now = Date.now();
      const refreshAt = expiryMs - refreshBufferMs;
      refreshDueAtRef.current = refreshAt;
      // Enforce a minimum delay to prevent tight re-fetch loops
      const delay = Math.max(refreshAt - now, MIN_REFRESH_DELAY_MS);

      refreshTimerRef.current = setTimeout(() => {
        if (mountedRef.current) {
          void doFetchRef.current?.();
        }
      }, delay);
    },
    [refreshBufferMs, clearRefreshTimer]
  );

  const scheduleRetry = useCallback(() => {
    clearRefreshTimer();
    const failures = consecutiveFailuresRef.current;
    const delay = Math.min(retryDelayMs * 2 ** Math.max(failures - 1, 0), maxRetryDelayMs);
    refreshDueAtRef.current = Date.now();
    refreshTimerRef.current = setTimeout(
      () => {
        // A hidden tab does not retry. The refresh stays due, so the visibility handler
        // fetches as soon as the tab is shown. Token issuance is rate limited per user
        // across all workspaces, and background tabs must not spend that quota while
        // issuance keeps failing.
        if (mountedRef.current && document.visibilityState !== 'hidden') {
          void doFetchRef.current?.();
        }
      },
      Math.max(delay, MIN_REFRESH_DELAY_MS)
    );
  }, [retryDelayMs, maxRetryDelayMs, clearRefreshTimer]);

  const doFetch = useCallback(async () => {
    if (fetchingRef.current || !enabledRef.current) return;
    fetchingRef.current = true;

    const epochAtStart = getAuthEpoch();
    const generationAtStart = generationRef.current;
    const isStale = () =>
      !mountedRef.current ||
      generationRef.current !== generationAtStart ||
      isAuthRevoked() ||
      getAuthEpoch() !== epochAtStart;

    try {
      setLoading((prev) => (token === null ? true : prev));
      setError(null);

      const result = await fetchTokenRef.current();
      if (isStale()) return;

      consecutiveFailuresRef.current = 0;
      setToken(result.token);
      scheduleRefresh(result.expiresAt);
    } catch (err) {
      if (isStale()) return;
      setError(err instanceof Error ? err.message : 'Token fetch failed');
      consecutiveFailuresRef.current += 1;
      scheduleRetry();
    } finally {
      // A newer generation may already have its own fetch in flight; leave its guard and
      // its loading state alone.
      if (generationRef.current === generationAtStart) {
        fetchingRef.current = false;
        if (mountedRef.current) {
          setLoading(false);
        }
      }
    }
  }, [scheduleRefresh, scheduleRetry, token]);

  // Keep the ref in sync so scheduleRefresh can call the latest doFetch
  doFetchRef.current = doFetch;

  // Initial fetch and cleanup
  useEffect(() => {
    mountedRef.current = true;
    enabledRef.current = enabled;
    generationRef.current += 1;
    fetchingRef.current = false;

    if (!enabled) {
      setToken(null);
      setError(null);
      setLoading(false);
      clearRefreshTimer();
      refreshDueAtRef.current = null;
      consecutiveFailuresRef.current = 0;
      return;
    }

    void doFetchRef.current?.();

    return () => {
      mountedRef.current = false;
      clearRefreshTimer();
    };
  }, [enabled]);

  // Timers in a background tab can fire late, and a refresh may have failed while the
  // network was down. When the tab is shown again or the browser comes back online,
  // refresh at once if the token is already due.
  useEffect(() => {
    if (!enabled) return;
    const refreshIfDue = () => {
      if (document.visibilityState === 'hidden') return;
      const dueAt = refreshDueAtRef.current;
      if (dueAt !== null && Date.now() >= dueAt) {
        void doFetchRef.current?.();
      }
    };
    document.addEventListener('visibilitychange', refreshIfDue);
    window.addEventListener('online', refreshIfDue);
    return () => {
      document.removeEventListener('visibilitychange', refreshIfDue);
      window.removeEventListener('online', refreshIfDue);
    };
  }, [enabled]);

  // Register with the central cleanup registry so logout/account-switch
  // immediately clears any cached token and stops scheduled refreshes.
  useEffect(() => {
    return registerAuthCleanup(() => {
      clearRefreshTimer();
      setToken(null);
      setError(null);
      setLoading(false);
      fetchingRef.current = false;
      generationRef.current += 1;
      refreshDueAtRef.current = null;
      consecutiveFailuresRef.current = 0;
    });
  }, [clearRefreshTimer]);

  // Manual refresh for 401 recovery
  const refresh = useCallback(async () => {
    // Reset the fetching guard so manual refresh always works
    fetchingRef.current = false;
    await doFetch();
  }, [doFetch]);

  return { token, loading, error, refresh };
}
