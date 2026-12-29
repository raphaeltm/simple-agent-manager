/**
 * Provider-allocation failure handling for one TaskRunner `node_provisioning`
 * attempt.
 *
 * Split out of `node-provisioning-step.ts` (rule 18). Decides what a failed
 * provider allocation means for the attempt chain, in this order:
 *
 *   1. A quota with a permitted offering it does not rule out left in the same
 *      tier → descend to it (`node-provisioning-quota-descent.ts`): a smaller
 *      Hetzner type under a core quota; for a GCP quota bucket (one metric in one
 *      region) a smaller type, another family or another region. No cooldown.
 *   2. The source refused the create outright (a provider account limit, or a
 *      `quota_exceeded` from any provider) and the plan has a later provider
 *      tier → record the domain cooldown where the error is an account limit,
 *      and move to that tier.
 *   3. Any provider account quota with no later tier → record the domain
 *      cooldown and park the task on `provider_account_capacity`; without an
 *      admission queue, fail with a message that says which limit was hit and
 *      what to do about it.
 *   4. Any other non-capacity failure → fail fast. `unknown`, timeouts, auth and
 *      invalid config never move to another provider: they can mean a VM was
 *      created after all, or that the credential is broken (rule 72).
 *   5. Transient capacity → the next permitted offering (in this tier or the
 *      next), else the pool's exhaustion policy.
 */
import {
  classifyHetznerAccountLimit,
  type HetznerAccountLimit,
  isTransientCapacityError,
  ProviderError,
} from '@simple-agent-manager/providers';
import type { PlacementAttemptDiagnostic } from '@simple-agent-manager/shared';

import { log } from '../../lib/logger';
import { NodeTunnelSetupRetryableError } from '../../services/node-tunnel-provisioning-failure';
import {
  describeProviderAccountLimit,
  getVmAdmissionConfig,
  recordVmProviderCapacityFailure,
  releaseVmProvisioningLease,
  type VmTaskAdmissionIdentity,
  waitForVmAdmissionCapacity,
} from '../../services/vm-admission-control';
import { scheduleAdmissionWait } from './node-provisioning-admission';
import {
  exhaustionPolicyQueues,
  exhaustionTerminalMessage,
  firstAttemptIndexAfterTier,
  type ProvisioningExhaustionPlan,
} from './node-provisioning-exhaustion';
import {
  coreLimitLabel,
  nextEligibleAttemptIndex,
  quotaDescentReason,
  quotaExclusionReason,
  quotaExhaustedReason,
  type QuotaRejection,
  quotaRejectionFor,
} from './node-provisioning-quota-descent';
import { discardProviderRejectedNode } from './node-provisioning-rejected-node';
import { persistPlacementDiagnostics } from './placement-diagnostics';
import type { TaskRunnerContext, TaskRunnerState } from './types';

export type ProvisioningAttemptFailureOutcome =
  { kind: 'next-attempt'; nextIndex: number; providerMessage: string | null } | { kind: 'waiting' };

export interface ProvisioningAttemptFailure {
  err: unknown;
  /** Index of the failed attempt in `exhaustionPlan.attempts`. */
  i: number;
  exhaustionPlan: ProvisioningExhaustionPlan;
  diagnosticAttempts: PlacementAttemptDiagnostic[];
  /** The failed attempt's own domain: cooldowns are recorded here. */
  admissionIdentity: VmTaskAdmissionIdentity | null;
  /** The most preferred tier's domain: an exhausted chain queues here. */
  primaryAdmissionIdentity: VmTaskAdmissionIdentity | null;
  createdNode: { id: string };
  /**
   * Quota rejections recorded so far in this attempt chain (Hetzner core quota, GCP quota
   * bucket). A new one is appended here so the step loop skips every offering it rules out.
   */
  quotaRejections: QuotaRejection[];
}

/**
 * Decide what a failed provider allocation means for the attempt chain. Returns
 * `next-attempt` with the index to try next and `waiting` once the task is
 * parked on the admission queue; throws a permanent error otherwise.
 */
