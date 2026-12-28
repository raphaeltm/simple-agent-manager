/** Warm-pool transitions extracted from the NodeLifecycle RPC facade; storage/locks unchanged. */
import {
  DEFAULT_NODE_WARM_TIMEOUT_MS,
  type NodeLifecycleState,
} from '@simple-agent-manager/shared';

import { log } from '../lib/logger';
import {
  type NodeLifecycleDecision,
  type NodeLifecycleDecisionDetail,
  recordNodeLifecycleDecision,
} from '../services/node-lifecycle-decisions';
import type { SessionRecoverySourceTaskGuard } from '../services/session-recovery-authority';
import {
  hasActiveWorkspace,
  hasRecentPlacementClaim,
  isUserOwnedLifecycleNode,
  runNodeLifecycleTransition,
} from './node-lifecycle-occupancy';
import type {
  NodeLifecycleEnv,
  StoredState,
  WarmNodeClaimRefusalReason,
  WarmNodeClaimResult,
} from './node-lifecycle-types';
import {
  clearWarmNodeClaim,
  explainWarmNodeClaimRefusal,
  persistWarmNodeClaim,
} from './node-lifecycle-warm-claims';

export class NodeLifecycleWarmPool {
  constructor(
    private readonly env: NodeLifecycleEnv,
    private readonly ctx: DurableObjectState,
    private readonly recalculateAlarm: (time: number | null) => Promise<void>
  ) {}

  /**
   * Mark a node as idle (warm). Called after the last workspace on the node
   * is destroyed. Schedules an alarm at now + warm_timeout.
   *
   * If already warm, resets the alarm to a new timeout.
   * Throws if the node is currently being destroyed.
   */
  async markIdle(
    nodeId: string,
    userId: string,
    warmTimeoutOverrideMs?: number | null
  ): Promise<NodeLifecycleState> {
    return runNodeLifecycleTransition(this.ctx, () =>
      this.markIdleSerialized(nodeId, userId, warmTimeoutOverrideMs)
    );
  }

  async markIdleSerialized(
    nodeId: string,
    userId: string,
    warmTimeoutOverrideMs?: number | null
  ): Promise<NodeLifecycleState> {
    // Serialize the D1 checks and state write with tryClaim: D1 I/O otherwise opens the
    // input gate while an admission has persisted its claim but not its workspace yet.
    const userOwned = await this.isUserOwnedNode(nodeId);
    const occupied = await hasActiveWorkspace(this.env, nodeId);
    const placementClaim = await hasRecentPlacementClaim(this.env, nodeId);

    const state = await this.getStoredState();
    const previousClaim = state?.claimedByTask ?? null;
    const now = Date.now();

    // User-owned (BYO) machines must NEVER enter the warm → destroying teardown pipeline: SAM does
    // not own the hardware and must not schedule its destruction. Keep the node active (no warm
    // alarm) instead. BYO nodes are never auto-provisioned so markIdle should not reach them, but
    // this is the DO chokepoint guard. See architecture-critique #2.
    if (userOwned || occupied || placementClaim) {
      log.info('node_lifecycle.mark_idle_preserved', {
        nodeId,
        userOwned,
        occupied,
        placementClaim,
      });
      const activeState: StoredState = {
        nodeId,
        userId,
        status: 'active',
        warmSince: null,
        claimedByTask: previousClaim,
        warmTimeoutOverrideMs: null,
      };
      await this.ctx.storage.put('state', activeState);
      // No warm alarm; preserve any pending workspace-deletion alarms.
      await this.recalculateAlarm(null);
      await this.updateD1WarmSince(nodeId, null);
      let reason = 'placement_claim';
      if (userOwned) reason = 'user_owned';
      else if (occupied) reason = 'active_workspace';
      await this.recordDecision(nodeId, 'kept_active', reason, {
        userOwned,
        occupied,
        placementClaim,
      });
      return this.toPublicState(activeState);
    }

    if (state?.status === 'destroying') {
      throw new Error('node_lifecycle_conflict: node is being destroyed');
    }

    const warmTimeout = warmTimeoutOverrideMs ?? this.getWarmTimeoutMs();

    const newState: StoredState = {
      nodeId,
      userId,
      status: 'warm',
      warmSince: now,
      claimedByTask: null,
      warmTimeoutOverrideMs: warmTimeoutOverrideMs ?? null,
    };
    await this.ctx.storage.put('state', newState);

    // Recalculate alarm considering both warm timeout and pending workspace deletions
    await this.recalculateAlarm(now + warmTimeout);

    // Update D1 warm_since column
    await this.updateD1WarmSince(nodeId, new Date(now).toISOString());
    if (previousClaim) await clearWarmNodeClaim(this.env, previousClaim, nodeId);
    await this.recordDecision(nodeId, 'marked_warm', 'last_workspace_left', {
      warmTimeoutMs: warmTimeout,
      teardownDueAt: new Date(now + warmTimeout).toISOString(),
    });

    return this.toPublicState(newState);
  }

