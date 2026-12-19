import type { Env } from '../env';
import { d1ErrorCategory } from '../lib/d1-error-code';
import { log } from '../lib/logger';
import { AppError } from '../middleware/error';
import { type AppDb, requireProjectCapability } from '../middleware/project-auth';
import { resolveAdminSettingDetailsMany } from './admin-settings';
import { DEFAULT_CONFIG_READ_TIMEOUT_MS } from './config-read-deadline';
import { IoTimeoutError, withDeadline } from './fetch-timeout';
import { DEFAULT_TASK_SUBMIT_AUTHORIZATION_RETRY_WINDOW_MS } from './task-submit-authorization-defaults';

export class TaskSubmitAuthorizationUnavailableError extends AppError {
  constructor(
    cause: unknown,
    public readonly retryAfterSeconds: number
  ) {
    super(
      503,
      'TASK_SUBMIT_AUTHORIZATION_UNAVAILABLE',
      'Project authorization is temporarily unavailable. Retry later.'
    );
    this.cause = cause;
  }
}

/**
 * Retry only this read-only guard, never its caller: route receipts and task/session
 * creation must not be replayed. Healthy reads add no settings I/O. Both REST's
 * pre-receipt guard and the shared REST/connector submission guard use this path.
 */
export async function requireTaskSubmitProjectCapability(
  env: Env,
  db: AppDb,
  projectId: string,
  userId: string
) {
  const read = () => requireProjectCapability(db, projectId, userId, 'task:write');
  try {
    return await read();
  } catch (originalError) {
    if (d1ErrorCategory(originalError) !== 'd1_transient') throw originalError;
    const unavailable = (windowMs: number) =>
      new TaskSubmitAuthorizationUnavailableError(originalError, Math.ceil(windowMs / 1_000));
    let limits;
    try {
      limits = await withDeadline(
        () =>
          resolveAdminSettingDetailsMany(env, [
            'operations.taskSubmitAuthorizationAttempts',
            'operations.taskSubmitAuthorizationRetryWindowMs',
          ]),
        DEFAULT_CONFIG_READ_TIMEOUT_MS
      );
    } catch {
      throw unavailable(DEFAULT_TASK_SUBMIT_AUTHORIZATION_RETRY_WINDOW_MS);
    }
    if (!limits[0] || !limits[1])
      throw unavailable(DEFAULT_TASK_SUBMIT_AUTHORIZATION_RETRY_WINDOW_MS);
    const attempts = Number(limits[0].value);
    const windowMs = Number(limits[1].value);
    try {
      return await withDeadline(async (signal) => {
        for (let attempt = 2; attempt <= attempts; attempt++) {
          signal.throwIfAborted();
          log.warn('task_submit.authorization_retry', { attempt, d1Category: 'd1_transient' });
          try {
            return await read();
          } catch (error) {
            if (d1ErrorCategory(error) !== 'd1_transient') throw error;
          }
        }
        throw unavailable(windowMs);
      }, windowMs);
    } catch (error) {
      if (error instanceof IoTimeoutError) throw unavailable(windowMs);
      throw error;
    }
  }
}
