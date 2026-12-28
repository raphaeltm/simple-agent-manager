/**
 * NodeLifecycle Durable Object — per-node warm pool state machine.
 *
 * Manages the lifecycle of auto-provisioned nodes after their active workspaces leave:
 * - `active`: Node has running workspaces. No alarm.
 * - `warm`: Node is idle (no workspaces). Alarm set at warm_timeout.
 * - `destroying`: Alarm fired. D1 marked for cron sweep to destroy.
 *
 * State transitions:
 *   markIdle()    → sets `warm`, schedules alarm, updates D1 warm_since
 *   markActive()  → on `warm` with a workspace placed: sets `active`, cancels alarm, clears
 *                   D1 warm_since (called by placement writes, `node-warm-placement.ts`)
 *                 → otherwise: no-op
 *   tryClaim()    → on `warm`: sets `active` + claimedByTask, cancels alarm
 *                 → on `active`/`destroying`: returns false with a named `reason`
 *   alarm()       → on `warm`: sets `destroying`, updates D1, cron handles teardown
 *                 → on `active`: no-op (was claimed between schedule and fire)
 *
 * Workspace auto-deletion:
 *   scheduleWorkspaceDeletion(nodeId, workspaceId, userId) → stores pending deletion, recalculates alarm
 *   cancelWorkspaceDeletion(workspaceId) → removes pending deletion, recalculates alarm
 *   alarm() → also processes expired workspace deletions (calls VM agent, updates D1)
 *
 * Bare node-ID instances hand infrastructure destruction to the cron sweep.
 * Prefixed allocation/workspace-create instances additionally own durable direct
 * provisioning intents, isolated from this warm/deletion state machine. Their
 * bounded background calls use the same full Worker bindings and credential
 * resolution as TaskRunner provisioning.
 *
 * See: specs/021-task-chat-architecture/tasks.md (Phase 5)
 */
import type { NodeLifecycleState } from '@simple-agent-manager/shared';
import {
  DEFAULT_NODE_LIFECYCLE_ALARM_RETRY_MS,
  DEFAULT_NODE_LIFECYCLE_MAX_DESTROYING_AGE_MS,
  DEFAULT_NODE_WORKSPACE_IDLE_TIMEOUT_MS,
} from '@simple-agent-manager/shared';
import { DurableObject } from 'cloudflare:workers';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { parsePositiveInt } from '../lib/route-helpers';
import type { DirectProvisioningInput } from '../services/direct-provisioning';
import { deferAlarmWhenDisabled } from '../services/operational-kill-switch';
import { type SessionRecoverySourceTaskGuard } from '../services/session-recovery-authority';
import {
  runSessionSleepRequest,
  type SessionSleepRequest,
} from '../services/session-sleep-request';
import { boundedWarmPlacementClaimGuardSql } from '../services/warm-placement-claims';
import type { WorkspaceDeletionIdentity } from '../services/workspace-deletion';
import {
  finalizeWorkspaceEvictionInNode,
  finalizeWorkspaceStopInNode,
  type WorkspaceEvictionIdentity,
  type WorkspaceStopIdentity,
} from '../services/workspace-eviction-lifecycle';
import { ACTIVE_WORKSPACE_RESERVATION_STATUS_SQL } from '../services/workspace-reservation-usage';
import { NodeLifecycleProvisioning } from './node-lifecycle-provisioning';
import type { NodeLifecycleEnv, StoredState, WarmNodeClaimResult } from './node-lifecycle-types';
import { NodeLifecycleWarmPool } from './node-lifecycle-warm-pool';
import {
  NodeLifecycleWorkspaceDeletionQueue,
  type WorkspaceDeletionClaimResult,
  type WorkspaceDeletionMode,
} from './node-lifecycle-workspace-deletion';

export class NodeLifecycle extends DurableObject<NodeLifecycleEnv> {
  private warmPoolController?: NodeLifecycleWarmPool;
  private warmPool(): NodeLifecycleWarmPool {
    this.warmPoolController ??= new NodeLifecycleWarmPool(this.env, this.ctx, (time) =>
      this.recalculateAlarm(time)
    );
    return this.warmPoolController;
  }

  private provisioningController?: NodeLifecycleProvisioning;
  private provisioning(): NodeLifecycleProvisioning {
    return (this.provisioningController ??= new NodeLifecycleProvisioning(
      this.ctx,
      this.env as Env
    ));
  }
  /** Own the operation independently of the browser HTTP/RPC caller. */
  async sleepWorkspaceSession(input: SessionSleepRequest) {
    if (!this.ctx.id.equals((this.env as Env).NODE_LIFECYCLE.idFromName(input.nodeId)))
      throw new Error('Session sleep node identity mismatch');
    return runSessionSleepRequest(this.env as Env, this.ctx, input);
  }

