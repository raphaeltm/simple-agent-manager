import type { NodeLifecycleState, NodeLifecycleStatus } from '@simple-agent-manager/shared';

import type { NodeLifecycleDeletionEnv } from './node-lifecycle-workspace-deletion';

export type NodeLifecycleEnv = NodeLifecycleDeletionEnv & {
  KV: KVNamespace;
  NODE_WARM_TIMEOUT_MS?: string;
  NODE_WORKSPACE_IDLE_TIMEOUT_MS?: string;
  NODE_ORPHAN_IDLE_TIMEOUT_MS?: string;
  NODE_LIFECYCLE_MAX_DESTROYING_AGE_MS?: string;
  DO_ALARMS_ENABLED_KV_KEY?: string;
  CONTROL_LOOP_KILL_SWITCH_CACHE_MS?: string;
  CONTROL_LOOP_DISABLED_ALARM_RETRY_MS?: string;
};

export interface StoredState {
  nodeId: string;
  userId: string;
  status: NodeLifecycleStatus;
  warmSince: number | null;
  claimedByTask: string | null;
  /** Per-project warm timeout override (ms). Null = use platform default. */
  warmTimeoutOverrideMs?: number | null;
  /** First transition into destroying, used to bound this nudge-only alarm chain. */
  destroyingSince?: number;
}

/**
 * Why a warm claim was refused, one value per refusal branch of `tryClaim`, so refusals can be
 * aggregated from `node_lifecycle_decisions` (`claim_refused`). The first four come from the DO's
 * own state; the rest explain a refused claim write (`explainWarmNodeClaimRefusal`).
 */
export type WarmNodeClaimRefusalReason =
  | 'no_lifecycle_state'
  | 'node_active'
  | 'node_destroying'
  | 'claimed_by_other_task'
  | 'source_task_revoked'
  | 'task_missing'
  | 'task_terminal'
  | 'node_not_running'
  | 'incumbent_claim'
  | 'recovery_guard_unmet'
  | 'claim_write_refused';

/**
 * Why the TaskRunner passed over a warm node without NodeLifecycle refusing it: a filter before
 * `tryClaim`, a check after it, or a failed call. Recorded with source `task_runner`.
 */
export type TaskRunnerWarmRefusalReason =
  | 'not_authoritative'
  | 'agent_version_incompatible'
  | 'docker_mode_refused'
  | 'insufficient_resources'
  | 'selection_unresolved'
  | 'startup_backlog'
  | 'past_lifetime_cutoff'
  | 'persisted_claim_node_gone'
  | 'node_no_longer_warm'
  | 'no_capacity_after_claim'
  | 'claim_threw'
  | 'claim_refused_unnamed';

export interface WarmNodeClaimResult {
  claimed: boolean;
  state: NodeLifecycleState;
  /** Set on every refusal. */
  reason?: WarmNodeClaimRefusalReason;
}
