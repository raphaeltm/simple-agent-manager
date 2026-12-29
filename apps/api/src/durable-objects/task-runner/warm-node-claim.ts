/**
 * The warm-pool claim: reuse an idle warm node for a task. Split out of
 * `node-selection.ts` (rule 18), which re-exports it.
 */

import { normalizePlacementHostSignals } from '@simple-agent-manager/scheduler-core';

import { log } from '../../lib/logger';
import { isNodeAgentVersionCompatible } from '../../services/node-agent-compatibility';
import {
  NODE_DOCKER_MODE_COLUMNS_SQL,
  nodeDockerModeRefusal,
  type NodeDockerModeState,
} from '../../services/node-docker-mode';
import {
  pastLifetimeAdmissionCutoffColumnSql,
  resolvePlacementAdmissionPolicy,
} from '../../services/node-lifetime-admission';
import { requiredOsConditionSql } from '../../services/required-os';
import { filterReusableNodesByCurrentAuthority } from '../../services/reusable-node-authority';
import {
  SessionRecoveryAuthorityRevokedError,
  type SessionRecoverySourceTaskGuard,
} from '../../services/session-recovery-authority';
import { trustedWorkspaceNodeCapacityColumnsSql } from '../../services/workspace-admission-sql';
import { loadActiveWorkspaceReservationUsage } from '../../services/workspace-reservation-usage';
import type { NodeLifecycle } from '../node-lifecycle';
import type { TaskRunnerWarmRefusalReason } from '../node-lifecycle-types';
import {
  currentReusableNodeIds,
  getTaskReservation,
  hasReusableNodeReservationCapacity,
  type NodePlacementFields,
  nodeSatisfiesTaskResources,
  resolveReusableNodeSelection,
  type ReusableNodeSelection,
} from './node-selection-shared';
import { updatePlacementDiagnostics } from './placement-diagnostics';
import { revokeRecoveryAuthority } from './recovery-revocation';
import { compareReusableHosts } from './task-placement-strategy';
import type { TaskRunnerContext, TaskRunnerState } from './types';
import { noteWarmClaimRefused, type WarmClaimOutcome } from './warm-claim-refusals';

function recoverySourceTaskGuard(
  state: TaskRunnerState
): SessionRecoverySourceTaskGuard | undefined {
  const taskId = state.config.recoverySourceTaskId ?? null;
  const chatSessionId = state.config.resumeSnapshotChatSessionId ?? null;
  return taskId && chatSessionId
    ? {
        taskId,
        projectId: state.projectId,
        chatSessionId,
        ...(state.config.projectEventWakeGuard
          ? { projectEventWake: state.config.projectEventWakeGuard }
          : {}),
      }
    : undefined;
}

export async function releaseClaimedWarmNode(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  nodeId: string | null = state.stepResults.claimedWarmNodeId ?? null
): Promise<boolean> {
  if (!nodeId || !rc.env.NODE_LIFECYCLE) return false;
  const doId = rc.env.NODE_LIFECYCLE.idFromName(nodeId);
  const stub = rc.env.NODE_LIFECYCLE.get(doId) as DurableObjectStub<NodeLifecycle>;
  const result = await stub.releaseClaim(state.taskId);
  if (result.released || result.state.claimedByTask !== state.taskId) {
    if (state.stepResults.nodeId === nodeId && !state.stepResults.workspaceId) {
      state.stepResults.nodeId = null;
      state.stepResults.capacityPlacementSnapshot = null;
    }
    if (state.stepResults.claimedWarmNodeId === nodeId) {
      state.stepResults.claimedWarmNodeId = null;
    }
    await rc.ctx.storage.put('state', state);
  }
  return result.released;
}

/**
 * Give a warm claim back for good: release the NodeLifecycle claim first (NodeLifecycle.alarm()
 * does not expire active claims), then clear the task's D1 pointer, so the next selection does
 * not re-adopt the node through the persisted-claim path.
 */
export async function relinquishWarmClaim(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  nodeId: string
): Promise<void> {
  await releaseClaimedWarmNode(state, rc, nodeId).catch(() => undefined);
  await rc.env.DATABASE.prepare(
    `UPDATE tasks SET claimed_warm_node_id = NULL, claimed_warm_node_at = NULL, updated_at = ?
      WHERE id = ? AND claimed_warm_node_id = ?`
  )
    .bind(new Date().toISOString(), state.taskId, nodeId)
    .run();
}

