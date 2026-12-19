import { type D1ErrorCategory, d1ErrorCategory } from '../lib/d1-error-code';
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

/** Never retain raw causes: D1, validation and crypto errors may contain secrets. */
export class AdminSettingsUnavailableError extends Error {
  readonly d1Category: D1ErrorCategory | undefined;
  readonly diagnostic: Diagnostic | undefined;

  constructor(error?: unknown, diagnostic?: Diagnostic) {
    super('Admin settings are unavailable; retry after the database recovers.');
    this.name = 'AdminSettingsUnavailableError';
    this.d1Category =
      error instanceof AdminSettingsUnavailableError ? error.d1Category : d1ErrorCategory(error);
    this.diagnostic =
      error instanceof AdminSettingsUnavailableError
        ? (error.diagnostic ?? diagnostic)
        : diagnostic;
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
