/**
 * The steps `provisionNode` runs once a provider VM exists: the authority re-check that strictly
 * destroys a VM whose allocation was revoked during the create, and the two compare-and-set writes
 * that publish it (awaiting its IP, or running). Split out of `node-provisioning.ts` (rule 18).
 */
import {
  type Provider,
  type ProviderRequestContext,
  throwIfProviderRequestAborted,
  type VMInstance,
} from '@simple-agent-manager/providers';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log, serializeError } from '../lib/logger';
import { createNodeBackendDNSRecord } from './dns';
import {
  assertNodeAllocationPlanCurrent,
  type NodeAllocationPlanRole,
} from './node-allocation-validation';
import {
  creatingProvisioningPredicate,
  d1WriteChanged,
  type ProvisionNodeRow,
  truncateNodeErrorMessage,
} from './node-provisioning-predicates';
import {
  cleanupCreatedVmAfterProvisioningRace,
  deleteCreatedProviderVmDirectly,
} from './node-provisioning-race-cleanup';
import type { createProviderForUser } from './provider-credentials';
import { observedHardwareDbValues } from './runtime-allocation';
import { deleteNodeResourcesStrict } from './strict-node-deletion';

/** A provider VM `provisionNode` created (or adopted) and has recorded the identity of. */
export interface CreatedNodeVm {
  db: ReturnType<typeof drizzle<typeof schema>>;
  env: Env;
  node: ProvisionNodeRow;
  vm: VMInstance;
  provider: Provider;
  providerResult: Pick<
    NonNullable<Awaited<ReturnType<typeof createProviderForUser>>>,
    'providerName' | 'credentialSource'
  >;
  attributionUserId: string;
  attributionProjectId: string | null;
  runtimeIncarnationId: string | null;
  publishContext: ProviderRequestContext | undefined;
}

/** Strictly destroys the VM, and rethrows, when its allocation lost authority during the create. */
export async function revokeCreatedVmIfAuthorityChanged(
  created: CreatedNodeVm,
  authority: {
    projectId: string | null;
    role: NodeAllocationPlanRole;
    assertExternalMutationAuthority?: () => Promise<void>;
  }
): Promise<void> {
  const { env, node, vm, provider, publishContext } = created;
  const provisioningRuntimeIncarnationId = created.runtimeIncarnationId;
  try {
    if (['destroying', 'deleted', 'stopped'].includes(node.status))
      throw new Error('Node allocation was cancelled');
    await assertNodeAllocationPlanCurrent(
      env,
      node.id,
      node.userId,
      authority.projectId,
      authority.role
    );
    await authority.assertExternalMutationAuthority?.();
  } catch (authorityErr) {
    log.error('node_provisioning.authority_revoked_after_create', {
      nodeId: node.id,
      providerInstanceId: vm.id,
      ...serializeError(authorityErr),
    });
    try {
      await deleteNodeResourcesStrict(node.id, node.userId, env, {
        cleanupDns: false,
        providerRequestContext: publishContext,
        expectedRuntime: {
          userId: node.userId,
          runtime: node.runtime,
          providerInstanceId: vm.id,
          runtimeIncarnationId: provisioningRuntimeIncarnationId,
        },
      });
    } catch (cleanupErr) {
      log.error('node_provisioning.authority_revoked_cleanup_failed', {
        nodeId: node.id,
        providerInstanceId: vm.id,
        ...serializeError(cleanupErr),
      });
      await deleteCreatedProviderVmDirectly({
        env,
        runtimeIncarnationId: provisioningRuntimeIncarnationId,
        provider,
        providerInstanceId: vm.id,
        nodeId: node.id,
        providerContext: publishContext,
      });
    }
    throw authorityErr;
  }
}

