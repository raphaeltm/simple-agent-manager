import type { UserRole, UserStatus } from '@simple-agent-manager/shared';
import { Spinner } from '@simple-agent-manager/ui';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  discardPersistedQueryCache,
  useQueryCachePersistence,
} from '../hooks/useQueryCachePersistence';
import { setUserId } from '../lib/analytics';
import { GITHUB_REAUTH_REQUIRED_EVENT } from '../lib/api/client';
import { signOut, useSession } from '../lib/auth';
import {
  broadcastAuthRevocation,
  cleanupAuthSecrets,
  initAuthBroadcastListener,
  resetAuthRevoked,
  teardownAuthBroadcastListener,
} from '../lib/auth-cleanup';
import {
  buildLibraryCacheNamespace,
  clearLegacyLibraryCache,
  clearLibraryCache,
} from '../lib/library-cache';
import { queryClient } from '../lib/query-client';
import {
  confirmSavedIdentity,
  rejectSavedIdentity,
  rememberIdentity,
  type SavedIdentity,
  useUnconfirmedIdentity,
} from '../lib/saved-identity';
import { SecondFactorChallenge } from './two-factor/SecondFactorChallenge';

interface User {
  id: string;
  email: string;
  name: string | null;
  image?: string | null;
  role: UserRole;
  status: UserStatus;
}

