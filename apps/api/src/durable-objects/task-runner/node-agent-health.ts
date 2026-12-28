import { isNodeAgentVersionCompatible } from '../../services/node-agent-compatibility';
import { type NodeDockerModeState, nodeDockerModeRefusal } from '../../services/node-docker-mode';
import type { TaskRunnerContext } from './types';

/**
 * Verify that the VM agent on a node is actually healthy by checking D1
 * heartbeat records. We cannot fetch the VM directly because Cloudflare
 * same-zone routing intercepts Worker subrequests to vm-* hostnames,
 * routing them back to this API Worker instead of the VM agent.
 */
export async function verifyNodeAgentHealthy(
  nodeId: string,
  rc: TaskRunnerContext
): Promise<boolean> {
  try {
    const node = await rc.env.DATABASE.prepare(
      `SELECT health_status, last_heartbeat_at, agent_ready_at, agent_version,
         docker_mode AS dockerMode, docker_mode_applied AS dockerModeApplied,
         docker_mode_problem AS dockerModeProblem
       FROM nodes WHERE id = ?`
    )
      .bind(nodeId)
      .first<
        {
          health_status: string | null;
          last_heartbeat_at: string | null;
          agent_ready_at: string | null;
          agent_version: string | null;
        } & NodeDockerModeState
      >();

    if (
      !node ||
      node.health_status !== 'healthy' ||
      !node.last_heartbeat_at ||
      !node.agent_ready_at ||
      !isNodeAgentVersionCompatible(node.agent_version, rc.env.VM_AGENT_REQUIRED_VERSION) ||
      nodeDockerModeRefusal(node)
    ) {
      return false;
    }

    // Consider node healthy if heartbeat is within the stale threshold
    const staleSeconds = parseInt(rc.env.NODE_HEARTBEAT_STALE_SECONDS || '180', 10);
    const heartbeatAge = (Date.now() - new Date(node.last_heartbeat_at).getTime()) / 1000;
    return heartbeatAge < staleSeconds;
  } catch {
    return false;
  }
}
