import { drizzle } from 'drizzle-orm/d1';

import type { DirectProvisioningIntent } from '../durable-objects/node-lifecycle-provisioning';
import type { Env } from '../env';
import { getCredentialEncryptionKey } from '../lib/secrets';
import { getNodeAgentBackgroundRequestTimeoutMs } from './node-agent';
import { SAM_NODE_LABEL_KEY } from './node-provider-labels';
import { hasExactProviderCredentialGenerationProof } from './provider-credential-exact';
import {
  createProviderForUser,
  exactProviderCredentialBindingFromPlacementSnapshot,
} from './provider-credentials';
import type { WorkspaceDeletionIdentity } from './workspace-deletion';

/** Safe persisted-owner evidence; excludes placement credentials and user input. */
export function unassignedDeletionDiagnostic(
  intent: DirectProvisioningIntent | undefined,
  inFlight: boolean
): string {
  return intent
    ? `provisioning_status=${intent.status}; allocation_complete=${intent.allocationComplete === true}; in_flight=${inFlight}; next_attempt=${intent.nextAttemptAt ?? 'none'}; provisioning_node=${intent.input.nodeId}; placement_created_at=${intent.input.workspace?.placement.createdAt ?? 'missing'}`
    : 'provisioning_intent_missing';
}

function provisioningIdentityRefusal(
  expected: WorkspaceDeletionIdentity,
  intent: DirectProvisioningIntent
): string | null {
  const input = intent.input;
  const workspace = input.workspace;
  if (!workspace?.mustProvisionNode) return 'provisioning_identity_mismatch:workspace_mode';
  const identityChecks: [boolean, string][] = [
    [!Number.isFinite(intent.createdAt) || intent.createdAt > Date.now(), 'intent_time'],
    [expected.workspaceGeneration != null, 'workspace_generation'],
    [
      expected.nodeId !== null ||
        expected.nodeUserId !== null ||
        expected.nodeRuntime !== null ||
        expected.nodeProviderInstanceId !== null ||
        expected.nodeRuntimeIncarnationId !== null,
      'assigned_node',
    ],
    [workspace.placement.id !== expected.workspaceId, 'workspace_id'],
    [input.userId !== expected.userId || workspace.placement.userId !== expected.userId, 'owner'],
    [workspace.placement.nodeId !== input.nodeId, 'provisioning_node'],
    [workspace.placement.projectId !== expected.projectId, 'project_id'],
    [workspace.chatSessionId !== expected.chatSessionId, 'chat_session_id'],
  ];
  const mismatch = identityChecks.find(([mismatched]) => mismatched);
  return mismatch ? `provisioning_identity_mismatch:${mismatch[1]}` : null;
}

async function unassignedOwnershipRefusal(
  env: Env,
  nodeId: string,
  createdAt: number
): Promise<string> {
  const node = await env.DATABASE.prepare('SELECT id FROM nodes WHERE id=?')
    .bind(nodeId)
    .first();
  if (node) return 'provisioning_node_present';
  const audit = await env.DATABASE.prepare(
    "SELECT id FROM node_health_events WHERE node_id=? AND event='deleted_by_owner' AND reason='owner_requested_node_deletion' AND created_at>? LIMIT 1"
  )
    .bind(nodeId, new Date(createdAt).toISOString())
    .first();
  return audit ? 'workspace_authority_changed' : 'strict_owner_deletion_audit_missing';
}

/** Reconcile explicit deletion using the original provisioning owner's strict host proof.
 * Retained nodes require the exact allocated incarnation's canonical strict termination marker.
 * Removed nodes require a strict owner-deletion audit and fresh inventory of the saved account.
 * The controller seals pending work only after proof; terminal intents cannot replay.
 * Empty inventory alone, age, or missing D1 rows are never sufficient proof.
 * The caller holds the provisioning controller lock, excluding alarm/start/replay.
 */
