import { createProvider, type Provider, type VMInstance } from '@simple-agent-manager/providers';
import {
  DEFAULT_PROVIDER_ORPHAN_DESTROY_LIMIT,
  DEFAULT_PROVIDER_ORPHAN_MIN_AGE_MS,
} from '@simple-agent-manager/shared';
import { drizzle } from 'drizzle-orm/d1';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { getCredentialEncryptionKey } from '../lib/secrets';
import { resolveAdminSetting } from '../services/admin-settings';
import { createGcpProviderForEnv } from '../services/gcp-provider-factory';
import { createGcpTokenProvider } from '../services/gcp-token-provider';
import {
  SAM_ENVIRONMENT_LABEL_KEY,
  SAM_INSTALLATION_LABEL_KEY,
  SAM_MANAGED_LABEL_KEY,
  SAM_MANAGED_LABEL_VALUE,
  SAM_NODE_LABEL_KEY,
} from '../services/node-provider-labels';
import { getPlatformCloudCredential } from '../services/platform-credentials';
import { buildProviderConfig, parseGcpCredential } from '../services/provider-credential-codecs';
import { parseMs, parsePositiveInt, resolveCleanupConfig } from './node-cleanup/shared';
import {
  listInventoryCredentials,
  markInventoryCredentialAttempted,
  resolveInventoryProvider,
} from './provider-orphan-credentials';
import { DEFAULT_PROVIDER_ORPHAN_LIST_MAX_ATTEMPTS } from './provider-orphan-defaults';
import {
  deletionsStarted,
  type DestroyBounds,
  destroyEligibleCandidates,
  hasAmbiguousOwnershipLabels,
  type ProviderErrorKey,
} from './provider-orphan-destroy';
import {
  INFRASTRUCTURE_ACCOUNT,
  isRetryableInventoryFailure,
  type OrphanAccount,
  recordOrphanFailure,
} from './provider-orphan-failures';
import {
  type ClaimingNode,
  loadClaimingNodeStatuses,
  PROVIDER_ORPHAN_NODE_ID_PATTERN,
} from './provider-orphan-inventory';

export interface ProviderOrphanResult {
  enabled: boolean;
  skipped: boolean;
  skipReason: string | null;
  scanned: number;
  /** Deleted synchronously: the provider reported the deletion done. */
  destroyed: number;
  /** Deletion sent and accepted, not yet confirmed done (two-phase providers such as GCP). */
  deletionRequested: number;
  skippedUnlabeled: number;
  skippedForeignManaged: number;
  skippedForeignEnv: number;
  skippedForeignInstallation: number;
  skippedUnattributedInstallation: number;
  skippedAmbiguousOwnership: number;
  skippedYoung: number;
  skippedClaimed: number;
  skippedAmbiguousClaim: number;
  /** Platform-account and infrastructure failures: the sweep itself did not work. */
  errors: number;
  /**
   * Failures confined to one user or project cloud account (revoked token, deleted project,
   * failed list or delete there). Logged per account; they do not fail the platform sweep, so
   * one tenant's dead credential cannot mask a platform failure.
   */
  accountErrors: number;
}

export function emptyProviderOrphanResult(
  overrides: Partial<ProviderOrphanResult> = {}
): ProviderOrphanResult {
  return {
    enabled: true,
    skipped: false,
    skipReason: null,
    scanned: 0,
    destroyed: 0,
    deletionRequested: 0,
    skippedUnlabeled: 0,
    skippedForeignManaged: 0,
    skippedForeignEnv: 0,
    skippedForeignInstallation: 0,
    skippedUnattributedInstallation: 0,
    skippedAmbiguousOwnership: 0,
    skippedYoung: 0,
    skippedClaimed: 0,
    skippedAmbiguousClaim: 0,
    errors: 0,
    accountErrors: 0,
    ...overrides,
  };
}

export interface OwnershipScope {
  environmentLabel: string;
  installationId: string;
}

export interface Candidate {
  serverId: string;
  nodeId: string;
  createdAt: string;
}

