/**
 * Providerless strict teardown: a `destroying` VM row whose provider create response was lost.
 * Split out of `strict-node-deletion.ts` (rule 18); behavior unchanged.
 */
import {
  type Provider,
  type ProviderRequestContext,
  type VMInstance,
} from '@simple-agent-manager/providers';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { getCredentialEncryptionKey } from '../lib/secrets';
import { recordNodeLifecycleDecision } from './node-lifecycle-decisions';
import {
  buildNodeProviderLabels,
  nodeProviderLabelsMatch,
  resolveEnvironmentLabel,
  resolveInstallationId,
} from './node-provider-labels';
import { NodeTeardownBlockedError } from './node-teardown-authority';
import { hasExactProviderCredentialGenerationProof } from './provider-credential-exact';
import { diagnoseExactCredentialUnresolved } from './provider-credential-exact-diagnosis';
import { createProviderForUser } from './provider-credentials';
import {
  describeMissingExactBinding,
  exactNodeIncarnationPredicate,
  getStrictNodeCredentialContext,
  hasManagedVmPlacementProof,
  type NodeDb,
  type NodeRow,
  type ProviderForUserResult,
  requireSameNodeIncarnation,
} from './strict-node-deletion-shared';
import { getProvisioningTimeoutMs } from './timeout';

function sameProviderInventoryIdentity(current: VMInstance, discovered: VMInstance): boolean {
  return (
    current.id === discovered.id &&
    current.createdAt === discovered.createdAt &&
    current.location === discovered.location &&
    current.serverType === discovered.serverType
  );
}

/**
 * Resolve ONLY the exact credential generation this node was placed with. A providerless node has
 * no instance ID, so the only evidence about it is a complete inventory under that same account;
 * the current-credential fallback strict teardown uses for nodes WITH an instance ID cannot help
 * (an empty list under another credential proves nothing). When the pinned generation does not
 * resolve, name why (rule 72): a re-saved or rotated credential can never resolve again, which is
 * a different recovery action from a removed one.
 */
