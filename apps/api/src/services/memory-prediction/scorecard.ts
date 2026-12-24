/**
 * How the shadow memory predictions (`shadow.ts`) compare with what tasks really used. The actual
 * is the largest working-set peak across all of a task's workspaces, and only finished tasks are
 * scored, because a running task can still grow.
 */
import { TERMINAL_TASK_STATUS_SQL } from '../platform-feedback-incidents/constants';
import { MEMORY_BUCKET_UPPER_BYTES } from './predictors';

export const DEFAULT_MEMORY_SCORECARD_DAYS = 30;
export const MAX_MEMORY_SCORECARD_DAYS = 365;
export const DEFAULT_MEMORY_SCORECARD_CONFIDENCE = 0.8;

const DAY_MS = 24 * 60 * 60 * 1000;
const [UP_TO_1, UP_TO_2, UP_TO_4, UP_TO_8] = MEMORY_BUCKET_UPPER_BYTES;
/** Adding probabilities can land a hair under the exact sum: 5.5/7.5 + 0.5/7.5 < 0.8. */
const ROUNDING_TOLERANCE = 1e-9;
/** Request in GB for each bucket: its upper bound, and 12 for "over 8" as in the offline test. */
const REQUEST_GB = 'CASE fit WHEN 0 THEN 1 WHEN 1 THEN 2 WHEN 2 THEN 4 WHEN 3 THEN 8 ELSE 12 END';

export interface MemoryRequestOutcome {
  /** Share of tasks whose peak was above the request. */
  underRequestedRate: number | null;
  meanRequestGb: number | null;
}

export interface MemoryPredictorScore {
  predictor: string;
  /** Tasks this predictor made a prediction for in the window. */
  predictions: number;
  /** Of those, finished tasks with a measured peak. Every other field covers only these. */
  scored: number;
  meanPeakGb: number | null;
  /** Share of tasks whose peak fell in the predictor's most likely bucket. */
  topBucketAccuracy: number | null;
  /** Mean squared error over the five buckets: 0 is perfect, 0.8 is an even guess, 2 is worst. */
  brierScore: number | null;
  /** If SAM had requested the smallest bucket the predictor was `confidence` sure of. */
  predictedRequest: MemoryRequestOutcome;
  /** What SAM requested for the same tasks; null when none of them recorded a reservation. */
  actualRequest: MemoryRequestOutcome;
}

export interface MemoryPredictionScorecard {
  from: string;
  to: string;
  days: number;
  confidence: number;
  predictors: MemoryPredictorScore[];
}

/** MATERIALIZED, so each row's peak is looked up once and not at every use of `peak`. */
export const MEMORY_SCORECARD_SQL = `
  WITH measured AS MATERIALIZED (
    SELECT prediction.*, ? - ${ROUNDING_TOLERANCE} AS confidence,
           CASE WHEN task.status IN (${TERMINAL_TASK_STATUS_SQL}) THEN
             (SELECT MAX(summary.memory_working_set_peak_bytes)
                FROM workspace_resource_summaries AS summary
               WHERE summary.task_id = prediction.task_id)
           END AS peak
      FROM task_memory_predictions AS prediction
      JOIN tasks AS task ON task.id = prediction.task_id
     WHERE prediction.created_at >= ? AND prediction.created_at < ?
  ), labelled AS (
    SELECT *,
           CASE WHEN peak <= ${UP_TO_1} THEN 0 WHEN peak <= ${UP_TO_2} THEN 1
                WHEN peak <= ${UP_TO_4} THEN 2 WHEN peak <= ${UP_TO_8} THEN 3
                WHEN peak IS NOT NULL THEN 4 END AS actual,
           CASE MAX(p_up_to_1gb, p_1_to_2gb, p_2_to_4gb, p_4_to_8gb, p_over_8gb)
             WHEN p_up_to_1gb THEN 0 WHEN p_1_to_2gb THEN 1 WHEN p_2_to_4gb THEN 2
             WHEN p_4_to_8gb THEN 3 ELSE 4 END AS top,
           CASE WHEN p_up_to_1gb >= confidence THEN 0
                WHEN p_up_to_1gb + p_1_to_2gb >= confidence THEN 1
                WHEN p_up_to_1gb + p_1_to_2gb + p_2_to_4gb >= confidence THEN 2
                WHEN p_up_to_1gb + p_1_to_2gb + p_2_to_4gb + p_4_to_8gb >= confidence THEN 3
                ELSE 4 END AS fit
      FROM measured
  )
  SELECT predictor,
         COUNT(*) AS predictions,
         COUNT(actual) AS scored,
         AVG(peak) / ${UP_TO_1}.0 AS mean_peak_gb,
         AVG(CASE WHEN actual IS NOT NULL THEN top = actual END) AS top_accuracy,
         AVG(CASE WHEN actual IS NOT NULL THEN
           (p_up_to_1gb - (actual = 0)) * (p_up_to_1gb - (actual = 0))
           + (p_1_to_2gb - (actual = 1)) * (p_1_to_2gb - (actual = 1))
           + (p_2_to_4gb - (actual = 2)) * (p_2_to_4gb - (actual = 2))
           + (p_4_to_8gb - (actual = 3)) * (p_4_to_8gb - (actual = 3))
           + (p_over_8gb - (actual = 4)) * (p_over_8gb - (actual = 4)) END) AS brier,
         AVG(CASE WHEN actual IS NOT NULL THEN peak > (${REQUEST_GB}) * ${UP_TO_1}.0 END) AS predicted_under,
         AVG(CASE WHEN actual IS NOT NULL THEN ${REQUEST_GB} END) AS predicted_gb,
         AVG(CASE WHEN actual IS NOT NULL THEN peak > requested_memory_mb * 1048576.0 END) AS actual_under,
         AVG(CASE WHEN actual IS NOT NULL THEN requested_memory_mb END) / 1024.0 AS actual_gb
    FROM labelled
   GROUP BY predictor
   ORDER BY predictor`;

function metric(value: unknown): number | null {
  return typeof value === 'number' ? Math.round(value * 10_000) / 10_000 : null;
}

export async function readMemoryPredictionScorecard(
  db: D1Database,
  options: { days: number; confidence: number },
  now: Date = new Date()
): Promise<MemoryPredictionScorecard> {
  const to = now.getTime();
  const from = to - options.days * DAY_MS;
  const { results } = await db
    .prepare(MEMORY_SCORECARD_SQL)
    .bind(options.confidence, from, to)
    .all<Record<string, unknown>>();
  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    ...options,
    predictors: results.map((row) => ({
      predictor: String(row.predictor),
      predictions: Number(row.predictions),
      scored: Number(row.scored),
      meanPeakGb: metric(row.mean_peak_gb),
      topBucketAccuracy: metric(row.top_accuracy),
      brierScore: metric(row.brier),
      predictedRequest: {
        underRequestedRate: metric(row.predicted_under),
        meanRequestGb: metric(row.predicted_gb),
      },
      actualRequest: {
        underRequestedRate: metric(row.actual_under),
        meanRequestGb: metric(row.actual_gb),
      },
    })),
  };
}