interface AuthContextValue {
  user: User | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  isSuperadmin: boolean;
  isApproved: boolean;
  /** True when BetterAuth is re-checking the session (e.g. after tab regains focus) */
  isRefetching: boolean;
  /**
   * Signed in with the first factor only: the account has two-factor on and this session has
   * not verified it. The API refuses everything but the challenge until it does.
   */
  secondFactorPending: boolean;
  sessionError?: string | null;
  retrySession?: () => void;
  /**
   * `user` is who was last signed in on this device, not who the server says is signed in: the
   * session check has not answered yet. A saved chat may be shown; nothing may be sent
   * (`lib/saved-identity.ts`). `isAuthenticated` stays false until the server confirms.
   */
  isUnconfirmed?: boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * The account has two-factor on and this session has not proved it (mirrors
 * `isSecondFactorPending` in apps/api/src/services/two-factor/session-state.ts). UI only: the
 * API enforces the same rule on every request.
 */
export function isSecondFactorPending(
  session: { user?: unknown; session?: unknown } | null | undefined
): boolean {
  const user = session?.user as { twoFactorEnabled?: unknown } | undefined;
  if (user?.twoFactorEnabled !== true) return false;
  const record = session?.session as
    { twoFactorVerifiedAt?: unknown; twoFactorMethod?: unknown } | undefined;
  return !record?.twoFactorVerifiedAt || typeof record.twoFactorMethod !== 'string';
}

/** What the app may show of a remembered user: no email, role, approval status or picture. */
function unconfirmedUser({ id, name }: SavedIdentity): User {
  return { id, name, email: '', image: null, role: 'user', status: 'active' };
}

/** A failed session check that is itself an answer: this session is not accepted. */
function isSessionRefused(error: { status?: number } | null | undefined): boolean {
  return error?.status === 401 || error?.status === 403;
}

interface AuthProviderProps {
  children: ReactNode;
}

/**
 * Auth provider component that wraps the app and provides auth state.
 *
 * Implements a "last known good session" pattern to prevent transient network
 * errors (common on mobile app resume) from appearing as logout. When a
 * session refetch fails but we previously had a valid session, we preserve
 * the cached session instead of showing the login page.
 *
 * NOTE: Cached session values (role, status) are for UI display only.
 * All authorization decisions are enforced server-side via requireAuth().
 */
export function AuthProvider({ children }: AuthProviderProps) {
  const {
    data: session,
    isPending: sessionRequestPending,
    error,
    isRefetching,
    refetch,
  } = useSession();
  const lastGoodSessionRef = useRef<typeof session>(null);
  // BetterAuth marks every background refetch (window focus, reconnect) as pending while the
  // session is null, so a signed-out visitor looked like a cold load each time they came back
  // to the tab: the spinner replaced the app and the sign-in code form lost its state. Once the
  // server has confirmed "signed out", a refetch that still has no session is a background
  // revalidation (rule 48). Unresolved identity after a signed-in session, and a retry after a
  // cold failure, still count as pending.
  const confirmedSignedOutRef = useRef(false);
  if (session?.user) confirmedSignedOutRef.current = false;
  else if (!sessionRequestPending && !error) confirmedSignedOutRef.current = true;
  const isPending = sessionRequestPending && !confirmedSignedOutRef.current;
  const [githubReauthMessage, setGitHubReauthMessage] = useState<string | null>(null);
  // True when the account has no GitHub link at all: signing out cannot fix that, connecting can.
  const [githubNotConnected, setGithubNotConnected] = useState(false);
  // Set only while this page shows a saved chat and the server has not said who is signed in.
  const unconfirmed = useUnconfirmedIdentity();
  const [activeCacheNamespace, setActiveCacheNamespace] = useState<string | null | undefined>(
    () => buildLibraryCacheNamespace(unconfirmed?.identity.id) ?? undefined
  );

  // Cache every successful session
  if (session?.user) {
    lastGoodSessionRef.current = session;
  } else if (!error && !isPending) {
    // Clean null from server (intentional signout or expired session) — clear cache.
    // Only preserve the cache when there's an error (transient network failure).
    lastGoodSessionRef.current = null;
  }

  // Use cached session when a refetch error wipes the current one
  const effectiveSession = session?.user
    ? session
    : error && lastGoodSessionRef.current
      ? lastGoodSessionRef.current
      : session;

  const user = effectiveSession?.user ?? null;
  const sessionUser = user as (Record<string, unknown> & NonNullable<typeof user>) | null;
  const role = (sessionUser?.role as UserRole) ?? 'user';
  const status = (sessionUser?.status as UserStatus) ?? 'active';

  const enrichedUser: User | null = useMemo(
    () => (user ? { ...user, role, status } : null),
    [user, role, status]
  );
  const secondFactorPending = isSecondFactorPending(effectiveSession);
  // Until the second factor is verified, nothing of the account's is unlocked: caches,
  // analytics and connection secrets treat the browser as signed out.
  const identityId = secondFactorPending ? undefined : enrichedUser?.id;
  const isSuperadmin = role === 'superadmin';
  const isApproved = status === 'active' || role === 'superadmin' || role === 'admin';

  // A saved identity stands until the server answers, and an answer is all or nothing: the same
  // user, approved and past the second factor, or the saved chat goes. A check that failed
  // (offline, a server error) is not an answer.
  const isAnswered = Boolean(session?.user) || (!sessionRequestPending && !error);
  const isRefused = !sessionRequestPending && isSessionRefused(error);
  const unconfirmedId = unconfirmed?.identity.id;
  const isConfirmed = isAnswered && identityId !== undefined && isApproved;
  const isSavedIdentityConfirmed = isConfirmed && identityId === unconfirmedId;
  const isSavedIdentityRejected =
    unconfirmed !== null &&
    (unconfirmed.rejected || (isAnswered && !isSavedIdentityConfirmed) || isRefused);
  const isUnconfirmed =
    unconfirmed !== null && !isSavedIdentityRejected && !isSavedIdentityConfirmed;

  // Before paint, so the reads the chat already asked for leave as soon as the answer is known.
  useLayoutEffect(() => {
    if (isSavedIdentityRejected) void rejectSavedIdentity();
    else if (unconfirmedId && isSavedIdentityConfirmed) {
      confirmSavedIdentity();
      clearLegacyLibraryCache();
    }
  }, [isSavedIdentityConfirmed, isSavedIdentityRejected, unconfirmedId]);

  // Initialize BroadcastChannel listener for cross-tab auth revocation
  useEffect(() => {
    initAuthBroadcastListener();
    return () => teardownAuthBroadcastListener();
  }, []);

  const nextCacheNamespace = buildLibraryCacheNamespace(identityId);
  // A failed cold verification is unknown, not a confirmed signed-out identity.
  const canResolveCacheNamespace =
    !isSavedIdentityRejected && (Boolean(identityId) || (!isPending && !error));
  const canShowSignedOutVerificationError =
    activeCacheNamespace === null && !isPending && Boolean(error) && !identityId;
  const isCacheNamespaceTransitioning =
    isUnconfirmed || activeCacheNamespace === undefined
      ? !isUnconfirmed && canResolveCacheNamespace
      : (!canResolveCacheNamespace && !canShowSignedOutVerificationError) ||
        activeCacheNamespace !== nextCacheNamespace;

  // Rehydrate the persisted query cache for the RESOLVED namespace (never the
  // in-flight one). Holding the spinner over this is what makes a reload paint
  // from cache rather than from an empty state — the restore is a single
  // IndexedDB read, bounded by a timeout that fails open, and a signed-out
  // session never waits at all.
  const isRestoringPersistedQueryCache = useQueryCachePersistence(
    activeCacheNamespace,
    identityId ?? unconfirmedId ?? '',
    unconfirmed === null
  );

  useLayoutEffect(() => {
    if (!canResolveCacheNamespace || activeCacheNamespace === nextCacheNamespace) return;

    const previousNamespace = activeCacheNamespace;
    const isInitialNamespaceResolution = previousNamespace === undefined;

    if (!isInitialNamespaceResolution) {
      cleanupAuthSecrets();
      broadcastAuthRevocation();
      if (previousNamespace) clearLibraryCache(previousNamespace);
      // The persisted query cache is namespaced by identity, so the next user
      // cannot read this record — but leaving it on disk after the account it
      // belongs to is gone serves no purpose. Drop it for the same reason
      // clearLibraryCache runs here.
      discardPersistedQueryCache(previousNamespace);
    }

    queryClient.clear();
    if (!isInitialNamespaceResolution || nextCacheNamespace) {
      clearLegacyLibraryCache();
    }
    setActiveCacheNamespace(nextCacheNamespace);
    if (nextCacheNamespace) resetAuthRevoked();
  }, [activeCacheNamespace, canResolveCacheNamespace, nextCacheNamespace]);

  // Handle bfcache restoration: when the page is restored from cache,
  // proactively clean up connection state. cleanupAuthSecrets() is
  // idempotent, so calling it unconditionally on restore is safe — a
  // still-authenticated user will resetAuthRevoked and re-fetch tokens.
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      // Before the identity is confirmed nothing was fetched, so there is nothing to clean up.
      if (event.persisted && !isUnconfirmed) {
        cleanupAuthSecrets();
        if (identityId) resetAuthRevoked();
      }
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, [identityId, isUnconfirmed]);

