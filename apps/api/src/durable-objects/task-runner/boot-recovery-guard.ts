import { DEFAULT_NODE_WORKSPACE_IDLE_TIMEOUT_MS } from '@simple-agent-manager/shared';

import { parseMs } from '../../scheduled/node-cleanup/config';
import { recordNodeLifecycleDecision } from '../../services/node-lifecycle-decisions';
import { handOffEmptyWorkspaceNode } from '../../services/node-warm-handoff';
import { boundedWarmPlacementClaimGuardSql } from '../../services/warm-placement-claims';
import type { NodeReadinessRow } from './readiness';
import type { TaskRunnerContext, TaskRunnerState } from './types';

export type BootRecoveryNode = NonNullable<NodeReadinessRow> & {
  user_id: string;
  node_class: string;
  runtime: string;
  node_role: string;
  refusal: string | null;
};

/** Diagnostic predicates mirror the quarantine; the atomic UPDATE remains the safety boundary. */
export async function readBootRecoveryNode(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  nodeId: string
): Promise<BootRecoveryNode | null> {
  const cutoff = new Date(
    Date.now() -
      parseMs(
        rc.env.NODE_WORKSPACE_IDLE_TIMEOUT_MS ?? rc.env.NODE_ORPHAN_IDLE_TIMEOUT_MS,
        DEFAULT_NODE_WORKSPACE_IDLE_TIMEOUT_MS
      )
  ).toISOString();
  return rc.env.DATABASE.prepare(
    `SELECT user_id, node_class, runtime, node_role, health_status, last_heartbeat_at, agent_ready_at, agent_version, status,
       CASE
         WHEN user_id != ? THEN 'owner_mismatch'
         WHEN node_class != 'managed' THEN 'not_managed'
         WHEN runtime != 'vm' THEN 'not_vm'
         WHEN node_role != 'workspace' THEN 'not_workspace_role'
         WHEN NOT EXISTS (SELECT 1 FROM tasks WHERE id = ? AND auto_provisioned_node_id = nodes.id)
           THEN 'task_node_binding_missing'
         WHEN EXISTS (SELECT 1 FROM workspaces WHERE node_id = nodes.id) THEN 'workspace_present'
         WHEN EXISTS (SELECT 1 FROM tasks other WHERE other.auto_provisioned_node_id = nodes.id AND other.id != ?)
           THEN 'other_task_owner'
         WHEN NOT (1 = 1 ${boundedWarmPlacementClaimGuardSql('nodes.id')}) THEN 'active_placement_claim'
         WHEN status NOT IN ('creating', 'running', 'error', 'stopped', 'destroying', 'deleted') THEN 'node_status_ineligible'
         ELSE NULL
       END AS refusal
     FROM nodes WHERE id = ?`
  )
    .bind(state.userId, state.taskId, state.taskId, cutoff, nodeId)
    .first<BootRecoveryNode>();
}

/** Keep refusal evidence even if the task's eventual failure clears its allocation pointer. */
export async function refuseBootRecovery(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  nodeId: string,
  reason: string
): Promise<never> {
  // Preserve historical provisioning provenance before terminal task cleanup can
  // release its pointer. This proof authorizes handoff, never active ownership.
  await rc.env.DATABASE.prepare(
    `UPDATE nodes SET task_provisioned = 1
     WHERE id = ? AND user_id = ? AND node_class = 'managed' AND runtime = 'vm' AND node_role = 'workspace'
       AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = ? AND t.user_id = nodes.user_id
         AND t.project_id = ? AND t.auto_provisioned_node_id = nodes.id)`
  )
    .bind(nodeId, state.userId, state.taskId, state.projectId)
    .run();
  await recordNodeLifecycleDecision(rc.env.DATABASE, {
    nodeId,
    source: 'task_runner',
    decision: 'boot_recovery_refused',
    reason,
    detail: { taskId: state.taskId, step: state.currentStep },
  });
  // Ownership/occupancy refusal only forbids destruction. NodeLifecycle independently
  // checks live claims and occupancy before accepting the node into the bounded warm pool.
  await handOffEmptyWorkspaceNode(rc.env, {
    nodeId,
    expectedUserId: state.userId,
    sourceProjectId: state.projectId,
    reason: 'node_boot_recovery_refused',
    warmTimeoutOverrideMs: state.config.projectScaling?.warmNodeTimeoutMs,
  });
  throw Object.assign(new Error(`Cannot safely replace boot-failed node ${nodeId}: ${reason}`), {
    permanent: true,
  });
}
