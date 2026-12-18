import type { UserRole, UserStatus } from '@simple-agent-manager/shared';
import type { Context, MiddlewareHandler, Next } from 'hono';

import type { createAuth } from '../auth';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { expectJsonRecord } from '../lib/runtime-validation';
import {
  isAgentSignInSession,
  isPastHardExpiry,
  sessionHardExpiry,
} from '../services/agent-sign-in/session-cap';
import { withAuthReadDeadline } from '../services/read-auth-session';
import {
  assertUserAllowedBySignupApproval,
  assertUserNotSuspended,
  isSignupApprovalRequired,
} from '../services/signup-approval';
import {
  isSecondFactorPending,
  secondFactorRequiredError,
  type SessionSecondFactor,
  sessionSecondFactor,
  userHasTwoFactor,
} from '../services/two-factor/session-state';
import { errors } from './error';

/**
 * Extended context with authenticated user.
 */
export interface AuthContext {
  user: {
    id: string;
    email: string;
    name: string | null;
    avatarUrl: string | null;
    role: UserRole;
    status: UserStatus;
    /** The account has a confirmed second factor (`users.two_factor_enabled`). */
    twoFactorEnabled: boolean;
  };
  session: {
    id: string | null;
    token: string | null;
    expiresAt: Date;
    /**
     * Created by agent sign-in through workload identity (services/agent-sign-in/). Such a
     * session has a hard lifetime and must not mint longer-lived credentials; see
     * `rejectAgentSignInSession`.
     */
    agentSignIn: boolean;
    /** The agent sign-in session's hard expiry; null for an ordinary session. */
    hardExpiresAt: Date | null;
    /** When and how this session proved a second factor (services/two-factor/). */
    secondFactor: SessionSecondFactor;
    /** The user has two-factor on and this session has not proved it yet. */
    secondFactorPending: boolean;
  };
}

declare module 'hono' {
  interface ContextVariableMap {
    auth: AuthContext;
    /**
     * Per-request memo of `isSignupApprovalRequired`. Request-scoped only — never an
     * isolate cache, so an admin flipping approval still takes effect on the very next
     * request (`.claude/rules/02` "Unconditional Account-Denial Gates").
     */
    signupApprovalRequired: boolean;
    signupApprovalRead: Promise<{ value: boolean } | { error: unknown }>;
  }
}

/**
 * Resolve the status of an authenticated session user.
 *
 * `'system'` is the status of internal sentinel rows (e.g. the system user
 * `SYSTEM_USER_ID`, seeded by migration 0043). It is an input:false additionalField — only migrations
 * ever write it — so a real, OAuth-authenticated request must never carry it. If we
 * see it on a live session it is an anomaly (a sentinel row was somehow logged in, or
 * a row was mislabeled), so we log it and fall back to the least-privileged status
 * rather than silently coercing it to 'active' and granting access.
 */
function resolveSessionStatus(rawStatus: unknown, userId: string): UserStatus {
  if (typeof rawStatus !== 'string') {
    return 'active';
  }
  if (rawStatus === 'system') {
    log.warn('auth.system_status_anomaly', { userId });
    return 'pending';
  }
  return rawStatus as UserStatus;
}

function hardExpiryDate(sessionRecord: unknown): Date | null {
  const ms = sessionHardExpiry(sessionRecord);
  return ms === null ? null : new Date(ms);
}

type AuthSession = NonNullable<
  Awaited<ReturnType<Awaited<ReturnType<typeof createAuth>>['api']['getSession']>>
>;

/**
 * Project a validated BetterAuth session onto the request `auth` context shape.
 * Shared by requireAuth and optionalAuth so the role/status resolution lives in
 * exactly one place.
 */