  // Remember who the server confirmed, so the installed app can open their saved chat first next
  // time. `session` is a dependency so that every fresh answer renews it.
  const confirmedId = isConfirmed ? identityId : undefined;
  const confirmedName = enrichedUser?.name ?? null;
  // A refusal counts too, unless this page is still working for a user confirmed earlier.
  const hasAnswerToKeep = isAnswered || (isRefused && !identityId);
  useEffect(() => {
    if (!hasAnswerToKeep || isSavedIdentityRejected) return;
    rememberIdentity(confirmedId ? { id: confirmedId, name: confirmedName } : null);
  }, [confirmedId, confirmedName, hasAnswerToKeep, isSavedIdentityRejected, session]);

  // Sync authenticated userId to analytics tracker
  useEffect(() => {
    setUserId(identityId ?? null);
  }, [identityId]);

  // After the second factor is verified, refresh the shared session atom past BetterAuth's signed
  // cookie cache (which still holds the pending copy for up to its maxAge). One read, the atom's
  // own: a separate uncached read followed by a cached refetch could succeed and then be thrown
  // away. If this read fails, the atom keeps the pending copy and reports `error`, and the
  // challenge offers to retry the read (the factor is already spent).
  const handleSecondFactorVerified = useCallback(async () => {
    await refetch({ query: { disableCookieCache: true } });
  }, [refetch]);

