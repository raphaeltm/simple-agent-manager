/**
 * Memory predictors that run in shadow mode (`shadow.ts`). Each one answers "how much memory will
 * this task's workspace peak at?" as a probability per bucket, never as a single number: a request
 * is not a peak, and a policy such as "80% sure it fits" needs the whole distribution.
 *
 * An id names one exact behaviour, because stored rows are compared across months. Change a
 * predictor's behaviour by adding a new id (`rules-v2`), not by editing an existing one.
 */
const GB = 1024 ** 3;

/** Upper bounds of the first four buckets, each inclusive; the fifth bucket has none. */
export const MEMORY_BUCKET_UPPER_BYTES = [GB, 2 * GB, 4 * GB, 8 * GB] as const;

/** Probability that the peak is up to 1, 1-2, 2-4, 4-8 and over 8 GB. Sums to 1. */
export type MemoryDistribution = readonly [number, number, number, number, number];

export interface FinishedTaskPeak {
  peakBytes: number;
  isSubtask: boolean;
}

export interface MemoryPredictionInput {
  title: string;
  prompt: string;
  isSubtask: boolean;
  /** The project's recent finished tasks that have a measured peak. */
  recentPeaks: readonly FinishedTaskPeak[];
}

export interface MemoryPrediction {
  distribution: MemoryDistribution;
  /** Finished tasks this prediction is based on; null when the predictor uses none. */
  sampleCount: number | null;
}

export interface MemoryPredictor {
  id: string;
  /** Null means "no prediction for this task". May be async, for a model loaded from storage. */
  predict(input: MemoryPredictionInput): MemoryPrediction | null | Promise<MemoryPrediction | null>;
}

export function memoryBucketIndex(peakBytes: number): number {
  const index = MEMORY_BUCKET_UPPER_BYTES.findIndex((upper) => peakBytes <= upper);
  return index === -1 ? MEMORY_BUCKET_UPPER_BYTES.length : index;
}

// The hand rules measured offline (light words 2 GB, subtask or heavy words 8 GB, else 4 GB), kept
// word for word so live results compare with that measurement. That includes a quirk: `\b` before
// "/do" only matches after a letter or digit, so " /do" on its own is not a heavy word.
const LIGHT_WORDS =
  /\b(read[- ]only|triage|should we|what do you think|explain|remind me|review only|investigate|status)\b/i;
const HEAVY_WORDS =
  /\b(implement|build|test suite|playwright|e2e|deploy|staging|docker|compose|migration|\/do)\b/i;

/**
 * 0.8 on the bucket the rule picks and the rest spread evenly, so "80% sure it fits" lands on
 * exactly the size the rule would have asked for.
 */
const RULE_LIGHT: MemoryDistribution = [0.05, 0.8, 0.05, 0.05, 0.05];
const RULE_MEDIUM: MemoryDistribution = [0.05, 0.05, 0.8, 0.05, 0.05];
const RULE_HEAVY: MemoryDistribution = [0.05, 0.05, 0.05, 0.8, 0.05];

export const rulesV1: MemoryPredictor = {
  id: 'rules-v1',
  predict({ title, prompt, isSubtask }) {
    const text = `${title} ${prompt}`;
    const heavy = HEAVY_WORDS.test(text);
    let distribution = RULE_MEDIUM;
    if (!heavy && LIGHT_WORDS.test(text)) distribution = RULE_LIGHT;
    else if (heavy || isSubtask) distribution = RULE_HEAVY;
    return { distribution, sampleCount: null };
  },
};

/**
 * The history `project-history-v1` learns from: up to 300 finished tasks among the project's 2,000
 * newest. The outer cut bounds the read, because ideas are task rows too and a project may hold
 * thousands of unfinished ones. Part of what v1 is, like the rules' word lists, so not a setting.
 */
export const HISTORY_V1_FINISHED_TASKS = 300;
export const HISTORY_V1_NEWEST_TASKS = 2_000;
/** Below this many finished tasks of the same kind, the project's whole mix is the better guess. */
const HISTORY_V1_MIN_SAME_KIND = 10;
/** Added to every bucket's count, so a size the project has not used yet is unlikely, not impossible. */
const HISTORY_V1_PRIOR_COUNT = 0.5;

export const projectHistoryV1: MemoryPredictor = {
  id: 'project-history-v1',
  predict({ isSubtask, recentPeaks }) {
    if (recentPeaks.length === 0) return null;
    const sameKind = recentPeaks.filter((task) => task.isSubtask === isSubtask);
    const sample = sameKind.length >= HISTORY_V1_MIN_SAME_KIND ? sameKind : recentPeaks;
    const total = sample.length + 5 * HISTORY_V1_PRIOR_COUNT;
    const share = (bucket: number) =>
      (sample.filter((task) => memoryBucketIndex(task.peakBytes) === bucket).length +
        HISTORY_V1_PRIOR_COUNT) /
      total;
    return {
      distribution: [share(0), share(1), share(2), share(3), share(4)],
      sampleCount: sample.length,
    };
  },
};

// A trained text model is the planned third predictor; its weights must never be in this
// repository: tasks/backlog/2026-12-24-memory-prediction-trained-text-model.md.
export const MEMORY_PREDICTORS: readonly MemoryPredictor[] = [rulesV1, projectHistoryV1];
