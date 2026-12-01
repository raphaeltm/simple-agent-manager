import type { DBAdapter } from 'better-auth';

import { d1ErrorCategory } from '../lib/d1-error-code';

/** A budget shared with the caller's existing session-read deadline. */
export interface SessionReadRecovery {
  attempts: () => Promise<number>;
  signal: AbortSignal;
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
      for (let attempt = 1; ; attempt++) {
        recovery.signal.throwIfAborted();
        try {
          return await adapter.findOne<T>(query);
        } catch (error) {
          if (query.model !== 'session' || d1ErrorCategory(error) !== 'd1_transient') {
            throw error;
          }
          const attempts = await recovery.attempts();
          recovery.signal.throwIfAborted();
          if (attempt >= attempts) throw error;
        }
      }
    },
  };
}
