import type { NodeHealthStatus } from '@simple-agent-manager/shared';

/** The node columns health is derived from. */
export interface NodeHealthFacts {
  status: string;
  healthStatus: string | null;
  lastHeartbeatAt: string | null;
  createdAt: string;
  heartbeatStaleAfterSeconds: number;
}

/**
 * A running node's health from its last heartbeat, measured now: healthy up to its own stale
 * bound, stale up to twice that, unhealthy beyond. A node that never reported is measured from
 * its creation. Any other status keeps the stored value. Display and Operations read this; the
 * stored `nodes.health_status` also feeds placement, so callers that only display health derive
 * it here instead of writing it.
 */
export function deriveNodeHealth(node: NodeHealthFacts, now: number): NodeHealthStatus {
  if (node.status !== 'running') return (node.healthStatus as NodeHealthStatus) || 'stale';
  const heartbeatAt = Date.parse(node.lastHeartbeatAt ?? node.createdAt);
  if (!Number.isFinite(heartbeatAt)) return 'unhealthy';
  const staleAfterMs = Math.max(1, node.heartbeatStaleAfterSeconds) * 1000;
  const age = Math.max(0, now - heartbeatAt);
  if (age <= staleAfterMs) return 'healthy';
  return age <= staleAfterMs * 2 ? 'stale' : 'unhealthy';
}
