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
  // Delete only this intent's unallocated placeholder in ONE atomic write. A prior
  // incarnation check followed by generic cleanup could delete a replacement paid VM.
  await env.DATABASE.prepare(
    `DELETE FROM nodes
      WHERE id=? AND user_id=? AND runtime_incarnation_id IN (?,?)
        AND provider_instance_id IS NULL AND runtime='vm' AND node_class='managed'
        AND node_role='workspace' AND status IN ('creating','error')
        AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.node_id=nodes.id
          AND w.status IN (${ACTIVE_WORKSPACE_RESERVATION_STATUS_SQL},'stopping'))
        AND NOT EXISTS (SELECT 1 FROM deployment_environments de WHERE de.node_id=nodes.id)
        ${boundedWarmPlacementClaimGuardSql('nodes.id')}`
  )
    .bind(
      intent.input.nodeId,
      intent.input.userId,
      intent.initialIncarnationId,
      intent.incarnationId,
      new Date(Date.now() - claimWindowMs).toISOString()
    )
    .run();
}
