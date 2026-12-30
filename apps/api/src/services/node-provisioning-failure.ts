import {
  isProviderCreateNotDispatched,
  isTransientCapacityError,
  ProviderError,
  type ProviderRequestContext,
  rethrowIfProviderRequestAborted,
} from '@simple-agent-manager/providers';
import type { CredentialProvider } from '@simple-agent-manager/shared';
import { and, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log, serializeError } from '../lib/logger';
import { CloudflareTunnelApiError } from './cloudflare-tunnel-api';
import { GcpApiError, sanitizeGcpError } from './gcp-errors';
import {
  durableAllocationMayHaveCreated,
  type DurableNodeAllocation,
  NodeAllocationUncertainError,
} from './node-allocation-recovery';
import type { ProvisionNodeOptions } from './node-provisioning';
import { settleNodeTunnelIngress } from './node-provisioning-ingress';
import {
  creatingProvisioningPredicate,
  releaseTunnelBeforeVm,
  truncateNodeErrorMessage,
} from './node-provisioning-predicates';
import { recordRejectedAllocationAbsence } from './node-rejection-proof';
import type { NodeTunnelProvisioningPhase } from './node-tunnel-provisioning';
import {
  NodeTunnelSetupRetryableError,
  recordTunnelProvisioningFailure,
} from './node-tunnel-provisioning-failure';
import { persistError } from './observability';
import type { ExactProviderCredentialBinding } from './provider-credentials';

interface NodeProvisioningFailureInput {
  env: Env;
  node: typeof schema.nodes.$inferSelect;
  options?: ProvisionNodeOptions;
  durable?: DurableNodeAllocation;
  db: ReturnType<typeof drizzle<typeof schema>>;
  tunnelJournaled: boolean;
  provisioningRuntimeIncarnationId: string | null;
  tunnelPhase: NodeTunnelProvisioningPhase | null;
  providerCreateRequested: boolean;
  providerContext?: ProviderRequestContext;
  attemptedProvider?: CredentialProvider;
  resolvedCredentialBinding?: ExactProviderCredentialBinding;
  providerCreateRejected: boolean;
  providerAllocationRejected: boolean;
  providerRejectionProofAt: string | null;
  rejectedPlacementPredicate: ReturnType<typeof and>;
}

/** Failure finalization preserves allocation and release ordering. */
export async function handleNodeProvisioningFailure(
  err: unknown,
  input: NodeProvisioningFailureInput
): Promise<void> {
  const {
    env,
    node,
    options,
    durable,
    tunnelJournaled,
    provisioningRuntimeIncarnationId,
    tunnelPhase,
    providerCreateRequested,
    providerContext,
  } = input;
  // Record the cause first, aborts included: the abort branches below rethrow before any
  // other log or row write, which left staging failures with no recorded cause.
  if (tunnelJournaled && provisioningRuntimeIncarnationId) {
    await recordTunnelProvisioningFailure(env, {
      nodeId: node.id,
      runtimeIncarnationId: provisioningRuntimeIncarnationId,
      phase: tunnelPhase ?? (providerCreateRequested ? 'provider_create' : 'before_provider'),
      durable: !!durable,
      aborted: options?.signal?.aborted === true,
      error: err,
    });
  }
  // Only a non-durable call can release before the VM: it minted this incarnation and will
  // never resume it. A durable allocation resumes the SAME incarnation on its next attempt
  // (a released row would refuse it forever), and an earlier attempt of it may already have
  // a VM holding this token. Its row is released by node teardown or the sweep once the
  // incarnation is no longer live.
  if (tunnelJournaled && !durable && !providerCreateRequested && provisioningRuntimeIncarnationId) {
    await releaseTunnelBeforeVm(env, node.id, provisioningRuntimeIncarnationId);
  }
  if (err instanceof NodeAllocationUncertainError) throw err;
  rethrowIfProviderRequestAborted(err, providerContext);
  // A NULL provider id alone is not absence proof. A fresh row starts with proof, while a
  // resumed durable intent must positively say no earlier attempt sent its provider POST.
  // Only tunnel API failures get this recovery action; provider rate limits keep failing fast.
  if (
    err instanceof CloudflareTunnelApiError &&
    err.transient &&
    !providerCreateRequested &&
    node.providerInstanceId === null &&
    (durable
      ? !durableAllocationMayHaveCreated(durable)
      : node.runtimeTerminationConfirmedAt !== null) &&
    // Only TaskRunner supplies the discard-intent callback. Deployment provisioning also
    // rethrows provider errors, but owns a different rollback and must retain that policy.
    (durable || options?.beforeRejectedNodeDelete)
  ) {
    if (durable) throw new NodeTunnelSetupRetryableError(err);
    try {
      await deleteRejectedProvisioningNode(input);
    } finally {
      if (tunnelJournaled) await settleNodeTunnelIngress(env, node.id, 'tunnel_setup_retry');
    }
    throw new NodeTunnelSetupRetryableError(err);
  }
  try {
    await finalizeNodeProvisioningFailure(err, input);
  } finally {
    // After the row writes above: a deleted row or rejection proof makes the incarnation
    // non-live, which releases its tunnel. A possibly-created VM keeps it until node
    // teardown records termination proof. Never throws; the cron sweep is the backstop.
    if (tunnelJournaled) await settleNodeTunnelIngress(env, node.id, 'provisioning_failed');
  }
}

function provisioningFailureMessage(err: unknown): string {
  if (err instanceof GcpApiError) return sanitizeGcpError(err, 'node-provisioning');
  if (
    err instanceof ProviderError &&
    err.providerName === 'hetzner' &&
    (err.statusCode === 401 || (err.statusCode === 403 && err.category === 'auth_error'))
  ) {
    return 'Hetzner rejected the cloud token or its permissions. Reconnect your Hetzner credential and try again.';
  }
  return err instanceof Error ? err.message : String(err);
}