  /**
   * A workspace was placed on this warm node by a path other than `tryClaim` (running-node
   * reuse, direct create, restart; `services/node-warm-placement.ts`). End the warm window so
   * the old alarm stops counting, and so the workspace's removal starts a new one.
   *
   * Acts only on `warm`, and only while a workspace occupies the node: an active node may hold
   * another task's claim, and a destroying node is past saving here. Either is left untouched.
   */
  async markActive(): Promise<NodeLifecycleState> {
    return runNodeLifecycleTransition(this.ctx, () => this.markActiveSerialized());
  }

  async markActiveSerialized(): Promise<NodeLifecycleState> {
    const state = await this.getStoredState();
    // No stored state means no warm alarm either: nothing to end.
    if (!state) return { nodeId: '', status: 'active', warmSince: null, claimedByTask: null };
    if (state.status !== 'warm') return this.toPublicState(state);
    // Fails closed (reads as occupied): leaving warm only stops the teardown alarm, and the
    // empty-node handoff backstop restarts a window for an active node with no workspace.
    if (!(await hasActiveWorkspace(this.env, state.nodeId))) return this.toPublicState(state);

    // A warm node holds no claim (markIdle and releaseClaim clear it), so there is none to drop.
    state.status = 'active';
    state.warmSince = null;
    await this.ctx.storage.put('state', state);
    // Pending workspace deletions still need their alarm.
    await this.recalculateAlarm(null);
    await this.updateD1WarmSince(state.nodeId, null);
    await this.recordDecision(state.nodeId, 'marked_active', 'workspace_placed');
    return this.toPublicState(state);
  }

  /**
   * Try to claim a warm node for a new task. Only succeeds on `warm` nodes.
   *
   * Returns `{ claimed: true, state }` if the node was warm and is now active, or
   * `{ claimed: false, state, reason }` naming the refusal branch.
   */
  async tryClaim(
    taskId: string,
    sourceTaskGuard?: SessionRecoverySourceTaskGuard
  ): Promise<WarmNodeClaimResult> {
    return runNodeLifecycleTransition(this.ctx, () =>
      this.tryClaimSerialized(taskId, sourceTaskGuard)
    );
  }

  async tryClaimSerialized(
    taskId: string,
    sourceTaskGuard?: SessionRecoverySourceTaskGuard
  ): Promise<WarmNodeClaimResult> {
    const state = await this.getStoredState();
    if (!state) {
      // No node id is stored to record a decision against; the TaskRunner records this one.
      log.warn('node_lifecycle.claim_refused', { taskId, reason: 'no_lifecycle_state' });
      return {
        claimed: false,
        state: { nodeId: '', status: 'active', warmSince: null, claimedByTask: null },
        reason: 'no_lifecycle_state',
      };
    }

    const reclaiming = state.status === 'active' && state.claimedByTask === taskId;
    if (!reclaiming && state.status !== 'warm') {
      let reason: WarmNodeClaimRefusalReason = 'node_active';
      if (state.status === 'destroying') reason = 'node_destroying';
      else if (state.claimedByTask) reason = 'claimed_by_other_task';
      return this.refuseClaim(state, taskId, reason, { claimedByTask: state.claimedByTask });
    }

    // This single conditional D1 write both proves live recovery authority and
    // records the exact node claim before the DO cancels its teardown alarm.
    const claimResult = await persistWarmNodeClaim(this.env, state.nodeId, taskId, sourceTaskGuard);
    if (claimResult === 'source_task_revoked') {
      return this.refuseClaim(state, taskId, 'source_task_revoked', {});
    }
    if (claimResult !== 'claimed') {
      const refusal = await explainWarmNodeClaimRefusal(
        this.env,
        state.nodeId,
        taskId,
        sourceTaskGuard !== undefined
      );
      return this.refuseClaim(state, taskId, refusal.reason, refusal.detail);
    }
    if (reclaiming) return { claimed: true, state: this.toPublicState(state) };

    state.status = 'active';
    state.claimedByTask = taskId;
    state.warmSince = null;
    await this.ctx.storage.put('state', state);

    // Recalculate alarm — pending workspace deletions still need to fire
    await this.recalculateAlarm(null);

    // Clear D1 warm_since
    await this.updateD1WarmSince(state.nodeId, null);
    await this.recordDecision(state.nodeId, 'claimed', 'warm_node_reused', { taskId });

    return { claimed: true, state: this.toPublicState(state) };
  }