function buildAuthContext(session: AuthSession): AuthContext {
  const sessionUser = expectJsonRecord(session.user, 'auth.session.user');
  const sessionRecord = expectJsonRecord(session.session, 'auth.session.session');
  return {
    user: {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name ?? null,
      avatarUrl: session.user.image ?? null,
      role: (typeof sessionUser.role === 'string' ? sessionUser.role : 'user') as UserRole,
      status: resolveSessionStatus(sessionUser.status, session.user.id),
      twoFactorEnabled: userHasTwoFactor(sessionUser),
    },
    session: {
      id:
        typeof sessionRecord.id === 'string' && sessionRecord.id.length > 0
          ? sessionRecord.id
          : null,
      token:
        typeof sessionRecord.token === 'string' && sessionRecord.token.length > 0
          ? sessionRecord.token
          : null,
      expiresAt: session.session.expiresAt,
      agentSignIn: isAgentSignInSession(sessionRecord),
      hardExpiresAt: hardExpiryDate(sessionRecord),
      secondFactor: sessionSecondFactor(sessionRecord),
      secondFactorPending: isSecondFactorPending(sessionUser, sessionRecord),
    },
  };
}

export interface RequireAuthOptions {
  /**
   * Admit a session that is still waiting for its second factor. Only the two-factor challenge
   * routes (`routes/two-factor-challenge.ts`) set this: every other route refuses such a session
   * with 403 SECOND_FACTOR_REQUIRED.
   */
  allowPendingSecondFactor?: boolean;
}

/**
 * Authentication middleware.
 * Validates session and adds user info to context.
 * Throws 401 if not authenticated.
 *
 * Resolves the session AT MOST ONCE per request. `projectsRoutes` registers
 * `use('/*', requireAuth(), requireApproved())` at `/api/projects/*`, which also matches
 * the separately mounted `/api/projects/:projectId/{tasks,sessions,library,…}` routers —
 * and those register auth again. Both layers really do run (pinned by
 * `tests/unit/middleware/auth-single-pass.test.ts`), which cost a second
 * `getSession` (2 sequential D1 queries) plus a second approval read on every
 * project sub-route request.
 *
 * Reuse is safe because `c.set('auth', …)` has exactly two writers — this function and
 * `optionalAuth` below — and both write only AFTER `assertUserNotSuspended` has passed for
 * the same request headers. The alternative fix, deleting the redundant registrations, was
 * rejected: a route that loses its ONLY auth registration is a security hole, and the
 * mounting order here is what keeps VM-agent callback routes on callback-JWT auth
 * (`.claude/rules/34`). Memoising leaves the set of authenticated routes byte-identical.
 */
export function requireAuth(
  options: RequireAuthOptions = {}
): MiddlewareHandler<{ Bindings: Env }> {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    if (!c.get('auth')) {
      // One fresh approval read overlaps auth configuration and session lookup. Nested
      // routers reuse this request's result; no cross-request approval cache is introduced.
      const approval = isSignupApprovalRequired(c.env).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      const session = await withAuthReadDeadline(c.env, c.req.raw, (auth) =>
        auth.api.getSession({
          headers: c.req.raw.headers,
          query: { disableCookieCache: true },
        })
      );
      if (!session?.user || isPastHardExpiry(session.session)) {
        throw errors.unauthorized('Authentication required');
      }
      const authContext = buildAuthContext(session);
      assertUserNotSuspended(authContext.user);
      c.set('auth', authContext);
      c.set('signupApprovalRead', approval);
    }
    // Checked on every pass, outside the memo: a nested registration that admits pending sessions
    // must not let a later one that does not skip the check. Pure, no I/O.
    if (c.get('auth').session.secondFactorPending && !options.allowPendingSecondFactor) {
      throw secondFactorRequiredError();
    }

    await next();
  };
}

/**
 * Optional authentication middleware.
 * If session exists, adds user info to context.
 * Does not throw if not authenticated.
 */
