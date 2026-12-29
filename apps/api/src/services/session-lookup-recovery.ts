import type { DBAdapter } from 'better-auth';

import { d1ErrorCategory } from '../lib/d1-error-code';
import { AppError } from '../middleware/error';

/** A budget shared with the caller's existing session-read deadline. */
export interface SessionReadRecovery {
  attempts: () => Promise<number>;
  signal: AbortSignal;
  /** Shared across outer timeout attempts, so recovery layers cannot multiply. */
  lookupBudget: { used: number; exhausted?: boolean };
}

/**
 * Retry only BetterAuth's read-only session lookup (including its user join), before
 * BetterAuth turns the driver cause into a generic HTTP error. Refresh/delete/create
 * methods are deliberately untouched: even GET /get-session can perform writes.
 */
export function withSessionLookupRecovery(
  adapter: DBAdapter,
  recovery: SessionReadRecovery
): DBAdapter {
  return {
    ...adapter,
    findOne: async <T>(query: Parameters<DBAdapter['findOne']>[0]): Promise<T | null> => {
      // BetterAuth's findSession joins the user; deletion's separate pre-read does not.
      // Leave that cleanup path alone so an expired session still returns a denial.
      if (query.model !== 'session' || !query.join?.user) return adapter.findOne<T>(query);
      for (;;) {
        recovery.signal.throwIfAborted();
        if (recovery.lookupBudget.used > 0) {
          const attempts = await recovery.attempts();
          recovery.signal.throwIfAborted();
          if (recovery.lookupBudget.used >= attempts) {
            throw new AppError(503, 'AUTH_UNAVAILABLE', 'Session lookup budget exhausted. Retry.');
          }
        }
        recovery.lookupBudget.used++;
        try {
          return await adapter.findOne<T>(query);
        } catch (error) {
          if (d1ErrorCategory(error) !== 'd1_transient') {
            throw error;
          }
          const attempts = await recovery.attempts();
          recovery.signal.throwIfAborted();
          if (recovery.lookupBudget.used >= attempts) {
            // Only this read boundary can identify exhausted lookup recovery;
            // native errors from BetterAuth refresh writes must stay untouched.
            recovery.lookupBudget.exhausted = true;
            throw error;
          }
        }
      }
    },
  };
}
