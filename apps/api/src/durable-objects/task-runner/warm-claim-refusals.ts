/** Recording why the TaskRunner did not take a warm node (`claim_refused` decisions). */
import { log } from '../../lib/logger';
import { recordNodeLifecycleDecision } from '../../services/node-lifecycle-decisions';
import { resolveOperationsTelemetrySetting } from '../../services/operations-telemetry-settings';
import type {
  TaskRunnerWarmRefusalReason,
  WarmNodeClaimRefusalReason,
} from '../node-lifecycle-types';
import type { TaskRunnerContext, TaskRunnerState } from './types';

/**
 * Why this TaskRunner did not take a warm node. NodeLifecycle refusals carry the DO's own reason
 * (`WarmNodeClaimRefusalReason`); the rest are decided here.
 */
export type WarmClaimRefusal = {
  reason: WarmNodeClaimRefusalReason | TaskRunnerWarmRefusalReason;
  recorded: boolean;
};
export type WarmClaimOutcome = { claimed: true } | ({ claimed: false } & WarmClaimRefusal);

/**
 * Log every refused warm candidate and record it as a `claim_refused` decision, so refusals can
 * be counted per reason later. NodeLifecycle already recorded the refusals it decided itself
 * (`recorded`), except `no_lifecycle_state`, where it has no node id to record against.
 */
export async function noteWarmClaimRefused(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  nodeId: string,
  outcome: WarmClaimRefusal,
  detail: Record<string, string | null> = {}
): Promise<void> {
  log.warn('task_runner_do.warm_node_claim_refused', {
    taskId: state.taskId,
    nodeId,
    reason: outcome.reason,
    ...detail,
  });
  if (outcome.recorded) return;
  // A waiting task re-runs selection on every admission retry; one row per node and reason in
  // the dedupe window says why, and the log line above keeps the per-task count.
  await recordNodeLifecycleDecision(rc.env.DATABASE, {
    nodeId,
    source: 'task_runner',
    decision: 'claim_refused',
    reason: outcome.reason,
    detail: { taskId: state.taskId, ...detail },
    dedupeWindowMs: await resolveOperationsTelemetrySetting(rc.env, 'nodeDecisionDedupeWindowMs'),
  });
}
