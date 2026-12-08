import type { Env } from '../env';
import { d1ErrorCategory } from '../lib/d1-error-code';
import { log } from '../lib/logger';
import { resolveAdminSetting } from './admin-settings';
import { AdminSettingsUnavailableError } from './admin-settings-cache';

/**
 * One budget for the entire request, not one per intake step. Only call this with
 * operations whose partial/ambiguous completion is safe to repeat. Configuration
 * is lazy so healthy deliveries add no settings reads. The window bounds retry
 * starts; storage RPCs already in flight cannot be cancelled.
 */
export function githubWebhookRecovery(env: Env) {
  let failures = 0;
  let firstFailureAt: number | undefined;
  let limits: { attempts: number; windowMs: number } | undefined;
  return async function recover<T>(step: string, operation: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await operation();
      } catch (error) {
        const category =
          error instanceof AdminSettingsUnavailableError
            ? error.d1Category
            : d1ErrorCategory(error);
        if (category !== 'd1_transient') throw error;
        failures++;
        firstFailureAt ??= performance.now();
        if (!limits) {
          const [attempts, windowMs] = await Promise.all([
            resolveAdminSetting(env, 'operations.githubWebhookD1Attempts'),
            resolveAdminSetting(env, 'operations.githubWebhookD1RetryWindowMs'),
          ]);
          limits = { attempts: Number(attempts), windowMs: Number(windowMs) };
        }
        if (failures >= limits.attempts || performance.now() - firstFailureAt >= limits.windowMs)
          throw error;
        log.warn('github.webhook.d1_retry', { step, retry: failures });
      }
    }
  };
}