type ProviderResolution =
  { provider: Provider; account: OrphanAccount } | { result: ProviderOrphanResult };
type Discovery = { servers: VMInstance[] } | { result: ProviderOrphanResult };
type OrphanBounds = DestroyBounds & { listMaxAttempts: number };

export async function reconcileProviderOrphans(
  env: Env,
  now: Date,
  scope: OwnershipScope
): Promise<ProviderOrphanResult> {
  const result = emptyProviderOrphanResult();
  const minAgeMs = parseMs(env.PROVIDER_ORPHAN_MIN_AGE_MS, DEFAULT_PROVIDER_ORPHAN_MIN_AGE_MS);
  const destroyLimit = parsePositiveInt(
    env.PROVIDER_ORPHAN_DESTROY_LIMIT,
    DEFAULT_PROVIDER_ORPHAN_DESTROY_LIMIT
  );
  const cleanupConfig = resolveCleanupConfig(env);
  const listMaxAttempts = await getProviderOrphanListMaxAttempts(env);
  const bounds: OrphanBounds = {
    listMaxAttempts,
    requestTimeoutMs: cleanupConfig.stoppedHandoffRequestTimeoutMs,
    deadline: Date.now() + cleanupConfig.stoppedHandoffSweepBudgetMs,
  };
  const resolution = await resolveProvider(env);
  if ('provider' in resolution) {
    await reconcileInventory(
      env,
      now,
      scope,
      resolution.provider,
      minAgeMs,
      destroyLimit,
      result,
      bounds,
      'errors',
      resolution.account
    );
  } else {
    Object.assign(result, resolution.result);
  }
  try {
    const credentials = await listInventoryCredentials(env);
    let lastAttempted: (typeof credentials)[number] | undefined;
    for (const credential of credentials) {
      if (Date.now() >= bounds.deadline || deletionsStarted(result) >= destroyLimit) break;
      try {
        const resolved = await resolveInventoryProvider(env, credential);
        if (resolved) {
          result.skipped = false;
          result.skipReason = null;
          await reconcileInventory(
            env,
            now,
            scope,
            resolved.provider,
            minAgeMs,
            destroyLimit,
            result,
            bounds,
            'accountErrors',
            inventoryAccount(credential)
          );
        }
      } catch (error) {
        // Resolving this account's credential failed: that account's failure.
        result.accountErrors++;
        await recordOrphanFailure(env, inventoryAccount(credential), 'resolveCredential', error);
      }
      lastAttempted = credential;
    }
    if (lastAttempted) {
      try {
        await markInventoryCredentialAttempted(env, lastAttempted);
      } catch (error) {
        result.errors++;
        await recordOrphanFailure(
          env,
          inventoryAccount(lastAttempted),
          'advanceCredentialCursor',
          error
        );
      }
    }
  } catch (error) {
    result.errors++;
    await recordOrphanFailure(env, INFRASTRUCTURE_ACCOUNT, 'listCredentials', error);
  }
  return result;
}

async function reconcileInventory(
  env: Env,
  now: Date,
  scope: OwnershipScope,
  provider: Provider,
  minAgeMs: number,
  destroyLimit: number,
  result: ProviderOrphanResult,
  bounds: OrphanBounds,
  providerErrors: ProviderErrorKey,
  account: OrphanAccount
): Promise<void> {
  const discovery = await discoverServers(env, provider, scope, bounds, account);
  if ('result' in discovery) {
    result[providerErrors] += discovery.result.errors;
    result.skipped = true;
    result.skipReason = discovery.result.skipReason;
    return;
  }
  result.scanned += discovery.servers.length;
  const candidates = classifyCandidates(discovery.servers, scope, now.getTime() - minAgeMs, result);
  logOwnershipSkips(result);
  if (candidates.length === 0) return;
  // A failed D1 claim lookup is shared infrastructure: it stays in `errors` (failed sweep) even
  // inside a user/project account.
  const claims = await loadClaimsOrAbort(env, candidates, result, account);
  if ('result' in claims) {
    Object.assign(result, claims.result);
    return;
  }
  await destroyEligibleCandidates(
    env,
    provider,
    candidates,
    claims.rows,
    scope,
    minAgeMs,
    destroyLimit,
    result,
    bounds,
    providerErrors,
    account
  );
}

