import { DEFAULT_NODE_WORKSPACE_IDLE_TIMEOUT_MS } from '@simple-agent-manager/shared';

import { log } from '../../lib/logger';
import { parseMs } from '../../scheduled/node-cleanup/config';
import { deleteNodeResourcesStrict } from '../../services/strict-node-deletion';
import { releaseVmProvisioningLease } from '../../services/vm-admission-control';
import { boundedWarmPlacementClaimGuardSql } from '../../services/warm-placement-claims';
import { readBootRecoveryNode, refuseBootRecovery } from './boot-recovery-guard';
import { getNodeAgentReadinessFailure } from './readiness';
import { assertTaskExecutionAuthority } from './task-execution-authority';
import type { TaskRunnerContext, TaskRunnerState } from './types';

const DEFAULT_BOOT_MAX_REPLACEMENTS = 1;

/** Retain cleanup intent across I/O; accept late readiness before destructive quarantine. */
export async function recoverNodeBoot(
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
  const intent = state.bootRecovery;
  if (!intent) throw new Error('Missing persisted boot recovery intent');
  await assertTaskExecutionAuthority(rc.env, state);
  // Quarantine atomically with the no-workspace and task-ownership guards. A
  // reused/occupied/BYO node is never eligible, even if local state is stale.
  if (!intent.terminated) {
    const observed = await readBootRecoveryNode(state, rc, intent.nodeId);
    // Mirror handleNodeAgentReady / workspace dispatch, including on replay of an
    // intent persisted before /ready landed. Never let a stale timeout beat success.
    if (
      observed?.user_id === state.userId &&
      observed.node_class === 'managed' &&
      observed.runtime === 'vm' &&
      observed.node_role === 'workspace' &&
      getNodeAgentReadinessFailure(
        observed,
        state.agentReadyStartedAt ?? state.provisioningStartedAt ?? Date.now(),
        rc.getAgentReadyFreshnessSkewMs(),
        rc.env.VM_AGENT_REQUIRED_VERSION
      ) === null
    ) {
      state.bootRecovery = null;
      if (intent.replace)
        state.bootReplacementCount = Math.max(0, (state.bootReplacementCount ?? 0) - 1);
      state.stepResults.autoProvisioned = true;
      await rc.ctx.storage.put('state', state);
      await rc.advanceToStep(state, 'node_agent_ready');
      return;
    }
    if (!observed || observed.refusal) {
      await refuseBootRecovery(state, rc, intent.nodeId, observed?.refusal ?? 'node_missing');
      return;
    }
    const warmClaimCutoff = new Date(
      Date.now() -
        parseMs(
          rc.env.NODE_WORKSPACE_IDLE_TIMEOUT_MS ?? rc.env.NODE_ORPHAN_IDLE_TIMEOUT_MS,
          DEFAULT_NODE_WORKSPACE_IDLE_TIMEOUT_MS
        )
    ).toISOString();
    const quarantined = await rc.env.DATABASE.prepare(
      `UPDATE nodes SET status = 'destroying', health_status = 'stale', updated_at = ?
     WHERE id = ? AND user_id = ? AND node_class = 'managed' AND runtime = 'vm'
       AND node_role = 'workspace'
       AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND auto_provisioned_node_id = nodes.id)
       AND NOT EXISTS (SELECT 1 FROM workspaces WHERE node_id = nodes.id)
       AND NOT EXISTS (SELECT 1 FROM tasks other WHERE other.auto_provisioned_node_id = nodes.id AND other.id != ?)
       ${boundedWarmPlacementClaimGuardSql('nodes.id')}
       AND status IN ('creating', 'running', 'error', 'stopped', 'destroying', 'deleted')
       AND agent_ready_at IS ? AND last_heartbeat_at IS ? AND health_status IS ? AND agent_version IS ?`
    )
      .bind(
        new Date().toISOString(),
        intent.nodeId,
        state.userId,
        state.taskId,
        state.taskId,
        warmClaimCutoff,
        observed.agent_ready_at,
        observed.last_heartbeat_at,
        observed.health_status,
        observed.agent_version ?? null
      )
      .run();
    if ((quarantined.meta.changes ?? 0) !== 1) {
      const latest = await readBootRecoveryNode(state, rc, intent.nodeId);
      if (!latest || latest.refusal) {
        await refuseBootRecovery(state, rc, intent.nodeId, latest?.refusal ?? 'node_missing');
      }
      // A callback won the CAS. Keep the durable intent and re-evaluate the exact
      // readiness record next tick, without consuming another replacement attempt.
      await rc.ctx.storage.setAlarm(Date.now() + rc.getAgentPollIntervalMs());
      return;
    }
    // This confirms external termination, including already-deleted provider VMs.
    // Failure leaves the intent and node pointer intact; no second VM is allocated.
    await deleteNodeResourcesStrict(intent.nodeId, state.userId, rc.env);
    intent.terminated = true;
    await rc.ctx.storage.put('state', state);
  }
  // Provider termination can outlive owner cancellation. Persist its proof, then
  // re-read executable authority before clearing the failed-node ownership.
  await assertTaskExecutionAuthority(rc.env, state);
  await rc.env.DATABASE.batch([
    rc.env.DATABASE.prepare(
      `UPDATE nodes SET status = 'deleted', cleanup_blocked_since = NULL, cleanup_blocked_reason = NULL, updated_at = ? WHERE runtime_termination_confirmed_at IS NOT NULL AND id = ? AND status = 'destroying'`
    ).bind(new Date().toISOString(), intent.nodeId),
    rc.env.DATABASE.prepare(
      `UPDATE tasks SET auto_provisioned_node_id = NULL, provisioned_vm_size = NULL, updated_at = ? WHERE id = ? AND auto_provisioned_node_id = ?`
    ).bind(new Date().toISOString(), state.taskId, intent.nodeId),
  ]);
  await releaseVmProvisioningLease(
    rc.env,
    state.admissionScopeKey,
    state.taskId,
    state.admissionLeaseToken,
    'node_boot_failed'
  );
  // Lease release is another I/O boundary; it must not revive a cancelled task.
  await assertTaskExecutionAuthority(rc.env, state);
  state.admissionScopeKey = null;
  state.admissionLeaseToken = null;
  state.stepResults.nodeId = null;
  state.stepResults.provisionedVmSize = null;
  state.stepResults.capacityPlacementSnapshot = null;
  state.provisioningStartedAt = null;
  state.agentReadyStartedAt = null;
  state.bootRecovery = null;
  log.warn('task_runner_do.node_boot_replacement', {
    taskId: state.taskId,
    nodeId: intent.nodeId,
    reason: intent.reason,
    replacement: state.bootReplacementCount,
  });
  if (!intent.replace) {
    state.bootRecovery = intent;
    await rc.ctx.storage.put('state', state);
    throw Object.assign(new Error(`Node boot recovery exhausted: ${intent.reason}`), {
      permanent: true,
    });
  }
  await rc.advanceToStep(state, 'node_provisioning');
}
