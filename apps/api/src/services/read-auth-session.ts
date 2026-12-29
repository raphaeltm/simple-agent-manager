import { type Auth, createAuth } from '../auth';
import type { Env } from '../env';
import { d1ErrorCategory } from '../lib/d1-error-code';
import {
  createRequestScopedD1,
  resolveD1BindingIdentity,
  resolveD1SessionMode,
} from '../lib/d1-session';
import { log } from '../lib/logger';
import { AppError } from '../middleware/error';
import { resolveAdminSettingDetailsMany } from './admin-settings';
import { AdminSettingsUnavailableError } from './admin-settings-cache';
import { DEFAULT_AUTH_READ_ATTEMPTS, DEFAULT_CONFIG_READ_TIMEOUT_MS } from './config-read-deadline';
import { IoTimeoutError, withDeadline } from './fetch-timeout';

/** GET only: retry a stalled read with a fresh D1 session, never cached authorization data. */
export async function withAuthReadDeadline<T>(
  env: Env,
  request: Request,
  read: (auth: Auth) => Promise<T>
): Promise<T> {
  request.signal.throwIfAborted();
  const startedAt = Date.now();
  let attempts = DEFAULT_AUTH_READ_ATTEMPTS;
  let finishLimits!: (attempts: number) => void;
  const retryAttempts = new Promise<number>((resolve) => {
    finishLimits = resolve;
  });
  const lookupBudget: { used: number; exhausted?: boolean } = { used: 0 };
  const firstController = new AbortController();
  const operation = async (readEnv: Env, signal: AbortSignal) => {
    const auth = await createAuth(readEnv, {
      sessionReadRecovery: { attempts: () => retryAttempts, signal, lookupBudget },
    });
    return read(auth);
  };
  // Start the normal read alongside limit resolution. Both share the existing settings
  // snapshot, so adding a deadline does not add a configuration round trip or waterfall.
  let firstReadSettled = false;
  const firstRead = operation(env, AbortSignal.any([request.signal, firstController.signal])).then(
    (response) => {
      firstReadSettled = true;
      return { response };
    },
    (error: unknown) => {
      firstReadSettled = true;
      return { error };
    }
  );
  let timeoutMs = DEFAULT_CONFIG_READ_TIMEOUT_MS;
  try {
    const limits = await withDeadline(
      () =>
        resolveAdminSettingDetailsMany(env, [
          'performance.configReadTimeoutMs',
          'performance.authReadAttempts',
        ]),
      timeoutMs,
      request.signal
    );
    timeoutMs = Number(limits[0]?.value ?? timeoutMs);
    attempts = Number(limits[1]?.value ?? attempts);
  } catch (error) {
    if (request.signal.aborted) throw error;
    // The first bootstrap load may itself have timed out. Its pending entry is evicted;
    // use the bounded bootstrap default to try the actual read again.
  } finally {
    // Resolving limits wakes a failed first lookup's retry in a microtask, before
    // the outer timer can fire. Fence unfinished work if bootstrap used its budget;
    // preserve a read that already finished while settings were still loading.
    if (!firstReadSettled && Date.now() - startedAt >= timeoutMs) {
      firstController.abort(new IoTimeoutError('Session read deadline exceeded'));
    }
    finishLimits(attempts);
  }
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const readEnv =
        attempt === 0
          ? env
          : {
              ...env,
              DATABASE: createRequestScopedD1(
                resolveD1BindingIdentity(env.DATABASE),
                resolveD1SessionMode(env)
              ),
            };
      return await withDeadline(
        async (signal) => {
          if (attempt > 0) return operation(readEnv, signal);
          firstController.signal.throwIfAborted();
          const result = await firstRead;
          if ('error' in result) throw result.error;
          return result.response;
        },
        attempt === 0 ? Math.max(1, timeoutMs - (Date.now() - startedAt)) : timeoutMs,
        request.signal
      );
    } catch (error) {
      if (attempt === 0) firstController.abort(error);
      if (request.signal.aborted) throw error;
      // BetterAuth preserves the exhausted adapter cause inside its APIError.
      // The adapter already spent this request's shared lookup budget; do not
      // turn its transient exhaustion into 500 or grant another set of reads.
      const databaseTransient =
        lookupBudget.exhausted === true && d1ErrorCategory(error) === 'd1_transient';
      const retryable =
        error instanceof IoTimeoutError ||
        error instanceof AdminSettingsUnavailableError ||
        databaseTransient;
      if (!retryable) throw error;
      if (attempt + 1 === attempts || (databaseTransient && lookupBudget.used >= attempts)) {
        // The public error deliberately hides causes. Keep only fixed diagnostic
        // vocabulary so configuration failures cannot be mistaken for deadline exhaustion.
        let failureKind = databaseTransient ? 'database' : 'deadline';
        if (error instanceof AdminSettingsUnavailableError)
          failureKind = 'admin_settings_unavailable';
        log.warn('auth_read.unavailable', {
          failureKind,
          ...(databaseTransient ? { d1Category: 'd1_transient' } : {}),
          ...(error instanceof AdminSettingsUnavailableError && error.d1Category
            ? { d1Category: error.d1Category }
            : {}),
          ...(error instanceof AdminSettingsUnavailableError ? error.diagnostic : {}),
          attemptsUsed: attempt + 1,
          sessionLookups: lookupBudget.used,
        });
        break;
      }
    }
  }
  throw new AppError(
    503,
    'AUTH_UNAVAILABLE',
    'Session verification is temporarily unavailable. Retry.'
  );
}

export async function readAuthSession(env: Env, request: Request): Promise<Response> {
  try {
    return await withAuthReadDeadline(env, request, (auth) => auth.handler(request));
  } catch (error) {
    if (request.signal.aborted) throw error;
    return Response.json(
      {
        error: 'AUTH_UNAVAILABLE',
        message: 'Session verification is temporarily unavailable. Retry.',
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
