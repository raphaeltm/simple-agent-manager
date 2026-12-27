import { log } from '../../lib/logger';
import { machineSetting } from '../../services/machine-enrollment';
import { probeNodeHealthForTaskLiveness } from '../../services/task-runtime-liveness-node-probe';
import { findNodeWithCapacity, verifyNodeAgentHealthy } from './node-selection';
import type { ReusableNodeSelection } from './node-selection-shared';
import type { TaskRunnerContext, TaskRunnerState } from './types';

/**
 * Whether a person's own machine answers right now. People switch their machines off and close the
 * lid, and the last heartbeat stays "fresh" for minutes after that, so the machine itself is asked.
 */
export async function machineAnswers(nodeId: string, rc: TaskRunnerContext): Promise<boolean> {
  if (!(await verifyNodeAgentHealthy(nodeId, rc))) return false;
  const probe = await probeNodeHealthForTaskLiveness(rc.env, nodeId, 'cloudflare-tunnel');
  if (probe.outcome === 'ok') return true;
  log.info('task_runner_do.machine_silent', {
    nodeId,
    outcome: probe.outcome,
    status: probe.status,
  });
  return false;
}

/**
 * The person's own machine that has the files of this sleeping chat, if it can take the chat now.
 * It goes ahead of a cloud VM, which would start from the backup and without what that leaves out.
 */
export async function findMachineWithFiles(
  state: TaskRunnerState,
  rc: TaskRunnerContext
): Promise<ReusableNodeSelection | null> {
  const nodeId = state.config.sleptIn?.nodeId;
  if (!nodeId) return null;
  const machine = await rc.env.DATABASE.prepare(
    `SELECT id FROM nodes WHERE id = ? AND node_class = 'user-owned'`
  )
    .bind(nodeId)
    .first();
  if (!machine) return null;
  // Its ranking puts that machine first (`findNodeWithCapacity`).
  const { node } = await findUsableRunningNode(state, rc);
  return node?.nodeId === nodeId ? node : null;
}

/**
 * The best running node that can take this run. A machine that does not answer is marked
 * unhealthy, which moves the search to the next node; its next heartbeat makes it healthy again.
 * A node SAM rents is returned as found: the caller checks it as before.
 */
export async function findUsableRunningNode(
  state: TaskRunnerState,
  rc: TaskRunnerContext
): Promise<{ node: ReusableNodeSelection | null; silentMachine: boolean }> {
  const asked = new Set<string>();
  for (;;) {
    const node = await findNodeWithCapacity(state, rc);
    if (!node || asked.has(node.nodeId)) return { node: null, silentMachine: asked.size > 0 };
    const isMachine = node.capacityPlacementSnapshot?.nodeClass === 'user-owned';
    if (!isMachine || (await machineAnswers(node.nodeId, rc))) {
      return { node, silentMachine: asked.size > 0 };
    }
    asked.add(node.nodeId);
    await rc.env.DATABASE.prepare(
      `UPDATE nodes SET health_status = 'unhealthy' WHERE id = ? AND node_class = 'user-owned'`
    )
      .bind(node.nodeId)
      .run();
  }
}

/**
 * Looks again shortly, for as long as a machine may take to update itself. False when that time
 * is over. The time counts once per run or wake, however often the search starts again.
 */
export async function waitForMachineUpdate(
  state: TaskRunnerState,
  rc: TaskRunnerContext
): Promise<boolean> {
  const now = Date.now();
  state.machineUpdateWaitStartedAt ??= now;
  const waitMs = (await machineSetting(rc.env, 'machines.updateWaitMinutes')) * 60_000;
  const deadline = state.machineUpdateWaitStartedAt + waitMs;
  if (now >= deadline) return false;
  log.info('task_runner_do.machine_update_waiting', { taskId: state.taskId, deadline });
  await rc.ctx.storage.put('state', state);
  await rc.ctx.storage.setAlarm(Math.min(deadline, now + rc.getAgentPollIntervalMs()));
  return true;
}