async function requirePinnedProviderlessCredential(
  db: NodeDb,
  node: NodeRow,
  userId: string,
  env: Env
): Promise<ProviderForUserResult> {
  const { targetProvider, attributionUserId, attributionProjectId, exactCredential } =
    getStrictNodeCredentialContext(node, userId);
  if (
    !targetProvider ||
    !exactCredential ||
    !hasExactProviderCredentialGenerationProof(exactCredential)
  ) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: exact provider credential binding is missing ` +
        `(${describeMissingExactBinding(node, targetProvider, exactCredential)})`
    );
  }
  const providerResult = await createProviderForUser(
    db,
    attributionUserId,
    getCredentialEncryptionKey(env),
    env,
    targetProvider,
    attributionProjectId,
    exactCredential
  );
  if (providerResult) return providerResult;
  const cause = await diagnoseExactCredentialUnresolved(
    db,
    attributionUserId,
    targetProvider,
    attributionProjectId,
    exactCredential
  );
  if (cause === 'generation_changed') {
    throw new NodeTeardownBlockedError(
      'teardown_credential_generation_changed',
      `node=${node.id} provider=${targetProvider}: the ${exactCredential.credentialSource} ` +
        'credential this node was placed with was re-saved or rotated, so its inventory can no ' +
        'longer prove the node has no server'
    );
  }
  throw new NodeTeardownBlockedError(
    'teardown_credential_unavailable',
    `node=${node.id} provider=${targetProvider}: the ${exactCredential.credentialSource} ` +
      'credential this node was placed with was removed or disabled'
  );
}

async function discoverProviderlessVm(
  provider: Provider,
  node: NodeRow,
  labels: Record<string, string>,
  requestContext?: ProviderRequestContext
): Promise<VMInstance | undefined> {
  const exactName = `node-${node.id.toLowerCase()}`;
  if (node.cloudProvider === 'gcp' && !provider.getVMByNameInLocation) {
    throw new NodeTeardownBlockedError(
      'teardown_allocation_unresolved',
      `node=${node.id}: provider cannot prove exact name absence`
    );
  }
  const lookupByName = provider.getVMByNameInLocation?.bind(provider);
  const named =
    node.cloudProvider === 'gcp' && lookupByName
      ? await lookupByName(exactName, node.vmLocation, requestContext)
      : undefined;
  const servers =
    named === undefined
      ? await provider.listVMs(labels, requestContext)
      : [named].filter((vm): vm is VMInstance => vm !== null);

  if (servers.some((server) => !nodeProviderLabelsMatch(server.labels, labels))) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: provider inventory returned foreign or ambiguous ownership`
    );
  }
  if (servers.length > 1) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: provider inventory returned duplicate exact ownership`
    );
  }

  return servers[0];
}

function assertCreateSettledBeforeAbsence(node: NodeRow, env: Env): void {
  const started = node.providerCreateStartedAt ?? null;
  const settled = node.providerCreateSettledAt ?? null;
  if (
    (started !== null || settled !== null) &&
    (!settled ||
      !Number.isFinite(Date.parse(started ?? '')) ||
      !Number.isFinite(Date.parse(settled)) ||
      Date.parse(settled) < Date.parse(started ?? '') ||
      Date.now() - Math.max(Date.parse(started ?? ''), Date.parse(settled)) <
        getProvisioningTimeoutMs(env))
  ) {
    throw new NodeTeardownBlockedError(
      'teardown_allocation_unresolved',
      `node=${node.id}: provider create is unsettled or still within its recovery window`
    );
  }
}

function assertProviderlessInventoryIdentity(
  discovered: VMInstance,
  node: NodeRow,
  exactName: string
): void {
  const createdAt = Date.parse(discovered.createdAt);
  const nodeCreatedAt = Date.parse(node.createdAt);
  if (
    !Number.isFinite(createdAt) ||
    !Number.isFinite(nodeCreatedAt) ||
    createdAt < Math.floor(nodeCreatedAt / 1000) * 1000 ||
    createdAt > Date.now() ||
    !discovered.id ||
    (node.cloudProvider === 'gcp' && discovered.name !== exactName) ||
    discovered.location !== node.vmLocation ||
    discovered.serverType !== node.providerInstanceType
  ) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: provider inventory identity is inconsistent`
    );
  }
}

/**
 * Resolve a stale providerless destroy claim against the exact provider identity.
 *
 * This path is deliberately narrower than ordinary strict deletion: the row must
 * already be destroying, carry a complete server-authored placement snapshot, and
 * resolve the exact credential generation used for allocation. Provider filtering is
 * never trusted by itself; every returned server must repeat the node, incarnation,
 * environment, installation, role, and managed labels locally. A discovered server is
 * re-read before adoption, then persisted for normal guarded teardown (including deletion
 * receipts). GCP's unique name in the recorded zone proves absence after the provisioning
 * window; an empty Hetzner label inventory still cannot establish allocation finality.
 */