async function claimWarmNodeCandidate(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  selection: ReusableNodeSelection
): Promise<WarmClaimOutcome> {
  const nodeId = selection.nodeId;
  const eligible = await filterReusableNodesByCurrentAuthority(rc.env.DATABASE, {
    requestingTaskId: state.taskId,
    userId: state.userId,
    projectId: state.projectId,
    selections: [selection],
  });
  if (!eligible.has(nodeId))
    return { claimed: false, reason: 'not_authoritative', recorded: false };
  const doId = rc.env.NODE_LIFECYCLE.idFromName(nodeId);
  const stub = rc.env.NODE_LIFECYCLE.get(doId) as DurableObjectStub<NodeLifecycle>;
  await rc.assertRecoveryAuthority(state);
  const result = await stub.tryClaim(state.taskId, recoverySourceTaskGuard(state));
  if (result.reason === 'source_task_revoked') {
    await stub.releaseClaim(state.taskId).catch(() => undefined);
    // NodeLifecycle refused through `isSessionRecoveryTaskAuthorized`.
    throw await revokeRecoveryAuthority(
      rc.env.DATABASE,
      state,
      'recovery_task_authority',
      'task_runner.warm_node_claim'
    );
  }
  if (!result.claimed) {
    const reason = result.reason ?? 'claim_refused_unnamed';
    return { claimed: false, reason, recorded: reason !== 'no_lifecycle_state' && !!result.reason };
  }

  // The DO persisted tasks.claimed_warm_node_id before cancelling its alarm.
  // Mirror the claim into TaskRunner storage immediately for ordinary cleanup.
  state.stepResults.nodeId = nodeId;
  state.stepResults.claimedWarmNodeId = nodeId;
  state.stepResults.autoProvisioned = false;
  state.stepResults.capacityPlacementSnapshot = selection.capacityPlacementSnapshot;
  await rc.ctx.storage.put('state', state);
  try {
    await rc.assertRecoveryAuthority(state);
  } catch (error) {
    await releaseClaimedWarmNode(state, rc, nodeId).catch(() => undefined);
    throw error;
  }
  return { claimed: true };
}