export async function handleProvisioningAttemptFailure(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  failure: ProvisioningAttemptFailure
): Promise<ProvisioningAttemptFailureOutcome> {
  const {
    err,
    i,
    exhaustionPlan,
    diagnosticAttempts,
    admissionIdentity,
    primaryAdmissionIdentity,
    createdNode,
    quotaRejections,
  } = failure;
  const attempt = exhaustionPlan.attempts[i];
  const diagnosticAttempt = diagnosticAttempts[i];
  if (!attempt || !diagnosticAttempt) throw new Error('Missing provisioning attempt diagnostic');

  const providerError = err instanceof ProviderError ? err : null;
  const accountLimit = providerError ? classifyHetznerAccountLimit(providerError) : null;
  const rejection = quotaRejectionFor(providerError, attempt);
  if (rejection) {
    quotaRejections.push(rejection);
    recordQuotaExclusions(exhaustionPlan, diagnosticAttempts, i, quotaRejections);
  }
  const nextIndex = nextEligibleAttemptIndex(exhaustionPlan, i, quotaRejections);
  const sameTierNextIndex =
    nextIndex !== null && exhaustionPlan.attempts[nextIndex]?.tierIndex === attempt.tierIndex
      ? nextIndex
      : null;
  const laterTierIndex = firstAttemptIndexAfterTier(exhaustionPlan, i);
  const isCapacityFailure = providerError !== null && isTransientCapacityError(providerError);
  // The source refused to create anything for this request: no VM exists, and another
  // source's account is unaffected.
  const sourceRefused = accountLimit !== null || providerError?.category === 'quota_exceeded';
  const providerMessage = providerError ? providerError.message : null;

  diagnosticAttempt.outcome =
    isCapacityFailure || accountLimit || rejection ? 'capacity-exhausted' : 'failed';
  // Name the provider's own cause. A fixed string here is what made the originating
  // incident's `placement_explanation_json` say only "Provider allocation failed" — true,
  // and useless for working out that Hetzner could not place a cx53 in fsn1.
  const allocationCause = providerError ?? (err instanceof NodeTunnelSetupRetryableError ? err : null);
  const providerDetail = allocationCause ? `: ${allocationCause.message}` : '';
  diagnosticAttempt.reason =
    rejection && providerError && sameTierNextIndex !== null
      ? quotaDescentReason(rejection, providerError.message)
      : accountLimit && providerError
        ? `Provider account ${accountLimitLabel(accountLimit)} reached. Provider error: ${providerError.message}`
        : rejection && providerError
          ? quotaExhaustedReason(rejection, providerError.message)
          : diagnosticAttempt.outcome === 'capacity-exhausted'
            ? `Provider offering has no available capacity${providerDetail}`
            : `Provider allocation failed${providerDetail}`;
  await persistPlacementDiagnostics(state, rc, {
    attempts: diagnosticAttempts,
    selectedNodeId: null,
  });

  // Tunnel setup failed before any provider POST. provisionNode persisted discard recovery
  // before deleting the row; finish that idempotently and give the admission domain back.
  // Throw unchanged so the runner's existing per-step retry cap/backoff owns this episode.
  if (err instanceof NodeTunnelSetupRetryableError) {
    await discardProviderRejectedNode(state, rc, createdNode.id);
    await releaseVmProvisioningLease(
      rc.env,
      state.admissionScopeKey,
      state.taskId,
      state.admissionLeaseToken,
      'tunnel_setup_retry'
    );
    state.admissionScopeKey = null;
    state.admissionLeaseToken = null;
    await rc.ctx.storage.put('state', state);
    throw err;
  }

  // 1. An offering the quota does not rule out remains in this tier (a smaller Hetzner type
  //    under a core quota; for GCP a smaller type, another family or another region): descend
  //    without a domain cooldown, keeping this task's provisioning lease for the next attempt.
  if (rejection && sameTierNextIndex !== null) {
    await discardProviderRejectedNode(state, rc, createdNode.id);
    const nextAttempt = exhaustionPlan.attempts[sameTierNextIndex];
    log.info('task_runner_do.node_provisioning.quota_descent', {
      taskId: state.taskId,
      policy: exhaustionPlan.policy,
      quotaKind: rejection.kind,
      quotaMetric: rejection.kind === 'gcp-bucket' ? rejection.bucket.metric : null,
      quotaRegion: rejection.kind === 'gcp-bucket' ? rejection.bucket.region : null,
      coreClass: rejection.kind === 'hetzner-cores' ? rejection.limit.coreClass : null,
      fromProviderInstanceType: attempt.providerInstanceType,
      fromLocation: attempt.location,
      fromVcpuCount: attempt.candidate?.providerInstanceVcpuCount ?? null,
      toProviderInstanceType: nextAttempt?.providerInstanceType ?? null,
      toLocation: nextAttempt?.location ?? null,
      toVcpuCount: nextAttempt?.candidate?.providerInstanceVcpuCount ?? null,
      capacityPoolId: state.config.capacityPoolSelection?.poolId ?? null,
      providerCode: providerError?.providerCode,
    });
    return { kind: 'next-attempt', nextIndex: sameTierNextIndex, providerMessage };
  }

  // 2. This source refused the create, and a lower-ranked source remains. Record the
  //    domain's cooldown for every other task, then hand the chain to the next tier.
  //    The step releases this tier's lease when it enters the next one. Only an account
  //    limit `classifyVmProviderCapacityError` recognises writes a cooldown (Hetzner today):
  //    a GCP `quota_exceeded` names one region's quota, and a domain-wide cooldown would
  //    also block this credential's other regions. Such a tier is retried by the next task.
  if (sourceRefused && laterTierIndex !== null) {
    if (admissionIdentity) {
      await recordVmProviderCapacityFailure(rc.env, { scope: admissionIdentity, error: err });
    }
    await discardProviderRejectedNode(state, rc, createdNode.id);
    clearFailedAllocation(state);
    await rc.ctx.storage.put('state', state);
    const nextAttempt = exhaustionPlan.attempts[laterTierIndex];
    log.info('task_runner_do.node_provisioning.provider_tier_fallback', {
      taskId: state.taskId,
      policy: exhaustionPlan.policy,
      fromProvider: attempt.provider,
      toProvider: nextAttempt?.provider ?? null,
      fromProviderInstanceType: attempt.providerInstanceType,
      toProviderInstanceType: nextAttempt?.providerInstanceType ?? null,
      fromTier: attempt.tierIndex,
      toTier: nextAttempt?.tierIndex ?? null,
      providerCategory: providerError?.category ?? null,
      providerCode: providerError?.providerCode,
    });
    return { kind: 'next-attempt', nextIndex: laterTierIndex, providerMessage };
  }

  // 3. The account is out of this resource for every offering still permitted.
  if (admissionIdentity) {
    const providerCapacity = await recordVmProviderCapacityFailure(rc.env, {
      scope: admissionIdentity,
      error: err,
    });
    if (providerCapacity) {
      await discardProviderRejectedNode(state, rc, createdNode.id);
      await releaseVmProvisioningLease(
        rc.env,
        state.admissionScopeKey,
        state.taskId,
        state.admissionLeaseToken,
        'provider_account_capacity'
      );
      state.admissionScopeKey = null;
      state.admissionLeaseToken = null;
      await rc.ctx.storage.put('state', state);
      const retryAt = new Date(
        Date.now() + getVmAdmissionConfig(rc.env).providerCooldownMs
      ).toISOString();
      const waitResult = await waitForVmAdmissionCapacity(
        rc.env,
        admissionIdentity,
        'provider_account_capacity',
        retryAt,
        providerCapacity
      );
      if (waitResult.kind === 'expired') {
        await persistPlacementDiagnostics(state, rc, {
          selectedNodeId: null,
          queue: {
            state: 'expired',
            reason: waitResult.reason,
            waitDeadlineAt: waitResult.waitDeadlineAt,
          },
        });
        const detail =
          accountLimit && providerError
            ? ` ${accountLimitMessage(state, accountLimit, providerError)}`
            : '';
        throw Object.assign(new Error(`Timed out waiting for cloud capacity.${detail}`), {
          permanent: true,
        });
      }
      await scheduleAdmissionWait(state, rc, waitResult);
      return { kind: 'waiting' };
    }
  }

  // No admission queue to park on (admission is off for this domain). Still never
  // surface the bare provider string: say which limit was hit and what to do.
  if (accountLimit && providerError) {
    await releaseVmProvisioningLease(
      rc.env,
      state.admissionScopeKey,
      state.taskId,
      state.admissionLeaseToken,
      'provider_account_capacity'
    );
    state.admissionScopeKey = null;
    state.admissionLeaseToken = null;
    await rc.ctx.storage.put('state', state);
    throw Object.assign(new Error(accountLimitMessage(state, accountLimit, providerError)), {
      permanent: true,
    });
  }

  // 4. Any other non-capacity provider failure fails fast — never descend on
  //    invalid_config / auth_error / rate_limited / unknown.
  if (!isCapacityFailure) {
    await releaseVmProvisioningLease(
      rc.env,
      state.admissionScopeKey,
      state.taskId,
      state.admissionLeaseToken,
      'provisioning_failed'
    );
    state.admissionScopeKey = null;
    state.admissionLeaseToken = null;
    await rc.ctx.storage.put('state', state);
    const message = err instanceof Error ? err.message : 'Node provisioning failed';
    throw Object.assign(new Error(message), { permanent: true });
  }

  // 5. transient_capacity: SKU/region scarcity for one offering. An account quota
  // never reaches here — it either descended, moved tier or waited above, because
  // retrying same-or-larger offerings against an exhausted account multiplies cost
  // without any chance of succeeding.
  // The failed node row was already deleted inside provisionNode (decision #1).
  clearFailedAllocation(state);
  await rc.ctx.storage.put('state', state);

  if (nextIndex !== null) {
    const nextAttempt = exhaustionPlan.attempts[nextIndex];
    if (nextAttempt === undefined) {
      throw Object.assign(new Error('Internal error: provisioning attempt index out of range'), {
        permanent: true,
      });
    }
    log.info('task_runner_do.node_provisioning.exhaustion_fallback', {
      taskId: state.taskId,
      policy: exhaustionPlan.policy,
      fromProviderInstanceType: attempt.providerInstanceType,
      toProviderInstanceType: nextAttempt.providerInstanceType,
      fromLocation: attempt.location,
      toLocation: nextAttempt.location,
      capacityPoolId: state.config.capacityPoolSelection?.poolId ?? null,
      providerCode: providerError?.providerCode,
    });
    return { kind: 'next-attempt', nextIndex, providerMessage };
  }

  return terminalizeExhaustedPlan(
    state,
    rc,
    exhaustionPlan,
    primaryAdmissionIdentity,
    providerMessage
  );
}