  useEffect(() => {
    const onGitHubReauthRequired = (event: Event) => {
      const detail =
        event instanceof CustomEvent
          ? (event.detail as { message?: unknown; code?: unknown })
          : null;
      // Settings already owns the canonical connection controls.
      if (
        detail?.code === 'GITHUB_NOT_CONNECTED' &&
        window.location.pathname === '/settings/github'
      )
        return;
      setGithubNotConnected(detail?.code === 'GITHUB_NOT_CONNECTED');
      setGitHubReauthMessage(
        typeof detail?.message === 'string' && detail.message.length > 0
          ? detail.message
          : 'Your GitHub authorization has expired — please sign out and back in'
      );
    };

    window.addEventListener(GITHUB_REAUTH_REQUIRED_EVENT, onGitHubReauthRequired);
    return () => window.removeEventListener(GITHUB_REAUTH_REQUIRED_EVENT, onGitHubReauthRequired);
  }, []);

  const handleGitHubReauth = async () => {
    if (githubNotConnected) {
      try {
        window.location.assign('/settings/github');
      } catch (err) {
        setGitHubReauthMessage(err instanceof Error ? err.message : 'Could not connect GitHub');
      }
      return;
    }
    await signOut();
  };

  const isAuthenticated = !!user && !secondFactorPending;
  const savedUser = useMemo(
    () => (unconfirmed ? unconfirmedUser(unconfirmed.identity) : null),
    [unconfirmed]
  );
  const shownUser = isUnconfirmed ? savedUser : enrichedUser;
  const effectiveIsRefetching = isRefetching ?? false;

  const value: AuthContextValue = useMemo(
    () => ({
      user: shownUser,
      isLoading: isPending,
      isAuthenticated,
      isSuperadmin,
      isApproved,
      isRefetching: effectiveIsRefetching,
      secondFactorPending,
      sessionError: error ? 'Session verification is temporarily unavailable.' : null,
      retrySession: () => {
        void refetch();
      },
      isUnconfirmed,
    }),
    [
      shownUser,
      isUnconfirmed,
      isPending,
      isAuthenticated,
      isSuperadmin,
      isApproved,
      effectiveIsRefetching,
      secondFactorPending,
      error,
      refetch,
    ]
  );

  return (
    <AuthContext.Provider value={value}>
      {secondFactorPending && enrichedUser && !unconfirmed ? (
        <SecondFactorChallenge
          email={enrichedUser.email}
          onVerified={handleSecondFactorVerified}
          refreshFailed={Boolean(error)}
        />
      ) : isSavedIdentityRejected ||
        isCacheNamespaceTransitioning ||
        isRestoringPersistedQueryCache ? (
        // Keep the SAME affordance ProtectedRoute was already showing while the
        // session resolved, so restoring the persisted cache continues one
        // uninterrupted spinner instead of unmounting it into a silent blank
        // screen. Without this the sequence is spinner -> void -> content, and a
        // screen reader hears "Verifying your session" and then nothing at all.
        <div
          className="min-h-[var(--sam-app-height)] flex items-center justify-center bg-canvas"
          role="status"
          aria-label="Verifying your session"
        >
          <Spinner size="lg" />
        </div>
      ) : (
        children
      )}
      {githubReauthMessage && (
        <div
          className="sam-glass sam-glass-rim sam-glass-live fixed inset-x-4 bottom-4 z-50 mx-auto max-w-md rounded-[var(--sam-radius-pane)] p-4 shadow-dropdown break-words"
          role="alert"
        >
          <p className="text-sm font-medium text-fg-primary">
            {githubNotConnected ? 'Connect GitHub to continue' : 'GitHub sign-in required'}
          </p>
          <p className="mt-1 text-sm text-fg-secondary">{githubReauthMessage}</p>
          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              className="sam-raised min-h-11 rounded-md border border-border px-3 py-2 text-sm text-fg-secondary hover:bg-surface-hover"
              onClick={() => setGitHubReauthMessage(null)}
            >
              Dismiss
            </button>
            <button
              type="button"
              className="min-h-11 rounded-md bg-accent px-3 py-2 text-sm font-medium text-fg-on-accent hover:opacity-90"
              onClick={() => void handleGitHubReauth()}
            >
              {githubNotConnected ? 'Connect GitHub' : 'Sign out and reconnect'}
            </button>
          </div>
        </div>
      )}
    </AuthContext.Provider>
  );
}

/**
 * Hook to access auth context.
 */
export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
