import { log } from '../../lib/logger';
import { probeNodeHealthForTaskLiveness } from '../../services/task-runtime-liveness-node-probe';
import { findNodeWithCapacity, verifyNodeAgentHealthy } from './node-selection';
import type { ReusableNodeSelection } from './node-selection-shared';
import type { TaskRunnerContext, TaskRunnerState } from './types';

/**
 * Finds a registered machine that can take this run and answers right now. People switch their
 * machines off and close the lid, and the last heartbeat stays "fresh" for minutes after that, so
 * the machine itself is asked. One that does not answer is marked unhealthy, which moves the search
 * to the next machine; its next heartbeat marks it healthy again.
 */
export async function findAnsweringMachine(
  state: TaskRunnerState,
  rc: TaskRunnerContext
): Promise<{ machine: ReusableNodeSelection | null; silent: boolean }> {
  const asked = new Set<string>();
  for (;;) {
    const machine = await findNodeWithCapacity(state, rc);
    if (!machine || asked.has(machine.nodeId)) return { machine: null, silent: asked.size > 0 };
    asked.add(machine.nodeId);
    if (await verifyNodeAgentHealthy(machine.nodeId, rc)) {
      const probe = await probeNodeHealthForTaskLiveness(
        rc.env,
        machine.nodeId,
        'cloudflare-tunnel'
      );
      if (probe.outcome === 'ok') return { machine, silent: false };
      log.info('task_runner_do.machine_silent', {
        taskId: state.taskId,
        nodeId: machine.nodeId,
        outcome: probe.outcome,
        status: probe.status,
      });
    }
    await rc.env.DATABASE.prepare(
      `UPDATE nodes SET health_status = 'unhealthy' WHERE id = ? AND node_class = 'user-owned'`
    )
      .bind(machine.nodeId)
      .run();
  }
}