  async startProvisioning(input: DirectProvisioningInput): Promise<void> {
    await this.provisioning().start(input);
  }

  async confirmUnassignedWorkspaceDeletion(identity: WorkspaceDeletionIdentity): Promise<boolean> {
    return this.provisioning().confirmUnassignedDeletion(identity);
  }

  async unassignedWorkspaceDeletionDiagnostic(): Promise<string> {
    return this.provisioning().unassignedDeletionDiagnostic();
  }

  /** Internal D1/ProjectData cleanup only; serialize duplicates before restart is released. */
  async finalizeWorkspaceEviction(identity: WorkspaceEvictionIdentity): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(() =>
      finalizeWorkspaceEvictionInNode(this.env as Env, identity)
    );
  }

  async finalizeWorkspaceStop(identity: WorkspaceStopIdentity): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(() =>
      finalizeWorkspaceStopInNode(this.env as Env, identity)
    );
  }
  async markIdle(
    nodeId: string,
    userId: string,
    warmTimeoutOverrideMs?: number | null
  ): Promise<NodeLifecycleState> {
    return this.warmPool().markIdle(nodeId, userId, warmTimeoutOverrideMs);
  }

  async markActive(): Promise<NodeLifecycleState> {
    return this.warmPool().markActive();
  }
  async tryClaim(
    taskId: string,
    sourceTaskGuard?: SessionRecoverySourceTaskGuard
  ): Promise<WarmNodeClaimResult> {
    return this.warmPool().tryClaim(taskId, sourceTaskGuard);
  }

  async releaseClaim(taskId: string): Promise<{ released: boolean; state: NodeLifecycleState }> {
    return this.warmPool().releaseClaim(taskId);
  }
  async getStatus(): Promise<NodeLifecycleState> {
    return this.warmPool().getStatus();
  }

  /**
   * Reconcile an explicit API deletion with this node's lifecycle state.
   *
   * The API removes provider resources and D1 rows synchronously. Routing that
   * terminal action through the same destroying handler clears any warm or
   * workspace-deletion alarm and emits the canonical terminal event instead of
   * leaving an orphaned Durable Object alarm behind.
   */
  async finalizeDeletion(nodeId: string, userId: string): Promise<void> {
    const previous = await this.warmPool().getStoredState();
    const state: StoredState = {
      nodeId,
      userId,
      status: 'destroying',
      warmSince: previous?.warmSince ?? null,
      claimedByTask: null,
      warmTimeoutOverrideMs: previous?.warmTimeoutOverrideMs ?? null,
      destroyingSince: previous?.destroyingSince ?? Date.now(),
    };

    await this.ctx.storage.put('state', state);
    await this.cleanupDestroyingState(nodeId, 'explicit_terminal_proof', true);
  }

  // =========================================================================
  // Workspace auto-deletion scheduling
  // =========================================================================

  /**
   * Schedule a stopped workspace for automatic deletion after the configured TTL.
   * Called when a workspace transitions to 'stopped' status.
   */
  async scheduleWorkspaceDeletion(
    nodeId: string,
    workspaceId: string,
    userId: string,
    options?: {
      retryAfterMs?: number;
      lastError?: string | null;
      expected?: WorkspaceDeletionIdentity;
      onlyIfAbsent?: boolean;
    }
  ): Promise<boolean> {
    return await this.workspaceDeletionQueue().schedule(nodeId, workspaceId, userId, options);
  }

  async scheduleStartupSleepRetry(
    nodeId: string,
    workspaceId: string,
    userId: string,
    identity: import('./node-lifecycle-workspace-deletion-support').StartupSleepRetryIdentity
  ): Promise<boolean> {
    return this.workspaceDeletionQueue().scheduleStartupSleepRetry(
      nodeId,
      workspaceId,
      userId,
      identity
    );
  }

  /**
   * Claim an immediate external delete in durable storage before its network
   * request begins. A pre-existing claimed attempt wins and prevents parallel
   * explicit/cron deletion calls.
   */
  async claimWorkspaceDeletionAttempt(
    nodeId: string,
    workspaceId: string,
    userId: string,
    expected: WorkspaceDeletionIdentity,
    mode: WorkspaceDeletionMode
  ): Promise<WorkspaceDeletionClaimResult> {
    return await this.workspaceDeletionQueue().claimAttempt(
      nodeId,
      workspaceId,
      userId,
      expected,
      mode
    );
  }

  async getWorkspaceDeletionAttemptState(
    workspaceId: string
  ): Promise<{ pending: boolean; attemptStarted: boolean }> {
    return await this.workspaceDeletionQueue().getAttemptState(workspaceId);
  }

  /** Clear durable evidence only after a caller has proof-bearing confirmation. */
  async confirmWorkspaceDeletion(workspaceId: string): Promise<void> {
    await this.workspaceDeletionQueue().confirm(workspaceId);
  }

  /**
   * Cancel a pending workspace deletion. Called when a workspace is restarted
   * before the TTL expires.
   */
  async cancelWorkspaceDeletion(workspaceId: string): Promise<boolean> {
    return await this.workspaceDeletionQueue().cancel(workspaceId);
  }

  // =========================================================================
  // Alarm handler
  // =========================================================================

  /**
   * Alarm handler. Fires when either:
   * 1. The warm timeout expires (node should be destroyed)
   * 2. A workspace deletion is due
   *
   * Processes expired workspace deletions first, then handles warm timeout.
   */
  async alarm(): Promise<void> {
    if (await deferAlarmWhenDisabled(this.env, this.ctx.storage, 'NodeLifecycle')) return;
    if (await this.provisioning().alarm()) return;

    // Workspace deletion is independent from warm-pool state. In particular,
    // long-lived conversation workspaces can sleep before markIdle() has ever
    // initialized the per-node state record.
    await this.workspaceDeletionQueue().processExpired((attempt) => this.ctx.waitUntil(attempt));

    const state = await this.warmPool().getStoredState();
    if (!state) {
      await this.recalculateAlarm(null);
      return;
    }

    if (state.status === 'destroying') {
      await this.handleDestroyingAlarm(state);
      return;
    }

    // No-op if node was claimed (active)
    if (state.status === 'active') {
      // Still recalculate alarm for any remaining pending workspace deletions
      await this.recalculateAlarm(null);
      return;
    }

    // status === 'warm' → check if warm timeout has actually expired
    if (state.warmSince) {
      const warmTimeout = state.warmTimeoutOverrideMs ?? this.warmPool().getWarmTimeoutMs();
      const warmExpiry = state.warmSince + warmTimeout;
      if (Date.now() < warmExpiry) {
        // Warm timeout hasn't expired yet — alarm fired for workspace deletion only
        await this.recalculateAlarm(warmExpiry);
        return;
      }
    }

    await this.ctx.blockConcurrencyWhile(async () => {
      // Re-read after acquiring the input gate: a claim may have won during D1 I/O.
      const current = await this.warmPool().getStoredState();
      if (!current || current.status !== 'warm') return;
      await this.handoffIdleNode(current);
    });
  }

  private async handleDestroyingAlarm(state: StoredState): Promise<void> {
    const now = Date.now();
    const destroyingSince = state.destroyingSince ?? state.warmSince ?? now;
    if (state.destroyingSince === undefined) {
      state.destroyingSince = destroyingSince;
      await this.ctx.storage.put('state', state);
    }

    if (now - destroyingSince >= this.getMaxDestroyingAgeMs()) {
      await this.cleanupDestroyingState(state.nodeId, 'max_destroying_age', false);
      return;
    }

    try {
      const node = await this.env.DATABASE.prepare('SELECT status FROM nodes WHERE id = ?')
        .bind(state.nodeId)
        .first<{ status: string }>();

      if (!node) {
        await this.cleanupDestroyingState(state.nodeId, 'node_absent', false);
        return;
      }

      if (node.status === 'stopped' || node.status === 'deleted') {
        await this.cleanupDestroyingState(state.nodeId, `node_${node.status}`, false);
        return;
      }

      // Legacy destroying records also need the final occupancy fence.
      await this.ctx.blockConcurrencyWhile(async () => {
        const current = await this.warmPool().getStoredState();
        if (current?.status === 'destroying') await this.handoffIdleNode(current);
      });
      return;
    } catch (err) {
      log.error('node_lifecycle.destroying_d1_retry_failed', {
        nodeId: state.nodeId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    await this.recalculateAlarm(now + DEFAULT_NODE_LIFECYCLE_ALARM_RETRY_MS);
  }

  /** Atomic with workspace reservation, which only admits onto running nodes. */
  private async handoffIdleNode(state: StoredState): Promise<void> {
    const now = Date.now();
    const claimWindowMs = parsePositiveInt(
      this.env.NODE_WORKSPACE_IDLE_TIMEOUT_MS ?? this.env.NODE_ORPHAN_IDLE_TIMEOUT_MS,
      DEFAULT_NODE_WORKSPACE_IDLE_TIMEOUT_MS
    );
    try {
      const result = await this.env.DATABASE.prepare(
        `UPDATE nodes SET status = 'stopped', warm_since = NULL,
            health_status = 'stale', updated_at = ?
          WHERE id = ? AND user_id = ? AND status = 'running' AND node_class != 'user-owned'
            AND node_role = 'workspace'
            AND NOT EXISTS (
              SELECT 1 FROM workspaces
              WHERE node_id = nodes.id
                AND status IN (${ACTIVE_WORKSPACE_RESERVATION_STATUS_SQL})
            )
            ${boundedWarmPlacementClaimGuardSql('nodes.id')}`
      )
        .bind(
          new Date(now).toISOString(),
          state.nodeId,
          state.userId,
          new Date(now - claimWindowMs).toISOString()
        )
        .run();
      if ((result.meta.changes ?? 0) === 0) {
        const node = await this.env.DATABASE.prepare('SELECT status FROM nodes WHERE id = ?')
          .bind(state.nodeId)
          .first<{ status: string }>();
        if (!node || node.status === 'stopped' || node.status === 'deleted') {
          await this.cleanupDestroyingState(
            state.nodeId,
            node ? `node_${node.status}` : 'node_absent',
            false
          );
          return;
        }
        // A live reservation/claim or changed lifecycle won. Retire the stale
        // warm timer; workspace cleanup will arm a fresh timer when truly idle.
        state.status = 'active';
        state.warmSince = null;
        delete state.destroyingSince;
        await this.ctx.storage.put('state', state);
        await this.warmPool().updateD1WarmSince(state.nodeId, null);
        await this.recalculateAlarm(null);
        log.info('node_lifecycle.warm_handoff_preserved', { nodeId: state.nodeId });
        await this.warmPool().recordDecision(
          state.nodeId,
          'warm_handoff_preserved',
          'reservation_or_claim_won',
          {
            nodeStatus: node.status,
          }
        );
        return;
      }
      state.status = 'destroying';
      state.destroyingSince ??= now;
      await this.ctx.storage.put('state', state);
      log.info('node_lifecycle.alarm.warm_to_destroying', {
        nodeId: state.nodeId,
        userId: state.userId,
        warmSince: state.warmSince ? new Date(state.warmSince).toISOString() : null,
      });
      await this.warmPool().recordDecision(
        state.nodeId,
        'warm_expired_destroying',
        'warm_timeout_elapsed',
        {
          warmSince: state.warmSince ? new Date(state.warmSince).toISOString() : null,
        }
      );
    } catch (err) {
      log.error('node_lifecycle.alarm.d1_update_failed', {
        nodeId: state.nodeId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await this.recalculateAlarm(now + DEFAULT_NODE_LIFECYCLE_ALARM_RETRY_MS);
  }

  private async cleanupDestroyingState(
    nodeId: string,
    reason: string,
    terminalProof: boolean
  ): Promise<void> {
    await this.warmPool().recordDecision(
      nodeId,
      terminalProof ? 'deletion_finalized' : 'destroying_state_retired',
      reason
    );
    if (terminalProof) {
      log.info('node_lifecycle.destroying_terminal', { nodeId, reason });
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return;
    }

    // D1 lifecycle labels and row absence only retire the warm-node handoff;
    // they do not prove that every workspace runtime is gone. Keep durable
    // deletion claims (including detached in-flight attempts) and their next
    // alarm until VM/provider proof confirms them or they enter dead letter.
    log.info('node_lifecycle.destroying_state_retired', {
      nodeId,
      reason,
      workspaceDeletionsPreserved: true,
    });
    await this.ctx.storage.delete('state');
    await this.recalculateAlarm(null);
  }

  private getMaxDestroyingAgeMs(): number {
    const parsed = Number.parseInt(this.env.NODE_LIFECYCLE_MAX_DESTROYING_AGE_MS ?? '', 10);
    return Number.isFinite(parsed) && parsed > 0
      ? parsed
      : DEFAULT_NODE_LIFECYCLE_MAX_DESTROYING_AGE_MS;
  }

  /**
   * Recalculate and set the alarm to the earliest time needed:
   * either the warm timeout expiry or the earliest pending workspace deletion.
   *
   * @param warmAlarmTime - The warm timeout expiry time, or null if not applicable
   */
  private async recalculateAlarm(warmAlarmTime: number | null): Promise<void> {
    await this.workspaceDeletionQueue().recalculateAlarm(warmAlarmTime);
  }

  private workspaceDeletionQueue(): NodeLifecycleWorkspaceDeletionQueue {
    return new NodeLifecycleWorkspaceDeletionQueue(
      this.env,
      this.ctx.storage,
      () => this.warmPool().getWarmAlarmTime(),
      async () => (await this.warmPool().getStoredState())?.nodeId
    );
  }
}
