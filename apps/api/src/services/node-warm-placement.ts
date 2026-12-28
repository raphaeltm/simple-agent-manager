/**
 * A workspace placed on a node ends that node's warm window, whichever path placed it.
 *
 * Only a warm claim (`NodeLifecycle.tryClaim`) used to clear the warm mark. A warm node reused
 * through the running-node path (`findNodeWithCapacity`), a direct workspace create or a
 * restart kept `nodes.warm_since` and the NodeLifecycle `warm` state. When that workspace left,
 * `handOffEmptyWorkspaceNode` skipped the node as `already_warm`, so the warm window was not
 * restarted and the old alarm destroyed the node early (production 2026-12, 2 of 77 warm
 * expiries; tasks/archive/2026-12-28-warm-node-reuse-clears-warm-state.md).
 *
 * Each placement write therefore runs this clear in the same D1 batch, so the mark cannot
 * outlive a placement that landed and costs no extra round trip. `already_warm` then means what
 * the handoff takes it to mean: no workspace was placed since the window started.
 */
import type { NodeLifecycle } from '../durable-objects/node-lifecycle';
import { log } from '../lib/logger';

export interface WarmPlacementTarget {
  nodeId: string;
  workspaceId: string;
  /** Which writer placed the workspace, for the log line if the DO update fails. */
  path: 'reserve' | 'attach_precreated' | 'restart';
}

/**
 * Run a placement write and, in the same D1 batch, clear the node's warm mark if that write
 * left the workspace `creating` on the node. Returns the placement statement's changed rows.
 *
 * Only a node that was warm pays the extra NodeLifecycle RPC; any other node costs nothing
 * beyond the placement's own round trip.
 */
export async function runPlacementEndingWarmWindow(
  database: D1Database,
  placement: D1PreparedStatement,
  target: WarmPlacementTarget,
  nodeLifecycle: DurableObjectNamespace | undefined
): Promise<number> {
  const [placed, cleared] = await database.batch([
    placement,
    database
      .prepare(
        `UPDATE nodes SET warm_since = NULL, updated_at = ?
          WHERE id = ? AND warm_since IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM workspaces
               WHERE id = ? AND node_id = nodes.id AND status = 'creating'
            )`
      )
      .bind(new Date().toISOString(), target.nodeId, target.workspaceId),
  ]);
  if ((cleared?.meta.changes ?? 0) > 0) await endWarmTimer(nodeLifecycle, target);
  return placed?.meta.changes ?? 0;
}

/**
 * Move NodeLifecycle out of `warm` so its alarm no longer counts from the old `warmSince`.
 *
 * Best effort: if it fails, the alarm's occupancy fence (`handoffIdleNode`) still keeps an
 * occupied node, and the cleared D1 mark lets the workspace's removal restart the window.
 */
async function endWarmTimer(
  nodeLifecycle: DurableObjectNamespace | undefined,
  target: WarmPlacementTarget
): Promise<void> {
  if (!nodeLifecycle) return;
  try {
    const stub = nodeLifecycle.get(
      nodeLifecycle.idFromName(target.nodeId)
    ) as DurableObjectStub<NodeLifecycle>;
    await stub.markActive();
  } catch (error) {
    log.warn('node_warm_placement.mark_active_failed', {
      ...target,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
