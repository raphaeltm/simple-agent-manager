/**
 * Every operation a stored lifecycle phase timing can name (`lifecycle_phase_timings.operation`).
 * Written by `recordLifecycleTimings` (VM agent: provision, workspace, github_cli, sleep, checkpoint,
 * wake) and
 * `recordRunnerPhase` (TaskRunner: runner_start, runner_wake) and `recordTaskRunnerPlacementProbe`
 * (TaskRunner: runner_placement, phase d1_round_trip = median trivial D1 round trip in ms) in
 * apps/api; read by
 * `phaseDurationStats` in packages/operations. Runner rows never share a phase name with VM rows.
 */
export const LIFECYCLE_PHASE_OPERATIONS = [
  'provision',
  'workspace',
  // The GitHub CLI install the VM agent runs in the background after workspace setup (phase
  // gh_cli). Before 2026-12-27 it was a phase of `workspace`, on the agent's critical path.
  'github_cli',
  'sleep',
  // A background snapshot that is not a sleep (idle or operator checkpoint). VM agents before
  // 2026-12-10 recorded these as `sleep`.
  'checkpoint',
  'wake',
  'runner_start',
  'runner_wake',
  'runner_placement',
] as const;
export type LifecyclePhaseOperation = (typeof LIFECYCLE_PHASE_OPERATIONS)[number];

/** Operations stored with a project: `provision` rows are node-level and never project-scoped. */
export const PROJECT_LIFECYCLE_PHASE_OPERATIONS = [
  'workspace',
  'github_cli',
  'sleep',
  'checkpoint',
  'wake',
  'runner_start',
  'runner_wake',
  'runner_placement',
] as const satisfies readonly LifecyclePhaseOperation[];