export function optionalAuth(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    try {
      const session = await withAuthReadDeadline(c.env, c.req.raw, (auth) =>
        auth.api.getSession({
          headers: c.req.raw.headers,
          query: { disableCookieCache: true },
        })
      );

      if (session?.user && !isPastHardExpiry(session.session)) {
        const authContext = buildAuthContext(session);
        assertUserNotSuspended(authContext.user);
        // A session still waiting for its second factor is not signed in yet.
        if (!authContext.session.secondFactorPending) c.set('auth', authContext);
      }
    } catch (e) {
      log.warn('optional_auth.check_failed', { error: String(e) });
    }

    await next();
  };
}

/**
 * Refuse a session created by agent sign-in through workload identity. Apply to every route that
 * mints a credential or grants access which outlives the session (personal access tokens,
 * device-flow approval, OAuth consent, webhook credentials, project invites and access approvals,
 * account approval and roles): otherwise a one-hour agent session could make itself lasting.
 * Must be used AFTER requireAuth(). No I/O: the marker comes back with the session.
 */
export function rejectAgentSignInSession(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    assertNotAgentSignInSession(c);
    await next();
  };
}

/**
 * The latest instant a credential minted for this request may stay valid: an agent sign-in
 * session's hard expiry, so a token it mints (terminal, port access, node management, local
 * forward) dies with it. Undefined for an ordinary session, whose tokens keep their own lifetime.
 */
export function credentialNotAfter(c: Context<{ Bindings: Env }>): Date | undefined {
  const auth = c.get('auth');
  return auth?.session.hardExpiresAt ?? undefined;
}

/** The check behind `rejectAgentSignInSession`, for handlers that refuse only some requests. */
export function assertNotAgentSignInSession(c: Context<{ Bindings: Env }>): void {
  const auth = c.get('auth');
  if (!auth) throw errors.unauthorized('Authentication required');
  if (!auth.session.agentSignIn) return;
  log.warn('agent_sign_in.credential_mint_refused', {
    userId: auth.user.id,
    sessionId: auth.session.id,
    path: new URL(c.req.url).pathname,
    action: 'rejected',
  });
  throw errors.forbidden('Agent sign-in sessions cannot create credentials or grant access');
}

/**
 * Approval middleware.
 * Suspended accounts are always blocked. When signup approval is enabled,
 * pending non-admin users are blocked; admins and superadmins otherwise pass.
 * Must be used AFTER requireAuth().
 */
export function requireApproved(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    const auth = c.get('auth');
    if (!auth) {
      throw errors.unauthorized('Authentication required');
    }

    // Read the approval setting at most once per request, for the same reason `requireAuth`
    // resolves the session at most once: this middleware is entered four times on every
    // project sub-route. The memo is on the request context, so it expires with the request
    // and cannot keep a de-approved account alive past the next one. The gate itself is
    // still evaluated on every pass.
    let required = c.get('signupApprovalRequired');
    if (required === undefined) {
      const read = c.get('signupApprovalRead');
      if (read) {
        const result = await read;
        if ('error' in result) throw result.error;
        required = result.value;
      } else required = await isSignupApprovalRequired(c.env);
      c.set('signupApprovalRequired', required);
    }

    assertUserAllowedBySignupApproval(required, auth.user);
    await next();
  };
}

/**
 * Superadmin middleware.
 * Requires the user to have the 'superadmin' role.
 * Must be used AFTER requireAuth().
 */
export function requireSuperadmin(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    const auth = c.get('auth');
    if (!auth) {
      throw errors.unauthorized('Authentication required');
    }

    if (auth.user.role !== 'superadmin') {
      throw errors.forbidden('Superadmin access required');
    }

    await next();
  };
}

/**
 * Helper to get authenticated user from context.
 * Throws if not authenticated.
 */
export function getAuth(c: Context): AuthContext {
  const auth = c.get('auth');
  if (!auth) {
    throw errors.unauthorized('Authentication required');
  }
  return auth;
}

/**
 * Helper to get user ID from context.
 * Throws if not authenticated.
 */
export function getUserId(c: Context): string {
  return getAuth(c).user.id;
}