async function resolveProvider(env: Env): Promise<ProviderResolution> {
  let account: OrphanAccount = {
    credentialSource: 'platform',
    credentialReference: null,
    provider: null,
  };
  try {
    const credential = await getPlatformCloudCredential(
      drizzle(env.DATABASE),
      getCredentialEncryptionKey(env),
      undefined,
      (selected) => {
        account = {
          credentialSource: 'platform',
          credentialReference: `platform_credentials:${selected.credentialId}`,
          provider: selected.provider,
        };
      }
    );
    if (!credential) {
      return {
        result: emptyProviderOrphanResult({
          skipped: true,
          skipReason: 'no-platform-credential',
        }),
      };
    }
    account = {
      credentialSource: 'platform',
      credentialReference: credential.credentialId
        ? `platform_credentials:${credential.credentialId}`
        : null,
      provider: credential.provider,
    };
    if (credential.provider === 'gcp') {
      const gcpCredential = parseGcpCredential(credential.decryptedToken);
      // Match installation catalog reads: platform credentials act as their creator,
      // without a SAM project scope. The token provider handles WIF and key credentials.
      const tokenProvider = createGcpTokenProvider(
        gcpCredential,
        {
          credentialSource: 'platform',
          userId: credential.createdBy ?? 'installation',
          projectId: null,
        },
        env
      );
      return {
        provider: await createGcpProviderForEnv(env, gcpCredential, tokenProvider),
        account,
      };
    }
    return {
      account,
      provider: createProvider(
        buildProviderConfig(credential.provider, credential.decryptedToken, env)
      ),
    };
  } catch (err) {
    await recordOrphanFailure(env, account, 'resolveCredential', err);
    return {
      result: emptyProviderOrphanResult({
        skipped: true,
        skipReason: 'credential-resolution-failed',
        errors: 1,
      }),
    };
  }
}

async function discoverServers(
  env: Env,
  provider: Provider,
  scope: OwnershipScope,
  bounds: OrphanBounds,
  account: OrphanAccount
): Promise<Discovery> {
  // One idempotent read replay only; reserve a full request budget before starting it.
  // Mutating operations are never replayed here. Exhaustion leaves the sweep failed and
  // eligible for the next cron tick, rather than hiding a real platform outage.
  const maxAttempts = bounds.listMaxAttempts;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return {
        servers: await provider.listVMs(
          {
            [SAM_MANAGED_LABEL_KEY]: SAM_MANAGED_LABEL_VALUE,
            [SAM_ENVIRONMENT_LABEL_KEY]: scope.environmentLabel,
            [SAM_INSTALLATION_LABEL_KEY]: scope.installationId,
          },
          {
            signal: AbortSignal.timeout(
              Math.max(1, Math.min(bounds.requestTimeoutMs, bounds.deadline - Date.now()))
            ),
          }
        ),
      };
    } catch (error) {
      const retrying =
        attempt < maxAttempts &&
        isRetryableInventoryFailure(error) &&
        Date.now() + bounds.requestTimeoutMs < bounds.deadline;
      await recordOrphanFailure(env, account, 'listVMs', error, { attempt, retrying });
      if (!retrying || Date.now() + bounds.requestTimeoutMs >= bounds.deadline) break;
    }
  }
  return {
    result: emptyProviderOrphanResult({
      skipped: true,
      skipReason: 'provider-list-failed',
      errors: 1,
    }),
  };
}

function inventoryAccount(
  credential: Awaited<ReturnType<typeof listInventoryCredentials>>[number]
): OrphanAccount {
  return {
    credentialSource: credential.projectId ? 'project' : 'user',
    credentialReference: `credentials:${credential.id}`,
    provider: credential.provider,
    userId: credential.userId,
    projectId: credential.projectId,
  };
}

