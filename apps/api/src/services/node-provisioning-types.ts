/** Inputs of `provisionNode`. Split out of `node-provisioning.ts` (rule 18). */
import type { TaskMode } from '@simple-agent-manager/shared';

import type { DurableNodeAllocation } from './node-allocation-recovery';

/** Optional task context for cloud-init (enables message reporter on VM). */
export interface ProvisionTaskContext {
  projectId: string;
  chatSessionId: string;
  taskId: string;
  taskMode?: TaskMode;
}

/** Deployment node context for cloud-init (sets role=deployment + environmentId). */
export interface DeploymentProvisionContext {
  environmentId: string;
  projectId?: string | null;
}

export interface ProvisionNodeOptions {
  /**
   * When true, re-throw provider failures (preserving `ProviderError.category` and
   * `providerCode`) instead of silently writing a `status:'error'` node row and
   * returning. The TaskRunner size-fallback descent loop sets this so it can branch
   * on the error category (capacity → descend; anything else → fail fast).
   *
   * On a `transient_capacity` failure this also DELETES the failed node row before
   * throwing, so failed size attempts leave no orphaned `error` rows. Non-capacity
   * failures keep the existing `status:'error'` row before re-throwing.
   *
   * Legacy callers omit this and retain the original swallow-and-record behavior.
   */
  rethrowProviderError?: boolean;
  /** Persist caller recovery intent before removing a proven pre-identity rejection. */
  beforeRejectedNodeDelete?: () => Promise<void>;
  /** Durable direct allocation owner: retries reconcile this nonce, never repeat an uncertain POST. */
  durableAllocation?: DurableNodeAllocation;
  /** Explicit lifecycle cancellation for provider work; detached HTTP callers omit this. */
  signal?: AbortSignal;
  /** Fail-closed recovery-authority check at the provider allocation boundary. */
  assertExternalMutationAuthority?: () => Promise<void>;
  /** Project context used for placement-authority checks when no taskContext exists. */
  authorityProjectId?: string | null;
}

/** The project whose placement authority a provision is checked against. */
export function provisionAuthorityProjectId(
  taskContext: ProvisionTaskContext | undefined,
  options: ProvisionNodeOptions | undefined,
  deploymentContext: DeploymentProvisionContext | undefined
): string | null {
  return (
    taskContext?.projectId ?? options?.authorityProjectId ?? deploymentContext?.projectId ?? null
  );
}
