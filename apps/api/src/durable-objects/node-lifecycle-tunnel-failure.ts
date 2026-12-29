/** Terminal compensation for a durable tunnel retry episode that never requested a VM. */
import { DEFAULT_NODE_WORKSPACE_IDLE_TIMEOUT_MS } from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { parsePositiveInt } from '../lib/route-helpers';
import { boundedWarmPlacementClaimGuardSql } from '../services/warm-placement-claims';
import { ACTIVE_WORKSPACE_RESERVATION_STATUS_SQL } from '../services/workspace-reservation-usage';
import type { DirectProvisioningIntent } from './node-lifecycle-provisioning-types';

export async function cleanupExhaustedTunnelSetup(
  env: Env,
  intent: DirectProvisioningIntent
): Promise<void> {
  if (intent.tunnelFailureBeforeVm !== true || intent.providerCreateRequested !== false) return;
  // The intent owns both incarnations: the permission probe can fail before the first claim.
  // No timeout/NULL identity inference: the persisted create mark never became true.
  const claimWindowMs = parsePositiveInt(
    env.NODE_WORKSPACE_IDLE_TIMEOUT_MS ?? env.NODE_ORPHAN_IDLE_TIMEOUT_MS,
    DEFAULT_NODE_WORKSPACE_IDLE_TIMEOUT_MS
  );
  const nodePredicate = `id=? AND user_id=? AND runtime_incarnation_id IN (?,?)
        AND provider_instance_id IS NULL AND runtime='vm' AND node_class='managed'
        AND node_role='workspace' AND status IN ('creating','error')
        AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.node_id=nodes.id
          AND w.status IN (${ACTIVE_WORKSPACE_RESERVATION_STATUS_SQL},'stopping'))
        AND NOT EXISTS (SELECT 1 FROM deployment_environments de WHERE de.node_id=nodes.id)
        ${boundedWarmPlacementClaimGuardSql('nodes.id')}`;
  const nodeBindings = [
    intent.input.nodeId,
    intent.input.userId,
    intent.initialIncarnationId,
    intent.incarnationId,
    new Date(Date.now() - claimWindowMs).toISOString(),
  ];
  const deleteNode = env.DATABASE.prepare(`DELETE FROM nodes WHERE ${nodePredicate}`).bind(
    ...nodeBindings
  );
  const workspace = intent.input.workspace;
  if (!workspace?.mustProvisionNode) {
    await deleteNode.run();
    return;
  }
  const confirmedAt = new Date().toISOString();
  // Preserve the canonical receipt before losing the node identity. D1 batch is atomic:
  // a replacement fences BOTH writes, and a failed DELETE rolls the receipt back.
  // Explicit deletion may already have changed the untouched workspace to stopping.
  await env.DATABASE.batch([
    env.DATABASE.prepare(
      `UPDATE workspaces SET runtime_deletion_confirmed_at=?,
          runtime_deletion_proof='workspace_never_started',updated_at=?
        WHERE id=? AND user_id=? AND project_id=? AND chat_session_id IS ?
          AND created_at=? AND node_id IS NULL AND eviction_generation IS NULL
          AND dispatched_at IS NULL AND runtime_deletion_confirmed_at IS NULL
          AND (status='stopping' OR (status='error' AND error_message=?))
          AND EXISTS (SELECT 1 FROM nodes WHERE ${nodePredicate})`
    ).bind(
      confirmedAt,
      confirmedAt,
      workspace.placement.id,
      intent.input.userId,
      workspace.placement.projectId,
      workspace.chatSessionId,
      workspace.placement.createdAt,
      `Durable provisioning exhausted (${intent.incarnationId}): ${intent.lastError}`,
      ...nodeBindings
    ),
    deleteNode,
  ]);
}