function classifyCandidates(
  servers: VMInstance[],
  scope: OwnershipScope,
  ageFloor: number,
  result: ProviderOrphanResult
): Candidate[] {
  const candidates: Candidate[] = [];
  for (const server of servers) {
    const candidate = classifyCandidate(server, scope, ageFloor, result);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

function classifyCandidate(
  server: VMInstance,
  scope: OwnershipScope,
  ageFloor: number,
  result: ProviderOrphanResult
): Candidate | null {
  const labels = server.labels ?? {};
  if (hasAmbiguousOwnershipLabels(labels)) {
    result.skippedAmbiguousOwnership++;
    return null;
  }
  if (labels[SAM_MANAGED_LABEL_KEY] !== SAM_MANAGED_LABEL_VALUE) {
    result.skippedForeignManaged++;
    return null;
  }
  if (!labels[SAM_ENVIRONMENT_LABEL_KEY]) {
    result.skippedUnlabeled++;
    return null;
  }
  if (labels[SAM_ENVIRONMENT_LABEL_KEY] !== scope.environmentLabel) {
    result.skippedForeignEnv++;
    return null;
  }
  if (!labels[SAM_INSTALLATION_LABEL_KEY]) {
    result.skippedUnattributedInstallation++;
    return null;
  }
  if (labels[SAM_INSTALLATION_LABEL_KEY] !== scope.installationId) {
    result.skippedForeignInstallation++;
    return null;
  }
  const nodeId = labels[SAM_NODE_LABEL_KEY];
  if (!nodeId || !PROVIDER_ORPHAN_NODE_ID_PATTERN.test(nodeId)) {
    result.skippedUnlabeled++;
    return null;
  }
  const createdMs = Date.parse(server.createdAt);
  if (!Number.isFinite(createdMs) || createdMs > ageFloor) {
    result.skippedYoung++;
    return null;
  }
  return { serverId: server.id, nodeId, createdAt: server.createdAt };
}

function logOwnershipSkips(result: ProviderOrphanResult): void {
  const skipped =
    result.skippedForeignManaged +
    result.skippedForeignEnv +
    result.skippedUnattributedInstallation +
    result.skippedForeignInstallation +
    result.skippedAmbiguousOwnership +
    result.skippedUnlabeled;
  if (skipped === 0) return;
  log.warn('provider_orphan.ownership_skipped', {
    reason: 'provider resources were outside exact installation and control-plane scope',
    foreignManaged: result.skippedForeignManaged,
    foreignEnvironment: result.skippedForeignEnv,
    unattributed: result.skippedUnattributedInstallation,
    foreign: result.skippedForeignInstallation,
    ambiguous: result.skippedAmbiguousOwnership,
    malformedOrMissingScope: result.skippedUnlabeled,
    action: 'preserved without calling the provider delete boundary',
  });
}

async function loadClaimsOrAbort(
  env: Env,
  candidates: Candidate[],
  result: ProviderOrphanResult,
  account: OrphanAccount
): Promise<{ rows: Map<string, ClaimingNode> } | { result: ProviderOrphanResult }> {
  try {
    return {
      rows: await loadClaimingNodeStatuses(env, [
        ...new Set(candidates.map((candidate) => candidate.nodeId.toLowerCase())),
      ]),
    };
  } catch (err) {
    await recordOrphanFailure(env, account, 'loadClaims', err);
    return {
      result: {
        ...result,
        skipped: true,
        skipReason: 'claim-lookup-failed',
        errors: result.errors + 1,
      },
    };
  }
}

export async function getProviderOrphanListMaxAttempts(env: Env): Promise<number> {
  const value = await resolveAdminSetting(env, 'operations.providerOrphanListMaxAttempts');
  return value === 1 ? 1 : DEFAULT_PROVIDER_ORPHAN_LIST_MAX_ATTEMPTS;
}
