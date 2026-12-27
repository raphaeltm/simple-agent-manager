/**
 * Where a TaskRunner actually runs and what one D1 round trip costs from there.
 *
 * Every start step waits on the D1 primary, so the wall time of a trivial query from inside the
 * object is the per-trip cost the start path pays. This records it next to the object's colo,
 * the colo of the Worker request that created it and the location hint it was created with, so
 * placement can be judged from data (`services/task-runner-placement.ts`).
 *
 * Runs through `ctx.waitUntil` after the start committed; it never throws and never touches
 * runner state. Output: one `task_runner.placement_probe` log line (colos and samples) and one
 * `lifecycle_phase_timings` row (operation `runner_placement`, phase `d1_round_trip`, the median
 * round trip in ms), aggregatable in SQL.
 */
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { storeLifecyclePhaseTimings } from '../../services/lifecycle-timings';
import type { StartTaskInput } from './types';

const TRACE_COLO = /^colo=([A-Z0-9]{3,4})$/m;

/** The colo this isolate's outbound requests leave from, read from a Cloudflare trace. */
async function readObjectColo(baseDomain: string, timeoutMs: number): Promise<string | null> {
  try {
    // eslint-disable-next-line sam/no-unguarded-outbound-fetch -- SAM's own API host, derived from BASE_DOMAIN
    const response = await fetch(`https://api.${baseDomain}/cdn-cgi/trace`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    return TRACE_COLO.exec(await response.text())?.[1] ?? null;
  } catch {
    return null;
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : Math.round(((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2);
}

export async function recordTaskRunnerPlacementProbe(
  env: Env,
  input: StartTaskInput
): Promise<void> {
  const placement = input.placement;
  // Same rule as `recordRunnerPhase`: a runner restoring a slept chat is a wake.
  const operation = input.config.resumeSnapshotChatSessionId ? 'wake' : 'start';
  const samples = placement?.probeSamples ?? 0;
  if (!placement || samples <= 0) return;
  try {
    const coloPromise = readObjectColo(env.BASE_DOMAIN, placement.probeTimeoutMs);
    const roundTripsMs: number[] = [];
    let d1Region: string | null = null;
    let d1Colo: string | null = null;
    let d1Primary: boolean | null = null;
    let sqlMs: number | null = null;
    // Serial on purpose: each sample is one round trip, the unit the start path pays.
    for (let i = 0; i < samples; i++) {
      const startedAt = performance.now();
      const result = await env.DATABASE.prepare('SELECT 1 AS one').run();
      roundTripsMs.push(Math.round(performance.now() - startedAt));
      d1Region = result.meta.served_by_region ?? d1Region;
      d1Colo = result.meta.served_by_colo ?? d1Colo;
      d1Primary = result.meta.served_by_primary ?? d1Primary;
      sqlMs = result.meta.timings?.sql_duration_ms ?? sqlMs;
    }
    const objectColo = await coloPromise;
    const medianMs = median(roundTripsMs);
    log.info('task_runner.placement_probe', {
      taskId: input.taskId,
      projectId: input.projectId,
      operation,
      objectColo,
      callerColo: placement.callerColo,
      locationHint: placement.locationHint,
      hintSource: placement.hintSource,
      d1Region,
      d1Colo,
      d1Primary,
      sqlMs,
      roundTripsMs,
      medianMs,
    });
    await storeLifecyclePhaseTimings(env.DATABASE, {
      operation: 'runner_placement',
      outcome: 'success',
      phases: [{ phase: 'd1_round_trip', durationMs: medianMs }],
      identity: {
        projectId: input.projectId,
        chatSessionId: input.config.chatSessionId ?? null,
        taskId: input.taskId,
      },
    });
  } catch (error) {
    log.warn('task_runner.placement_probe_failed', {
      taskId: input.taskId,
      error: error instanceof Error ? error.message : String(error),
      action: 'dropped',
    });
  }
}
