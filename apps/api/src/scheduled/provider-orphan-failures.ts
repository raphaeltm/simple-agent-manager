/** Safe, durable diagnostics shared by provider orphan discovery and deletion. */
import { ProviderError } from '@simple-agent-manager/providers';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { persistError } from '../services/observability';

// Safety ceiling: one immediate replay; installations can disable it with a value of 1.
export const DEFAULT_PROVIDER_ORPHAN_LIST_MAX_ATTEMPTS = 2;

export interface OrphanAccount {
  credentialSource: 'platform' | 'user' | 'project' | 'infrastructure';
  credentialReference: string | null;
  provider: string | null;
  userId?: string | null;
  projectId?: string | null;
}

export const INFRASTRUCTURE_ACCOUNT: OrphanAccount = {
  credentialSource: 'infrastructure',
  credentialReference: null,
  provider: null,
};

export type OrphanOperation =
  | 'resolveCredential'
  | 'listCredentials'
  | 'advanceCredentialCursor'
  | 'readLastRun'
  | 'writeLastRun'
  | 'listVMs'
  | 'loadClaims'
  | 'getVM'
  | 'deleteVM'
  | 'requestVMDeletion';

/** Only named transient HTTP conditions / typed transport failures may replay a read. */
export function isRetryableInventoryFailure(error: unknown): boolean {
  if (error instanceof Error && error.name === 'TimeoutError') return true;
  if (!(error instanceof ProviderError)) return false;
  // 408: request timeout; 500/502/503/504: temporary upstream failure.
  // Throttling (429) waits for the next tick. Auth/config/ownership conflicts are not replayed.
  return [408, 500, 502, 503, 504].includes(error.statusCode ?? 0);
}

export async function recordOrphanFailure(
  env: Env,
  account: OrphanAccount,
  operation: OrphanOperation,
  error: unknown,
  options: { attempt?: number; retrying?: boolean; providerInstanceId?: string } = {}
): Promise<void> {
  const { level, ...failure } = failureDisposition(account, operation, error, options.retrying);
  // Never serialize the error/message/stack, provider body, config or credential object.
  // A provider can echo a token in any of those. These fields are an explicit allowlist.
  const context = {
    recoveryType: 'provider_orphan_reconciliation',
    credentialSource: account.credentialSource,
    credentialReference: account.credentialReference,
    provider: account.provider,
    userId: account.userId ?? null,
    projectId: account.projectId ?? null,
    operation,
    attempt: options.attempt ?? 1,
    providerInstanceId: options.providerInstanceId ?? null,
    ...failure,
  };
  log[level]('provider_orphan.operation_failed', context);
  // persistError normally guards its own failure. Keep this boundary safe even if an adapter
  // throws: failure reporting must not abort other accounts or weaken ownership checks.
  try {
    await persistError(
      env.OBSERVABILITY_DATABASE,
      {
        source: 'api',
        level,
        message: `Provider orphan operation failed: ${operation}`,
        context,
        userId: account.userId,
      },
      env
    );
  } catch {
    log.error('provider_orphan.failure_persistence_failed', context);
  }
}

function failureDisposition(
  account: OrphanAccount,
  operation: OrphanOperation,
  error: unknown,
  retrying = false
) {
  const statusCode = error instanceof ProviderError ? (error.statusCode ?? null) : null;
  const infrastructure =
    account.credentialSource === 'infrastructure' ||
    ['loadClaims', 'listCredentials', 'advanceCredentialCursor'].includes(operation);
  let failureCategory = 'operation-failed';
  let recoveryAction = 'inspect-account-operation';
  if (statusCode === 401) {
    failureCategory = 'credential-rejected';
    recoveryAction =
      account.credentialSource === 'platform'
        ? 'repair-platform-credential'
        : 'repair-account-credential';
  } else if (isRetryableInventoryFailure(error) || statusCode === 429) {
    failureCategory = 'transient';
    recoveryAction = 'retry-next-tick';
  }
  if (infrastructure) recoveryAction = 'inspect-infrastructure';
  if (retrying) recoveryAction = 'retry-if-budget';
  const level: 'error' | 'warn' =
    infrastructure || (account.credentialSource === 'platform' && !retrying) ? 'error' : 'warn';
  return { statusCode, failureCategory, recoveryAction, level };
}