export async function unassignedWorkspaceAbsenceRefusal(
  env: Env,
  expected: WorkspaceDeletionIdentity,
  intent: DirectProvisioningIntent
): Promise<string | null> {
  const refusal = provisioningIdentityRefusal(expected, intent);
  if (refusal) return refusal;
  const input = intent.input;
  // The identity check above established this workspace exists and requires a node.
  const workspace = input.workspace;
  if (!workspace) return 'provisioning_identity_mismatch:workspace_mode';
  // Allocation completion records the provider VM, not workspace attachment.
  // Pending/reporting may be sealed by the mutex owner only AFTER this independent proof.
  if (!['pending', 'reporting', 'failed', 'unresolved', 'complete'].includes(intent.status))
    return 'provisioning_status_unknown';
  if (['complete', 'failed', 'unresolved'].includes(intent.status) && intent.nextAttemptAt !== null)
    return 'terminal_provisioning_still_scheduled';

  // Fresh cancellation cleanup retains the node tombstone. Consume only the exact allocated
  // incarnation's canonical STRICT proof; status alone and manual attestation never suffice.
  const retainedProof = await env.DATABASE.prepare(
    `SELECT 1 AS ok FROM workspaces w JOIN nodes n ON n.id=?
      WHERE w.id=? AND w.user_id=? AND w.project_id IS ? AND w.chat_session_id IS ?
        AND w.node_id IS NULL AND w.eviction_generation IS NULL AND w.status='stopping'
        AND w.runtime_deletion_confirmed_at IS NULL
        AND n.user_id=? AND n.runtime='vm' AND n.node_class='managed' AND n.node_role='workspace'
        AND n.runtime_incarnation_id=? AND n.status='deleted'
        AND n.runtime_termination_confirmed_at IS NOT NULL
        AND n.runtime_termination_attested_at IS NULL`
  )
    .bind(
      input.nodeId,
      expected.workspaceId,
      expected.userId,
      expected.projectId,
      expected.chatSessionId,
      input.userId,
      intent.incarnationId
    )
    .first();
  if (retainedProof) return null;

  const snapshot = workspace.placement.capacityPlacementSnapshot;
  const binding = snapshot && exactProviderCredentialBindingFromPlacementSnapshot(snapshot);
  if (!binding || !hasExactProviderCredentialGenerationProof(binding))
    return 'exact_credential_binding_missing';

  const stillOwned = async () =>
    Boolean(
      await env.DATABASE.prepare(
        `SELECT 1 AS ok FROM workspaces w
      WHERE w.id=? AND w.user_id=? AND w.project_id IS ? AND w.chat_session_id IS ?
        AND w.node_id IS NULL AND w.eviction_generation IS NULL AND w.status='stopping'
        AND w.runtime_deletion_confirmed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id=?)
        AND EXISTS (SELECT 1 FROM node_health_events e WHERE e.node_id=?
          AND e.event='deleted_by_owner' AND e.reason='owner_requested_node_deletion'
          AND e.created_at > ?)`
      )
        .bind(
          expected.workspaceId,
          expected.userId,
          expected.projectId,
          expected.chatSessionId,
          input.nodeId,
          input.nodeId,
          new Date(intent.createdAt).toISOString()
        )
        .first()
    );
  if (!(await stillOwned()))
    return unassignedOwnershipRefusal(env, input.nodeId, intent.createdAt);

  // Resolve ONLY the saved credential generation. No project/user/platform fallback.
  const resolve = () =>
    createProviderForUser(
      drizzle(env.DATABASE),
      expected.userId,
      getCredentialEncryptionKey(env),
      env,
      'hetzner',
      expected.projectId,
      binding
    );
  const provider = await resolve();
  if (provider?.providerName !== 'hetzner') return 'exact_provider_credential_unavailable';
  // Node IDs survive configuration changes. Broaden this read within the exact
  // saved account: mutable installation/environment/role labels must never hide
  // an original allocation, and any incarnation or ambiguous result blocks.
  const labels = { [SAM_NODE_LABEL_KEY]: input.nodeId.toLowerCase() };
  const servers = await provider.provider.listVMs(labels, {
    signal: AbortSignal.timeout(getNodeAgentBackgroundRequestTimeoutMs(env)),
  });
  // Hetzner's adapter validates pagination and response shapes. Do not filter foreign
  // or ambiguous responses into an apparent zero; any result fails closed.
  if (servers.length !== 0) return 'provider_inventory_nonempty';
  const currentProvider = await resolve();
  if (currentProvider?.providerName !== 'hetzner') return 'credential_generation_changed';
  return (await stillOwned()) ? null : 'workspace_authority_changed_during_inventory';
}