  private async refuseClaim(
    state: StoredState,
    taskId: string,
    reason: WarmNodeClaimRefusalReason,
    detail: Record<string, string | null>
  ): Promise<WarmNodeClaimResult> {
    log.warn('node_lifecycle.claim_refused', {
      nodeId: state.nodeId,
      taskId,
      status: state.status,
      reason,
      ...detail,
    });
    await this.recordDecision(state.nodeId, 'claim_refused', reason, {
      taskId,
      status: state.status,
      ...detail,
    });
    return { claimed: false, state: this.toPublicState(state), reason };
  }

  /** Release only the exact task's still-unconsumed warm-node claim. */
  async releaseClaim(taskId: string): Promise<{ released: boolean; state: NodeLifecycleState }> {
    const state = await this.getStoredState();
    if (!state) {
      return {
        released: false,
        state: { nodeId: '', status: 'active', warmSince: null, claimedByTask: null },
      };
    }
    if (state.status !== 'active' || state.claimedByTask !== taskId) {
      return { released: false, state: this.toPublicState(state) };
    }

    const now = Date.now();
    state.status = 'warm';
    state.claimedByTask = null;
    state.warmSince = now;
    await this.ctx.storage.put('state', state);
    await this.recalculateAlarm(now + (state.warmTimeoutOverrideMs ?? this.getWarmTimeoutMs()));
    await this.updateD1WarmSince(state.nodeId, new Date(now).toISOString());
    await clearWarmNodeClaim(this.env, taskId, state.nodeId);
    await this.recordDecision(state.nodeId, 'claim_released', 'claim_unused', { taskId });
    return { released: true, state: this.toPublicState(state) };
  }

  /**
   * Get current lifecycle state.
   */
  async getStatus(): Promise<NodeLifecycleState> {
    const state = await this.getStoredState();
    if (!state) {
      return { nodeId: '', status: 'active', warmSince: null, claimedByTask: null };
    }
    return this.toPublicState(state);
  }

  // =========================================================================
  // Private helpers
  // =========================================================================

  async getStoredState(): Promise<StoredState | null> {
    return (await this.ctx.storage.get<StoredState>('state')) ?? null;
  }

  /** Best-effort decision log row; never fails the transition (see node-lifecycle-decisions). */
  async recordDecision(
    nodeId: string,
    decision: NodeLifecycleDecision,
    reason: string | null,
    detail?: NodeLifecycleDecisionDetail
  ): Promise<void> {
    await recordNodeLifecycleDecision(this.env.DATABASE, {
      nodeId,
      source: 'node_lifecycle',
      decision,
      reason,
      detail,
    });
  }

  async isUserOwnedNode(nodeId: string): Promise<boolean> {
    return isUserOwnedLifecycleNode(this.env, nodeId);
  }

  getWarmTimeoutMs(): number {
    const envValue = this.env.NODE_WARM_TIMEOUT_MS;
    if (envValue) {
      const parsed = Number.parseInt(envValue, 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return DEFAULT_NODE_WARM_TIMEOUT_MS;
  }

  toPublicState(state: StoredState): NodeLifecycleState {
    return {
      nodeId: state.nodeId,
      status: state.status,
      warmSince: state.warmSince ? new Date(state.warmSince).toISOString() : null,
      claimedByTask: state.claimedByTask,
    };
  }

  async updateD1WarmSince(nodeId: string, value: string | null): Promise<void> {
    try {
      await this.env.DATABASE.prepare(
        `UPDATE nodes SET warm_since = ?, updated_at = ? WHERE id = ?`
      )
        .bind(value, new Date().toISOString(), nodeId)
        .run();
    } catch (err) {
      log.error('node_lifecycle.d1_warm_since_update_failed', {
        nodeId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Get the warm alarm time if the node is in warm state.
   */
  async getWarmAlarmTime(): Promise<number | null> {
    const state = await this.getStoredState();
    if (state?.status !== 'warm' || !state.warmSince) return null;
    const warmTimeout = state.warmTimeoutOverrideMs ?? this.getWarmTimeoutMs();
    return state.warmSince + warmTimeout;
  }
}
