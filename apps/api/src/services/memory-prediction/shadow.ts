/**
 * Shadow mode for memory prediction: when a VM task is dispatched, record what each predictor
 * would have said and change nothing. `TaskRunner.start()` runs this in `waitUntil` after the
 * dispatch is committed, so it can neither delay nor alter the request, reservation or placement.
 *
 * Cost per dispatch: one D1 batch of two indexed reads (at most `memoryPredictionHistoryTasks`
 * tasks plus their resource summaries) and one insert. Every failure ends here as a log line.
 *
 * Instant tasks do not come through here: they reserve no memory and are not placed on a VM.
 */
import { TASK_TERMINAL_STATUSES } from '@simple-agent-manager/shared';

import type { StartTaskInput } from '../../durable-objects/task-runner';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { resolveAdminSetting } from '../admin-settings-resolution';
import { withDeadline } from '../fetch-timeout';
import { resolveOperationsTelemetrySetting } from '../operations-telemetry-settings';
import {
  MEMORY_PREDICTORS,
  type MemoryPrediction,
  type MemoryPredictionInput,
  type MemoryPredictor,
} from './predictors';

export const DEFAULT_MEMORY_PREDICTION_PURGE_BATCH = 1_000;

const FINISHED = TASK_TERMINAL_STATUSES.map((status) => `'${status}'`).join(', ');

/**
 * The window is cut before unfinished tasks are dropped, so a project full of drafts cannot turn
 * this into an unbounded scan. CROSS JOIN fixes the order: recent tasks first, then their
 * summaries by task id. The peak is the largest across all of a task's workspaces.
 */
export const RECENT_PEAKS_SQL = `
  SELECT recent.parent_task_id IS NOT NULL AS is_subtask,
         MAX(summary.memory_working_set_peak_bytes) AS peak_bytes
    FROM (SELECT id, parent_task_id, status FROM tasks
           WHERE project_id = ? ORDER BY created_at DESC LIMIT ?) AS recent
   CROSS JOIN workspace_resource_summaries AS summary ON summary.task_id = recent.id
   WHERE recent.status IN (${FINISHED}) AND summary.memory_working_set_peak_bytes IS NOT NULL
   GROUP BY recent.id`;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A woken task was already predicted when it was dispatched. */
function isWake(input: StartTaskInput): boolean {
  return Boolean(input.config.recoveryAttemptId || input.config.resumeSnapshotChatSessionId);
}

function assertDistribution({ distribution }: MemoryPrediction): void {
  const valid = distribution.every((p) => Number.isFinite(p) && p >= 0 && p <= 1);
  const sum = distribution.reduce((total, p) => total + p, 0);
  if (!valid || Math.abs(sum - 1) > 1e-6) throw new Error('Prediction is not a distribution');
}

async function readPredictionInput(
  env: Env,
  input: StartTaskInput
): Promise<MemoryPredictionInput> {
  const historyTasks = await resolveOperationsTelemetrySetting(env, 'memoryPredictionHistoryTasks');
  const [taskResult, peaksResult] = await env.DATABASE.batch<Record<string, unknown>>([
    env.DATABASE.prepare('SELECT parent_task_id FROM tasks WHERE id = ? AND project_id = ?').bind(
      input.taskId,
      input.projectId
    ),
    env.DATABASE.prepare(RECENT_PEAKS_SQL).bind(input.projectId, historyTasks),
  ]);
  const task = taskResult?.results[0];
  if (!task) throw new Error('Task row not found');
  return {
    title: input.config.taskTitle,
    prompt: input.config.taskDescription ?? '',
    isSubtask: task.parent_task_id !== null,
    recentPeaks: (peaksResult?.results ?? []).map((row) => ({
      peakBytes: Number(row.peak_bytes),
      isSubtask: row.is_subtask === 1,
    })),
  };
}

async function predictAndStore(
  env: Env,
  input: StartTaskInput,
  predictors: readonly MemoryPredictor[],
  signal: AbortSignal
): Promise<void> {
  const facts = await readPredictionInput(env, input);
  const reservation = input.config.resolvedReservation ?? null;
  const createdAt = Date.now();
  const rows: unknown[][] = [];
  for (const predictor of predictors) {
    try {
      const prediction = await predictor.predict(facts);
      if (!prediction) continue;
      assertDistribution(prediction);
      rows.push([
        input.taskId,
        predictor.id,
        ...prediction.distribution,
        prediction.sampleCount,
        facts.isSubtask ? 1 : 0,
        reservation?.memoryMb ?? null,
        reservation?.source ?? null,
        createdAt,
      ]);
    } catch (error) {
      log.warn('memory_prediction.predictor_failed', {
        taskId: input.taskId,
        projectId: input.projectId,
        predictor: predictor.id,
        error: errorMessage(error),
      });
    }
  }
  const [firstRow] = rows;
  if (!firstRow) return;
  // Past the deadline the failure is already logged; do not write after it.
  signal.throwIfAborted();
  const placeholders = `(${firstRow.map(() => '?').join(', ')})`;
  await env.DATABASE.prepare(
    `INSERT INTO task_memory_predictions
       (task_id, predictor, p_up_to_1gb, p_1_to_2gb, p_2_to_4gb, p_4_to_8gb, p_over_8gb,
        sample_count, is_subtask, requested_memory_mb, requested_memory_source, created_at)
     VALUES ${rows.map(() => placeholders).join(', ')}
     ON CONFLICT (task_id, predictor) DO NOTHING`
  )
    .bind(...rows.flat())
    .run();
}

/** Never throws. No row and one log line is the whole effect of a failure. */
export async function recordShadowMemoryPredictions(
  env: Env,
  input: StartTaskInput,
  predictors: readonly MemoryPredictor[] = MEMORY_PREDICTORS
): Promise<void> {
  if (isWake(input)) return;
  try {
    if ((await resolveAdminSetting(env, 'operations.memoryPredictionShadowEnabled')) !== true)
      return;
    const timeoutMs = await resolveOperationsTelemetrySetting(env, 'memoryPredictionTimeoutMs');
    await withDeadline((signal) => predictAndStore(env, input, predictors, signal), timeoutMs);
  } catch (error) {
    log.warn('memory_prediction.shadow_failed', {
      taskId: input.taskId,
      projectId: input.projectId,
      error: errorMessage(error),
    });
  }
}

/** Deletes one bounded batch of rows older than the retention window. */
export async function purgeMemoryPredictions(
  db: D1Database,
  retentionDays: number,
  now: Date = new Date(),
  batchLimit: number = DEFAULT_MEMORY_PREDICTION_PURGE_BATCH
): Promise<number> {
  const result = await db
    .prepare(
      `DELETE FROM task_memory_predictions
        WHERE rowid IN (
          SELECT rowid FROM task_memory_predictions WHERE created_at < ? ORDER BY created_at LIMIT ?
        )`
    )
    .bind(now.getTime() - retentionDays * 24 * 60 * 60 * 1000, batchLimit)
    .run();
  return result.meta.changes ?? 0;
}
