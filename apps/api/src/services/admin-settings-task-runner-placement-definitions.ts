import {
  type AdminSettingDefinition,
  choiceDefinition,
  integerDefinition,
} from './admin-setting-definitions';

/**
 * Durable Object location hints Cloudflare accepts (`DurableObjectLocationHint`). A D1 region
 * (`WNAM`, `ENAM`, `WEUR`, `EEUR`, `APAC`, `OC`) lowercases to one of these.
 */
export const DURABLE_OBJECT_LOCATION_HINTS = [
  'wnam',
  'enam',
  'sam',
  'weur',
  'eeur',
  'apac',
  'apac-ne',
  'apac-se',
  'oc',
  'afr',
  'me',
] as const satisfies readonly DurableObjectLocationHint[];

export const TASK_RUNNER_LOCATION_HINT_CHOICES = [
  'auto',
  'none',
  ...DURABLE_OBJECT_LOCATION_HINTS,
] as const;

export const TASK_RUNNER_PLACEMENT_DEFAULTS = {
  locationHint: 'auto',
  primaryRegionCacheMinutes: 60,
  placementProbeSamples: 3,
  placementProbeTimeoutMs: 2_000,
} as const;

export type TaskRunnerPlacementSettingName =
  `taskRunner.${keyof typeof TASK_RUNNER_PLACEMENT_DEFAULTS}`;

export const TASK_RUNNER_PLACEMENT_SETTINGS: readonly AdminSettingDefinition[] = [
  choiceDefinition(
    'taskRunner.locationHint',
    TASK_RUNNER_PLACEMENT_DEFAULTS.locationHint,
    TASK_RUNNER_LOCATION_HINT_CHOICES,
    'Operations',
    'Where new task runners are created. auto places each one in the region of the main database, which every start step reads and writes; none lets Cloudflare place it near the caller; a region code forces that region. Applies only to tasks started after the change.'
  ),
  integerDefinition(
    'taskRunner.primaryRegionCacheMinutes',
    TASK_RUNNER_PLACEMENT_DEFAULTS.primaryRegionCacheMinutes,
    'Operations',
    'Minutes each API server remembers the main database region it looked up for auto placement. Each lookup is one database query.',
    { min: 1, max: 1_440 }
  ),
  integerDefinition(
    'taskRunner.placementProbeSamples',
    TASK_RUNNER_PLACEMENT_DEFAULTS.placementProbeSamples,
    'Operations',
    'Trivial database queries a task runner times when it starts or wakes, to record where it runs and what one database round trip costs. Runs in the background. 0 turns the measurement off.',
    { min: 0, max: 10 }
  ),
  integerDefinition(
    'taskRunner.placementProbeTimeoutMs',
    TASK_RUNNER_PLACEMENT_DEFAULTS.placementProbeTimeoutMs,
    'Operations',
    'Milliseconds a start waits for the main database region lookup before giving no location hint, and the start measurement waits to learn which Cloudflare location the task runner runs in.',
    { min: 100, max: 30_000 }
  ),
];
