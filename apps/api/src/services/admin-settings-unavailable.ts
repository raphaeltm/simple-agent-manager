import { d1CauseCode, type D1ErrorCategory, d1ErrorCategory } from '../lib/d1-error-code';
import { log } from '../lib/logger';
import { IoTimeoutError } from './fetch-timeout';

export type AdminSettingsOperation =
  | 'settings_read'
  | 'credential_read'
  | 'credential_decrypt'
  | 'setting_resolve'
  | 'settings_cache_init'
  | 'settings_snapshot_clone'
  | 'settings_flight_start'
  | 'settings_flight_join'
  | 'settings_snapshot_publish';
type Reason =
  | 'd1'
  | 'deadline'
  | 'unexpected'
  | 'invalid_result'
  | 'invalid_shape'
  | 'generation_changed'
  | 'snapshot_expired'
  | 'flight_replaced'
  | 'attempts_exhausted'
  | 'invalid_stored_value'
  | 'decryption_failed';
interface Diagnostic {
  operation: AdminSettingsOperation;
  reason: Reason;
  elapsedMs: number;
}

export type ConfigFailureCategory =
  'deadline' | 'overload' | 'network' | 'validation' | 'unavailable';

/** Fixed vocabulary only; never retain an exception, query, parameter or setting value. */
export function configFailureCategory(error: unknown): ConfigFailureCategory {
  if (error instanceof AdminSettingsUnavailableError) return error.failureCategory;
  if (error instanceof IoTimeoutError) return 'deadline';
  const code = d1CauseCode(error);
  if (code === 'D1_TIMEOUT') return 'deadline';
  if (code === 'D1_OVERLOADED' || code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED')
    return 'overload';
  if (code === 'D1_NETWORK') return 'network';
  return 'unavailable';
}

/** Never retain raw causes: D1, validation and crypto errors may contain secrets. */
export class AdminSettingsUnavailableError extends Error {
  readonly d1Category: D1ErrorCategory | undefined;
  readonly diagnostic: Diagnostic | undefined;
  readonly failureCategory: ConfigFailureCategory;

  constructor(error?: unknown, diagnostic?: Diagnostic) {
    super('Admin settings are unavailable; retry after the database recovers.');
    this.name = 'AdminSettingsUnavailableError';
    this.d1Category =
      error instanceof AdminSettingsUnavailableError ? error.d1Category : d1ErrorCategory(error);
    this.diagnostic =
      error instanceof AdminSettingsUnavailableError
        ? (error.diagnostic ?? diagnostic)
        : diagnostic;
    let category = configFailureCategory(error);
    if (diagnostic?.reason === 'deadline' || diagnostic?.reason === 'snapshot_expired')
      category = 'deadline';
    else if (
      diagnostic?.reason === 'invalid_result' ||
      diagnostic?.reason === 'invalid_shape' ||
      diagnostic?.reason === 'invalid_stored_value' ||
      diagnostic?.reason === 'decryption_failed'
    )
      category = 'validation';
    this.failureCategory = category;
  }
}

/** Called at the failing bootstrap boundary before generic availability wrapping. */
export function settingsUnavailable(
  error: unknown,
  operation: AdminSettingsOperation,
  startedAt: number,
  reason?: Reason
): AdminSettingsUnavailableError {
  if (error instanceof AdminSettingsUnavailableError && error.diagnostic) return error;
  const category =
    error instanceof AdminSettingsUnavailableError ? error.d1Category : d1ErrorCategory(error);
  let failureReason: Reason = 'unexpected';
  if (category) failureReason = 'd1';
  else if (error instanceof IoTimeoutError) failureReason = 'deadline';
  const diagnostic: Diagnostic = {
    operation,
    reason: reason ?? failureReason,
    elapsedMs: Math.max(0, Date.now() - startedAt),
  };
  log.warn('admin_settings.bootstrap_unavailable', {
    ...diagnostic,
    ...(category ? { d1Category: category } : {}),
  });
  return new AdminSettingsUnavailableError(error, diagnostic);
}