async function recordNodeProvisioningError(
  err: unknown,
  input: NodeProvisioningFailureInput,
  errorMessage: string
): Promise<void> {
  const { env, node, attemptedProvider } = input;
  // Sanitize GCP errors to prevent leaking resource paths in client-visible errorMessage
  const providerName = attemptedProvider ?? 'unknown';
  const statusCode = err instanceof ProviderError ? err.statusCode : undefined;

  log.error('node_provisioning.failed', {
    nodeId: node.id,
    provider: providerName,
    vmSize: node.vmSize,
    vmLocation: node.vmLocation,
    statusCode,
    error: errorMessage,
  });

  // Persist detailed error to observability database
  try {
    await persistError(
      env.OBSERVABILITY_DATABASE,
      {
        source: 'api',
        level: 'error',
        message: `Node provisioning failed: ${errorMessage}`,
        context: {
          component: 'node-provisioning',
          nodeId: node.id,
          userId: node.userId,
          provider: providerName,
          vmSize: node.vmSize,
          vmLocation: node.vmLocation,
          statusCode,
        },
        nodeId: node.id,
        userId: node.userId,
      },
      env
    );
  } catch (obsErr) {
    log.error('node_provisioning.observability_persist_failed', serializeError(obsErr));
  }
}

async function finalizeNodeProvisioningFailure(
  err: unknown,
  input: NodeProvisioningFailureInput
): Promise<void> {
  // Only a terminal, fresh non-durable allocation may consume the adapter's positive
  // pre-dispatch proof. Durable attempts retry the same incarnation; marking it terminated
  // here would poison that retry. An initially unproven incarnation may have an earlier
  // dispatched create, so it also stays unresolved (never infer absence from STS text).
  if (
    !input.durable &&
    input.node.runtimeTerminationConfirmedAt !== null &&
    input.attemptedProvider &&
    isProviderCreateNotDispatched(err)
  ) {
    const proof = await recordRejectedAllocationAbsence(
      input.db,
      input.node,
      {
        providerName: input.attemptedProvider,
        // Match the binding used by the identity claim, including a fresh binding upgrade.
        // Never re-resolve a rotated credential or read current values to satisfy the CAS.
        exactCredentialBinding: input.resolvedCredentialBinding,
      },
      input.provisioningRuntimeIncarnationId
    );
    input.providerAllocationRejected = !!proof;
    input.providerRejectionProofAt = proof?.proofAt ?? null;
    input.rejectedPlacementPredicate = proof?.placementPredicate;
  }
  const { options, providerCreateRejected, providerAllocationRejected } = input;
  const errorMessage = provisioningFailureMessage(err);
  await recordNodeProvisioningError(err, input, errorMessage);
  const isCapacityFailure = err instanceof ProviderError && isTransientCapacityError(err);
  // Descent-loop mode deletes only a proven pre-identity rejection, then rethrows the
  // original error so its caller can choose another capacity offering.
  if (
    options?.rethrowProviderError &&
    ((isCapacityFailure && !providerCreateRejected) || providerAllocationRejected)
  ) {
    await deleteRejectedProvisioningNode(input);
  } else {
    await recordFailedProvisioningNode(input, errorMessage);
  }
  if (options?.rethrowProviderError) throw err;
}

async function deleteRejectedProvisioningNode(input: NodeProvisioningFailureInput): Promise<void> {
  const {
    node,
    options,
    db,
    provisioningRuntimeIncarnationId,
    providerAllocationRejected,
    providerRejectionProofAt,
    rejectedPlacementPredicate,
  } = input;
  if (providerAllocationRejected && (!providerRejectionProofAt || !rejectedPlacementPredicate)) {
    throw new Error('Rejected allocation proof identity is unavailable');
  }
  await options?.beforeRejectedNodeDelete?.();
  await db
    .delete(schema.nodes)
    .where(
      and(
        creatingProvisioningPredicate(node, provisioningRuntimeIncarnationId),
        ...(providerAllocationRejected
          ? [
              sql`${schema.nodes.runtimeTerminationConfirmedAt} IS ${providerRejectionProofAt}`,
              rejectedPlacementPredicate,
            ]
          : [])
      )
    )
    .run();
}

async function recordFailedProvisioningNode(
  input: NodeProvisioningFailureInput,
  errorMessage: string
): Promise<void> {
  const {
    node,
    db,
    provisioningRuntimeIncarnationId,
    attemptedProvider,
    providerAllocationRejected,
  } = input;
  const providerName = attemptedProvider ?? 'unknown';
  const truncatedError = truncateNodeErrorMessage(errorMessage);
  await db
    .update(schema.nodes)
    .set({
      status: 'error',
      healthStatus: 'unhealthy',
      errorMessage: `[${providerName}] ${truncatedError}`,
      ...(providerAllocationRejected
        ? { runtimeTerminationConfirmedAt: input.providerRejectionProofAt }
        : {}),
      updatedAt: new Date().toISOString(),
      cleanupBlockedSince: null,
      cleanupBlockedReason: null,
      cleanupBlockedAlertedAt: null,
    })
    .where(
      and(
        creatingProvisioningPredicate(node, provisioningRuntimeIncarnationId),
        ...(providerAllocationRejected
          ? [
              sql`${schema.nodes.runtimeTerminationConfirmedAt} IS ${input.providerRejectionProofAt}`,
              input.rejectedPlacementPredicate,
            ]
          : [])
      )
    )
    .run();
}