export async function tryClaimWarmNode(
  state: TaskRunnerState,
  rc: TaskRunnerContext
): Promise<ReusableNodeSelection | null> {
  if (!rc.env.NODE_LIFECYCLE) return null;

  const warmPolicy = await resolvePlacementAdmissionPolicy(rc.env, state.config.projectScaling);
  const warmReservation = getTaskReservation(state);
  const now = new Date();
  // Recover a claim persisted by NodeLifecycle if the TaskRunner crashed after
  // the DO mutation but before its own storage.put. A claim on a node that has since passed
  // its lifetime cutoff is released: the final reservation would refuse it on every pass.
  const persistedCutoff = pastLifetimeAdmissionCutoffColumnSql(
    'n',
    warmPolicy.lifetimeAdmissionCutoffAgeMs,
    now
  );
  const persistedClaim = await rc.env.DATABASE.prepare(
    `SELECT
       t.claimed_warm_node_id AS claimedWarmNodeId,
       ${requiredOsConditionSql(warmReservation.requiredOs, 'n')} AS osMatches,
       ${persistedCutoff.sql},
       n.id,
       n.vm_size AS vmSize,
       n.vm_location AS vmLocation,
       n.cloud_provider AS cloudProvider,
       n.capacity_pool_id AS capacityPoolId,
       n.capacity_pool_scope AS capacityPoolScope,
       n.capacity_pool_revision AS capacityPoolRevision,
       n.capacity_source_id AS capacitySourceId,
       n.capacity_pool_candidate_id AS capacityPoolCandidateId,
       n.placement_credential_source AS placementCredentialSource,
       n.placement_credential_reference AS placementCredentialReference,
       n.placement_credential_version AS placementCredentialVersion,
       n.capacity_pool_project_id AS capacityPoolProjectId,
       n.workload_role AS workloadRole,
       ${trustedWorkspaceNodeCapacityColumnsSql('n')},
       n.provider_instance_type AS providerInstanceType,
       n.provider_instance_vcpu_count AS providerInstanceVcpuCount,
       n.provider_instance_memory_mb AS providerInstanceMemoryMb,
       n.provider_instance_disk_gb AS providerInstanceDiskGb,
       n.provider_instance_boot_disk_size_gb AS providerInstanceBootDiskSizeGb,
       n.provider_instance_image AS providerInstanceImage,
       n.provider_instance_architecture AS providerInstanceArchitecture,
       n.provider_instance_price_display AS providerInstancePriceDisplay,
       n.provider_instance_price_currency AS providerInstancePriceCurrency,
       n.provider_instance_price_monthly_cents AS providerInstancePriceMonthlyCents,
       n.provider_instance_price_hourly_micros AS providerInstancePriceHourlyMicros,
       n.placement_explanation_json AS placementExplanationJson,
       n.last_metrics AS lastMetrics,
       n.last_heartbeat_at AS lastHeartbeatAt
     FROM tasks t
     LEFT JOIN nodes n ON n.id = t.claimed_warm_node_id
     WHERE t.id = ?`
  )
    .bind(...persistedCutoff.binds, state.taskId)
    .first<
      | (NodePlacementFields & {
          claimedWarmNodeId: string | null;
          osMatches: number;
          pastLifetimeAdmissionCutoff: number;
        })
      | null
    >();
  if (persistedClaim?.claimedWarmNodeId) {
    const selection =
      persistedClaim.id &&
      persistedClaim.pastLifetimeAdmissionCutoff !== 1 &&
      persistedClaim.osMatches === 1
        ? resolveReusableNodeSelection(state, persistedClaim)
        : null;
    if (!selection) {
      let reason: TaskRunnerWarmRefusalReason = 'selection_unresolved';
      if (!persistedClaim.id) reason = 'persisted_claim_node_gone';
      else if (persistedClaim.pastLifetimeAdmissionCutoff === 1) reason = 'past_lifetime_cutoff';
      await noteWarmClaimRefused(state, rc, persistedClaim.claimedWarmNodeId, {
        reason,
        recorded: false,
      });
    } else {
      const outcome = await claimWarmNodeCandidate(state, rc, selection);
      if (outcome.claimed) {
        if (await hasReusableNodeReservationCapacity(rc, state, persistedClaim)) {
          return warmSelection(selection);
        }
        await noteWarmClaimRefused(state, rc, selection.nodeId, {
          reason: 'no_capacity_after_claim',
          recorded: false,
        });
      } else {
        await noteWarmClaimRefused(state, rc, selection.nodeId, outcome);
      }
    }
    // The persisted warm claim can no longer be used: either the referenced
    // node is no longer a reusable selection, or claiming it failed.
    await relinquishWarmClaim(state, rc, persistedClaim.claimedWarmNodeId);
  }

  const warmLifetimeCutoff = pastLifetimeAdmissionCutoffColumnSql(
    'nodes',
    warmPolicy.lifetimeAdmissionCutoffAgeMs,
    now
  );
  const warmNodes = await rc.env.DATABASE.prepare(
    `SELECT
       id,
       vm_size AS vmSize,
       vm_location AS vmLocation,
       cloud_provider AS cloudProvider,
       capacity_pool_id AS capacityPoolId,
       capacity_pool_scope AS capacityPoolScope,
       capacity_pool_revision AS capacityPoolRevision,
       capacity_source_id AS capacitySourceId,
       capacity_pool_candidate_id AS capacityPoolCandidateId,
       placement_credential_source AS placementCredentialSource,
       placement_credential_reference AS placementCredentialReference,
       placement_credential_version AS placementCredentialVersion,
       capacity_pool_project_id AS capacityPoolProjectId,
       workload_role AS workloadRole,
       ${trustedWorkspaceNodeCapacityColumnsSql()},
       provider_instance_type AS providerInstanceType,
       provider_instance_vcpu_count AS providerInstanceVcpuCount,
       provider_instance_memory_mb AS providerInstanceMemoryMb,
       provider_instance_disk_gb AS providerInstanceDiskGb,
       provider_instance_boot_disk_size_gb AS providerInstanceBootDiskSizeGb,
       provider_instance_image AS providerInstanceImage,
       provider_instance_architecture AS providerInstanceArchitecture,
       provider_instance_price_display AS providerInstancePriceDisplay,
       provider_instance_price_currency AS providerInstancePriceCurrency,
       provider_instance_price_monthly_cents AS providerInstancePriceMonthlyCents,
       provider_instance_price_hourly_micros AS providerInstancePriceHourlyMicros,
       placement_explanation_json AS placementExplanationJson,
       last_metrics AS lastMetrics,
       last_heartbeat_at AS lastHeartbeatAt,
       agent_version AS agentVersion,
       ${NODE_DOCKER_MODE_COLUMNS_SQL},
       ${warmLifetimeCutoff.sql}
     FROM nodes
     WHERE user_id = ? AND status = 'running' AND warm_since IS NOT NULL AND node_role = 'workspace'
       AND (runtime IS NULL OR runtime != 'cf-container')
       AND ${requiredOsConditionSql(warmReservation.requiredOs)}`
  )
    .bind(...warmLifetimeCutoff.binds, state.userId)
    .all<
      NodePlacementFields &
        NodeDockerModeState & { agentVersion: string | null; pastLifetimeAdmissionCutoff: number }
    >();

  if (!warmNodes.results.length) return null;

  // Warm hosts are ranked by the SAME comparator as occupied reuse, so an operator's
  // pool strategy is observable on the warm path too. It used to rank on `vmSize`
  // equality, which made every strategy pick the same host.
  const warmUsage = await loadActiveWorkspaceReservationUsage(
    rc.env.DATABASE,
    warmNodes.results.map((node) => node.id)
  );
  const authoritativeWarmNodes = await currentReusableNodeIds(state, rc, warmNodes.results);
  // A warm node dropped here never reaches `tryClaim`, so it is recorded with its reason too.
  const dropped: Array<{ nodeId: string; reason: TaskRunnerWarmRefusalReason }> = [];
  const sorted = warmNodes.results
    .flatMap((node) => {
      const drop = (reason: TaskRunnerWarmRefusalReason) => {
        dropped.push({ nodeId: node.id, reason });
        return [];
      };
      // A hint only: the final reservation repeats the cutoff (`workspace-admission-sql.ts`).
      if (node.pastLifetimeAdmissionCutoff === 1) return drop('past_lifetime_cutoff');
      if (!authoritativeWarmNodes.has(node.id)) return drop('not_authoritative');
      if (!isNodeAgentVersionCompatible(node.agentVersion, rc.env.VM_AGENT_REQUIRED_VERSION)) {
        return drop('agent_version_incompatible');
      }
      if (nodeDockerModeRefusal(node)) return drop('docker_mode_refused');
      if (!nodeSatisfiesTaskResources(node, state)) return drop('insufficient_resources');
      const selection = resolveReusableNodeSelection(state, node);
      if (!selection) return drop('selection_unresolved');
      const signals = normalizePlacementHostSignals({
        node,
        usage: warmUsage.get(node.id),
        request: warmReservation,
        policy: warmPolicy,
      });
      // The warm shortcut runs before occupied ranking on the premise that a warm node is
      // empty. A placement clears `warm_since` in its own write (`node-warm-placement.ts`), but
      // a node listed above can still take one before this loop reaches it. Leave such a node
      // to the occupied ranking, which weighs its queue against the alternatives. A lightweight
      // setup in progress is not counted: it holds no build slot, so a run here waits behind
      // nothing, and the final reservation still enforces capacity.
      if (signals.startupBacklog > 0) return drop('startup_backlog');
      return [{ ...node, selection, signals }];
    })
    .sort((a, b) => compareReusableHosts(state, a, b));
  await Promise.all(
    dropped.map(({ nodeId, reason }) =>
      noteWarmClaimRefused(state, rc, nodeId, { reason, recorded: false })
    )
  );

  for (const warmNode of sorted) {
    try {
      // Re-check freshness
      const fresh = await rc.env.DATABASE.prepare(
        `SELECT
           id,
           status,
           warm_since AS warmSince,
           vm_size AS vmSize,
           vm_location AS vmLocation,
           cloud_provider AS cloudProvider,
           capacity_pool_id AS capacityPoolId,
           capacity_pool_scope AS capacityPoolScope,
           capacity_pool_revision AS capacityPoolRevision,
           capacity_source_id AS capacitySourceId,
           capacity_pool_candidate_id AS capacityPoolCandidateId,
           placement_credential_source AS placementCredentialSource,
           placement_credential_reference AS placementCredentialReference,
           placement_credential_version AS placementCredentialVersion,
           capacity_pool_project_id AS capacityPoolProjectId,
           workload_role AS workloadRole,
           ${trustedWorkspaceNodeCapacityColumnsSql()},
           provider_instance_type AS providerInstanceType,
           provider_instance_vcpu_count AS providerInstanceVcpuCount,
           provider_instance_memory_mb AS providerInstanceMemoryMb,
           provider_instance_disk_gb AS providerInstanceDiskGb,
           provider_instance_boot_disk_size_gb AS providerInstanceBootDiskSizeGb,
           provider_instance_image AS providerInstanceImage,
           provider_instance_architecture AS providerInstanceArchitecture,
           provider_instance_price_display AS providerInstancePriceDisplay,
           provider_instance_price_currency AS providerInstancePriceCurrency,
           provider_instance_price_monthly_cents AS providerInstancePriceMonthlyCents,
           provider_instance_price_hourly_micros AS providerInstancePriceHourlyMicros,
           placement_explanation_json AS placementExplanationJson,
           last_metrics AS lastMetrics,
           last_heartbeat_at AS lastHeartbeatAt,
           agent_version AS agentVersion,
           ${NODE_DOCKER_MODE_COLUMNS_SQL}
         FROM nodes WHERE id = ? AND status = 'running' AND warm_since IS NOT NULL
           AND ${requiredOsConditionSql(warmReservation.requiredOs)}`
      )
        .bind(warmNode.id)
        .first<
          | (NodePlacementFields &
              NodeDockerModeState & {
                status: string;
                warmSince: string | null;
                agentVersion: string | null;
              })
          | null
        >();

      const compatible =
        fresh && isNodeAgentVersionCompatible(fresh.agentVersion, rc.env.VM_AGENT_REQUIRED_VERSION);
      const dockerModeRefused = fresh ? nodeDockerModeRefusal(fresh) !== null : false;
      const selection =
        fresh && compatible && !dockerModeRefused
          ? resolveReusableNodeSelection(state, fresh)
          : null;
      if (!fresh || !selection) {
        let reason: TaskRunnerWarmRefusalReason = 'selection_unresolved';
        if (!fresh) reason = 'node_no_longer_warm';
        else if (!compatible) reason = 'agent_version_incompatible';
        else if (dockerModeRefused) reason = 'docker_mode_refused';
        await noteWarmClaimRefused(state, rc, warmNode.id, { reason, recorded: false });
        continue;
      }

      const outcome = await claimWarmNodeCandidate(state, rc, selection);
      if (!outcome.claimed) {
        await noteWarmClaimRefused(state, rc, warmNode.id, outcome);
        continue;
      }
      if (!(await hasReusableNodeReservationCapacity(rc, state, fresh))) {
        await releaseClaimedWarmNode(state, rc, warmNode.id);
        await noteWarmClaimRefused(state, rc, warmNode.id, {
          reason: 'no_capacity_after_claim',
          recorded: false,
        });
        continue;
      }
      log.info('task_runner_do.warm_node_claimed', {
        taskId: state.taskId,
        nodeId: warmNode.id,
        capacityPoolId: selection.capacityPlacementSnapshot?.capacityPoolId ?? null,
        capacitySourceId: selection.capacityPlacementSnapshot?.capacitySourceId ?? null,
        capacityPoolCandidateId:
          selection.capacityPlacementSnapshot?.capacityPoolCandidateId ?? null,
      });
      updatePlacementDiagnostics(state, {
        selectedNodeId: warmNode.id,
        hosts: [
          {
            signals: warmNode.signals,
            outcome: 'selected',
            reasons: [],
            provider: warmNode.cloudProvider,
            location: warmNode.vmLocation,
            providerInstanceType: warmNode.providerInstanceType,
          },
        ],
      });
      return warmSelection(selection);
    } catch (error) {
      if (error instanceof SessionRecoveryAuthorityRevokedError) throw error;
      if (state.stepResults.claimedWarmNodeId === warmNode.id) {
        await releaseClaimedWarmNode(state, rc, warmNode.id).catch(() => undefined);
      }
      // Try the next candidate, but say why this one failed.
      await noteWarmClaimRefused(
        state,
        rc,
        warmNode.id,
        { reason: 'claim_threw', recorded: false },
        { error: error instanceof Error ? error.message : String(error) }
      );
    }
  }

  return null;
}

/**
 * A warm shortcut is taken on the premise that the node is empty, so its reservation is guarded
 * at a startup backlog of 0. A placement that lands on the node between the claim and this run's
 * reservation makes it refuse; the refusal releases the claim and reselection weighs the node's
 * queue against the alternatives (`handleWorkspacePlacementRefused`). If the node is the only
 * candidate, that reselection carries no guard, so the run still places there.
 */
function warmSelection(selection: ReusableNodeSelection): ReusableNodeSelection {
  return { ...selection, observedStartupBacklog: 0 };
}