export async function reconcileStrictProviderlessVm(
  db: NodeDb,
  node: NodeRow,
  userId: string,
  env: Env,
  requestContext?: ProviderRequestContext
): Promise<NodeRow | null> {
  // A node whose capacity source was released is not admitted here: the release means its
  // pinned credential was deleted, and this path resolves only that exact credential
  // (`requirePinnedProviderlessCredential`). Such a node stays `destroying` and surfaces through
  // `node_destroying_too_long`.
  if (node.status !== 'destroying' || !hasManagedVmPlacementProof(node)) {
    throw new Error(
      `Cannot confirm managed VM termination for node ${node.id}: instance identity is missing`
    );
  }
  // A fresh createVM may still be in flight. Keep every deployment entry
  // point (including direct node Stop) quarantined until the existing recovery
  // window passes for workspace nodes too; an empty inventory can be transient.
  if (
    !Number.isFinite(Date.parse(node.createdAt)) ||
    Date.now() - Date.parse(node.createdAt) < getProvisioningTimeoutMs(env)
  ) {
    throw new Error('Node allocation is still within its provisioning recovery window');
  }
  // Only Hetzner currently guarantees that a successful filtered inventory read is
  // complete. Other adapters may deliberately return partial multi-region inventory,
  // so an empty generic list cannot prove provider-side absence.
  // No later attempt can change that, so this is a named refusal for an operator to resolve
  // (attest, or remove the VM by hand), recorded once and retried on the full failure backoff,
  // not a transient error retried within minutes (idea 01M7GVRC956Q8JMGCRP1PQ4R5B).
  if (node.cloudProvider !== 'hetzner' && node.cloudProvider !== 'gcp') {
    throw new NodeTeardownBlockedError(
      'teardown_allocation_unresolved',
      `node=${node.id} provider=${node.cloudProvider ?? 'unknown'}: provider inventory ` +
        'completeness is not guaranteed, so an empty list cannot prove the create never produced a server'
    );
  }
  const installationId = resolveInstallationId(env);
  const environmentLabel = resolveEnvironmentLabel(env);
  if (!installationId || !environmentLabel || !node.runtimeIncarnationId) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: exact ownership scope is unavailable`
    );
  }

  const labels = buildNodeProviderLabels({
    nodeId: node.id,
    isDeploymentNode: node.nodeRole === 'deployment',
    environmentLabel,
    installationId,
    runtimeIncarnationId: node.runtimeIncarnationId,
  });
  const providerResult = await requirePinnedProviderlessCredential(db, node, userId, env);
  if (providerResult.providerName !== node.cloudProvider) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: persisted provider binding did not resolve exactly`
    );
  }
  const provider = providerResult.provider;
  const exactName = `node-${node.id.toLowerCase()}`;
  const discovered = await discoverProviderlessVm(provider, node, labels, requestContext);
  if (!discovered) {
    if (node.cloudProvider === 'gcp') {
      assertCreateSettledBeforeAbsence(node, env);
      await requireSameNodeIncarnation(db, node, 'exact name absence');
      await recordNodeLifecycleDecision(env.DATABASE, {
        nodeId: node.id,
        source: 'cleanup_sweep',
        decision: 'provider_instance_absent_observed',
        reason: 'exact_name_not_found',
        detail: { provider: node.cloudProvider, location: node.vmLocation, name: exactName },
      });
      return null;
    }
    throw new NodeTeardownBlockedError(
      'teardown_allocation_unresolved',
      `node=${node.id}: allocation remains unresolved despite empty inventory`
    );
  }
  assertProviderlessInventoryIdentity(discovered, node, exactName);

  const lookupByName = provider.getVMByNameInLocation?.bind(provider);
  const current =
    node.cloudProvider === 'gcp' && lookupByName
      ? await lookupByName(exactName, node.vmLocation, requestContext)
      : await provider.getVM(discovered.id, requestContext);
  if (
    !current ||
    !sameProviderInventoryIdentity(current, discovered) ||
    !nodeProviderLabelsMatch(current.labels, labels)
  ) {
    throw new Error(
      `Cannot reconcile providerless VM ${node.id}: exact ownership changed before deletion`
    );
  }
  const recorded = await db
    .update(schema.nodes)
    .set({ providerInstanceId: current.id })
    .where(exactNodeIncarnationPredicate(node))
    .run();
  if (recorded.meta.changes !== 1) {
    throw new Error(`Providerless identity recovery lost its incarnation fence: node=${node.id}`);
  }
  const recovered = await requireSameNodeIncarnation(
    db,
    { ...node, providerInstanceId: current.id },
    'providerless identity recovery'
  );
  await recordNodeLifecycleDecision(env.DATABASE, {
    nodeId: node.id,
    source: 'cleanup_sweep',
    decision: 'provider_instance_present',
    reason:
      current.status === 'running'
        ? 'destroying_vm_found_running'
        : 'providerless_identity_recovered',
    detail: {
      provider: node.cloudProvider,
      providerInstanceId: current.id,
      location: current.location,
      providerStatus: current.status,
    },
  });
  return recovered;
}