function clearFailedAllocation(state: TaskRunnerState): void {
  state.stepResults.nodeId = null;
  state.stepResults.autoProvisioned = false;
  state.stepResults.provisionedVmSize = null;
}

/**
 * Every permitted offering is exhausted. The pool's `queue` policy parks the task on the SHARED
 * admission queue of the most preferred tier instead of failing it, so the wake retries in
 * preference order; `fail` and `fallback-chain` terminalize with the list of offerings tried.
 */
export async function terminalizeExhaustedPlan(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  exhaustionPlan: ProvisioningExhaustionPlan,
  primaryAdmissionIdentity: VmTaskAdmissionIdentity | null,
  lastProviderError: string | null
): Promise<{ kind: 'waiting' }> {
  await releaseVmProvisioningLease(
    rc.env,
    state.admissionScopeKey,
    state.taskId,
    state.admissionLeaseToken,
    'transient_capacity_exhausted'
  );
  state.admissionScopeKey = null;
  state.admissionLeaseToken = null;
  await rc.ctx.storage.put('state', state);

  const terminalMessage = exhaustionTerminalMessage(exhaustionPlan, lastProviderError);
  if (primaryAdmissionIdentity && exhaustionPolicyQueues(exhaustionPlan)) {
    const waitResult = await waitForVmAdmissionCapacity(
      rc.env,
      primaryAdmissionIdentity,
      'provider_transient_capacity'
    );
    if (waitResult.kind === 'expired') {
      await persistPlacementDiagnostics(state, rc, {
        selectedNodeId: null,
        queue: {
          state: 'expired',
          reason: waitResult.reason,
          waitDeadlineAt: waitResult.waitDeadlineAt,
        },
      });
      throw Object.assign(new Error(terminalMessage), { permanent: true });
    }
    await scheduleAdmissionWait(state, rc, waitResult);
    return { kind: 'waiting' };
  }
  throw Object.assign(new Error(terminalMessage), { permanent: true });
}

/** Give every not-yet-tried attempt the new rejection rules out a reason saying why. */
function recordQuotaExclusions(
  plan: ProvisioningExhaustionPlan,
  diagnosticAttempts: PlacementAttemptDiagnostic[],
  failedIndex: number,
  rejections: readonly QuotaRejection[]
): void {
  for (let index = failedIndex + 1; index < plan.attempts.length; index++) {
    const attempt = plan.attempts[index];
    const diagnostic = diagnosticAttempts[index];
    if (!attempt || !diagnostic || diagnostic.outcome !== 'not-attempted') continue;
    const reason = quotaExclusionReason(attempt, rejections);
    if (reason) diagnostic.reason = reason;
  }
}

function accountLimitLabel(limit: HetznerAccountLimit): string {
  if (limit.resource === 'cores') return coreLimitLabel(limit);
  return limit.resource === 'servers' ? 'server limit' : 'resource limit';
}

function accountLimitMessage(
  state: TaskRunnerState,
  limit: HetznerAccountLimit,
  error: ProviderError
): string {
  return describeProviderAccountLimit({
    limit,
    providerMessage: error.message,
    credentialSource: state.config.credentialAttributionSource ?? null,
  });
}