/** Publishes a VM whose provider has not allocated its public IP yet (the heartbeat fills it). */
export async function publishAwaitingIp(created: CreatedNodeVm): Promise<void> {
  const { db, env, node, vm, provider, providerResult, publishContext } = created;
  const { attributionUserId, attributionProjectId } = created;
  const provisioningRuntimeIncarnationId = created.runtimeIncarnationId;
  const awaitingIpUpdate = await db
    .update(schema.nodes)
    .set({
      cloudProvider: providerResult.providerName,
      credentialSource: providerResult.credentialSource,
      credentialAttributionUserId: attributionUserId,
      credentialAttributionProjectId:
        providerResult.credentialSource === 'project' ? attributionProjectId : null,
      credentialAttributionSource: providerResult.credentialSource,
      providerInstanceId: vm.id,
      ...observedHardwareDbValues(vm),
      runtimeTerminationConfirmedAt: null,
      status: 'creating',
      errorMessage: 'Awaiting IP allocation — will be set on first heartbeat',
      updatedAt: new Date().toISOString(),
      cleanupBlockedSince: null,
      cleanupBlockedReason: null,
      cleanupBlockedAlertedAt: null,
    })
    .where(creatingProvisioningPredicate(node, provisioningRuntimeIncarnationId, vm.id))
    .run();
  if (!d1WriteChanged(awaitingIpUpdate)) {
    await cleanupCreatedVmAfterProvisioningRace({
      node,
      env,
      provider,
      providerInstanceId: vm.id,
      runtimeIncarnationId: provisioningRuntimeIncarnationId,
      providerContext: publishContext,
    });
    throw new Error('Node lifecycle changed before pending-IP state could be published');
  }
}

/** Publishes the VM as running, or as errored when its backend DNS record could not be created. */
export async function publishRunning(
  created: CreatedNodeVm,
  dns: { backendDnsRecordId: string | null; dnsErrorMessage: string | null }
): Promise<void> {
  const { db, env, node, vm, provider, providerResult, publishContext } = created;
  const { attributionUserId, attributionProjectId } = created;
  const { backendDnsRecordId, dnsErrorMessage } = dns;
  const provisioningRuntimeIncarnationId = created.runtimeIncarnationId;
  const finalUpdate = await db
    .update(schema.nodes)
    .set({
      cloudProvider: providerResult.providerName,
      credentialSource: providerResult.credentialSource,
      credentialAttributionUserId: attributionUserId,
      credentialAttributionProjectId:
        providerResult.credentialSource === 'project' ? attributionProjectId : null,
      credentialAttributionSource: providerResult.credentialSource,
      providerInstanceId: vm.id,
      ...observedHardwareDbValues(vm),
      runtimeTerminationConfirmedAt: null,
      ipAddress: vm.ip || null,
      backendDnsRecordId,
      status: dnsErrorMessage ? 'error' : 'running',
      healthStatus: dnsErrorMessage ? 'unhealthy' : 'stale',
      errorMessage: dnsErrorMessage
        ? truncateNodeErrorMessage(`Backend DNS record creation failed: ${dnsErrorMessage}`)
        : null,
      updatedAt: new Date().toISOString(),
      cleanupBlockedSince: null,
      cleanupBlockedReason: null,
      cleanupBlockedAlertedAt: null,
    })
    .where(creatingProvisioningPredicate(node, provisioningRuntimeIncarnationId, vm.id))
    .run();
  if (!d1WriteChanged(finalUpdate)) {
    await cleanupCreatedVmAfterProvisioningRace({
      node,
      env,
      provider,
      providerInstanceId: vm.id,
      runtimeIncarnationId: provisioningRuntimeIncarnationId,
      backendDnsRecordId,
      providerContext: publishContext,
    });
    throw new Error('Node lifecycle changed before running state could be published');
  }
}

/**
 * Creates the public-IP node's backend DNS record. A failure is published as the node's error
 * rather than thrown, except a cancellation: the DNS create stays on the attempt's deadline, and
 * a lost response is cut and adopted exactly on replay (createNodeBackendDNSRecord recoverExisting).
 */
export async function createBackendDns(
  created: CreatedNodeVm,
  durable: boolean,
  providerContext: ProviderRequestContext | undefined
): Promise<{ backendDnsRecordId: string | null; dnsErrorMessage: string | null }> {
  const { env, node, vm } = created;
  try {
    const backendDnsRecordId = durable
      ? await createNodeBackendDNSRecord(node.id, vm.ip, env, providerContext?.signal, true)
      : await createNodeBackendDNSRecord(node.id, vm.ip, env);
    return { backendDnsRecordId, dnsErrorMessage: null };
  } catch (dnsErr) {
    throwIfProviderRequestAborted(providerContext);
    log.error('node_provisioning.dns_record_failed', {
      nodeId: node.id,
      ...serializeError(dnsErr),
    });
    return {
      backendDnsRecordId: null,
      dnsErrorMessage: dnsErr instanceof Error ? dnsErr.message : String(dnsErr),
    };
  }
}
