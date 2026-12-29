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
export function readBootRecoveryNode(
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
       docker_mode, docker_mode_applied, docker_mode_problem,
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
  await recordNodeLifecycleDecision(rc.env.DATABASE, {
    nodeId,
    source: 'task_runner',
    decision: 'boot_recovery_refused',
    reason,
    detail: { taskId: state.taskId, step: state.currentStep },
  });
  // Ownership/occupancy refusal only forbids destruction. NodeLifecycle independently
  // checks live claims and occupancy before accepting the node into the bounded warm pool.
  const handoff = await handOffEmptyWorkspaceNode(rc.env, {
    nodeId,
    expectedUserId: state.userId,
    sourceProjectId: state.projectId,
    reason: 'node_boot_recovery_refused',
    warmTimeoutOverrideMs: state.config.projectScaling?.warmNodeTimeoutMs,
  });
  if (handoff.outcome === 'failed') {
    // Existing TaskRunner retry budgets bound RPC failures. Historical provenance
    // also keeps the empty-node cleanup backstop eligible after retries exhaust.
    throw new Error(`Node boot recovery handoff failed: ${handoff.error}`);
  }
  throw Object.assign(new Error(`Cannot safely replace boot-failed node ${nodeId}: ${reason}`), {
    permanent: true,
  });
}

/** A durable intent was minted only for a server-created autoProvisioned node.
 * It proves historical creation even when D1's active task pointer was released;
 * it never substitutes for the live ownership/occupancy guards on destruction.
 */
export async function retainBootProvisioningProof(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  nodeId: string
): Promise<void> {
  if (state.bootRecovery?.nodeId !== nodeId || state.stepResults.nodeId !== nodeId) {
    throw new Error('Boot recovery creation receipt does not match the node');
  }
  await rc.env.DATABASE.prepare(
    `UPDATE nodes SET task_provisioned = 1
     WHERE id = ? AND user_id = ? AND node_class = 'managed' AND runtime = 'vm' AND node_role = 'workspace'
       AND task_provisioned = 0`
  )
    .bind(nodeId, state.userId)
    .run();
}

const DEFAULT_BOOT_MAX_REPLACEMENTS = 1;

/** Persist the allocation receipt and bounded replacement decision before any cleanup I/O. */
export async function ensureBootRecoveryIntent(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  reason: string
): Promise<void> {
  const pending = state.bootRecovery;
  if (!pending) {
    const configured = Number(
      rc.env.TASK_RUNNER_BOOT_MAX_REPLACEMENTS ?? DEFAULT_BOOT_MAX_REPLACEMENTS
    );
    const limit =
      Number.isSafeInteger(configured) && configured >= 0
        ? configured
        : DEFAULT_BOOT_MAX_REPLACEMENTS;
    if (
      !state.stepResults.autoProvisioned ||
      !state.stepResults.nodeId ||
      state.stepResults.workspaceId ||
      state.stepResults.agentStarted ||
      !['node_agent_ready', 'node_provisioning'].includes(state.currentStep)
    ) {
      throw Object.assign(new Error(`Node boot recovery exhausted or unavailable: ${reason}`), {
        permanent: true,
      });
    }
    const replace = (state.bootReplacementCount ?? 0) < limit;
    if (replace) state.bootReplacementCount = (state.bootReplacementCount ?? 0) + 1;
    state.bootRecovery = { nodeId: state.stepResults.nodeId, reason, replace };
    state.stepResults.autoProvisioned = false;
    await rc.ctx.storage.put('state', state);
  }
}
