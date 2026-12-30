import type { Env } from '../env';
import { d1ErrorCategory } from '../lib/d1-error-code';
import { log } from '../lib/logger';
import { resolveAdminSetting } from './admin-settings';
import { AdminSettingsUnavailableError } from './admin-settings-cache';
import { configFailureCategory } from './admin-settings-unavailable';
import { DEFAULT_CONFIG_READ_TIMEOUT_MS } from './config-read-deadline';
import { withDeadline } from './fetch-timeout';
import {
  type GitHubWebhookStep,
  GitHubWebhookUnavailableError,
} from './github-webhook-availability';
import {
  DEFAULT_GITHUB_WEBHOOK_D1_ATTEMPTS,
  DEFAULT_GITHUB_WEBHOOK_D1_RETRY_WINDOW_MS,
} from './github-webhook-retry-defaults';

function retryableWebhookFailure(step: GitHubWebhookStep, error: unknown): boolean {
  // A deadline may hide a commit: only the secret step contains reads alone.
  if (step === 'secret' && configFailureCategory(error) === 'deadline') return true;
  const category =
    error instanceof AdminSettingsUnavailableError ? error.d1Category : d1ErrorCategory(error);
  return category === 'd1_transient';
}

/**
 * One budget for the entire request, not one per intake step. Only call this with
 * operations whose partial/ambiguous completion is safe to repeat. Configuration
 * resolves alongside secret bootstrap, sharing its settings snapshot. Failure
 * recovery never needs a new configuration read. The caller owns the total deadline;
 * storage RPCs already in flight cannot be cancelled.
 */
export function githubWebhookRecovery(env: Env, signal?: AbortSignal) {
  let failures = 0;
  let firstFailureAt: number | undefined;
  let limits: Promise<{ attempts: number; windowMs: number }> | undefined;
  return async function recover<T>(
    step: GitHubWebhookStep,
    operation: () => Promise<T>
  ): Promise<T> {
    signal?.throwIfAborted();
    // Start before the first read, never after discovering the database is unavailable.
    limits ??= readRecoveryLimits(env);
    for (;;) {
      signal?.throwIfAborted();
      try {
        const result = await operation();
        signal?.throwIfAborted();
        return result;
      } catch (error) {
        signal?.throwIfAborted();
        const failureCategory = configFailureCategory(error);
        const unavailable = () =>
          new GitHubWebhookUnavailableError(
            step,
            failureCategory,
            error instanceof AdminSettingsUnavailableError ? error.diagnostic : undefined
          );
        if (!retryableWebhookFailure(step, error)) {
          if (step === 'secret') throw unavailable();
          throw error;
        }
        failures++;
        firstFailureAt ??= performance.now();
        const budget = await limits;
        signal?.throwIfAborted();
        if (failures >= budget.attempts || performance.now() - firstFailureAt >= budget.windowMs)
          throw unavailable();
        log.warn('github.webhook.d1_retry', { step, retry: failures });
      }
    }
  };
}

async function readRecoveryLimits(env: Env) {
  try {
    // Bound the entire settings lookup: its cache can repeat individual reads.
    const [attempts, windowMs] = await withDeadline(
      () =>
        Promise.all([
          resolveAdminSetting(env, 'operations.githubWebhookD1Attempts'),
          resolveAdminSetting(env, 'operations.githubWebhookD1RetryWindowMs'),
        ]),
      DEFAULT_CONFIG_READ_TIMEOUT_MS
    );
    return { attempts: Number(attempts), windowMs: Number(windowMs) };
  } catch {
    // Availability policy, not credential data: the registry's defaults are safe.
    return {
      attempts: DEFAULT_GITHUB_WEBHOOK_D1_ATTEMPTS,
      windowMs: DEFAULT_GITHUB_WEBHOOK_D1_RETRY_WINDOW_MS,
    };
  }
}
