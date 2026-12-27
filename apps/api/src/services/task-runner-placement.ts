/**
 * Where a new TaskRunner Durable Object is created.
 *
 * A Durable Object is created near whoever first calls it, and a location hint applies only at
 * that moment. TaskRunner is one object per task and almost every step of a start talks to the
 * D1 primary (the runner uses the raw binding, so every query goes to the primary), so a runner
 * created an ocean away from the primary pays that distance on each of ~60 serial database round
 * trips. `auto` therefore creates new runners in the D1 primary's region.
 *
 * - Condition: "this object is far from the database it waits on".
 * - Signal: the region D1 reports for a query the primary served (`meta.served_by_region`,
 *   `served_by_primary`). They diverge only if the primary moves while an isolate still holds
 *   the cached region (bounded by `taskRunner.primaryRegionCacheMinutes`), or if D1 names a
 *   region with no matching hint, in which case no hint is passed.
 *
 * Every failure falls back to no hint, which is today's behaviour: placement is a latency
 * choice, never a correctness one, so it must not be able to fail a start.
 */
import type { Env } from '../env';
import { resolveD1BindingIdentity } from '../lib/d1-session';
import { log } from '../lib/logger';
import { currentRequestColo } from '../lib/request-colo';
import { joinSharedFlight, SharedFlightAbandonedError } from '../lib/shared-flight';
import { resolveAdminSettingDetailsMany } from './admin-settings-resolution';
import {
  DURABLE_OBJECT_LOCATION_HINTS,
  TASK_RUNNER_PLACEMENT_DEFAULTS,
} from './admin-settings-task-runner-placement-definitions';

export type TaskRunnerHintSource = 'setting' | 'd1-primary' | 'none';

export interface TaskRunnerPlacement {
  /** Passed to `TASK_RUNNER.get(id, { locationHint })`; null means let Cloudflare decide. */
  locationHint: DurableObjectLocationHint | null;
  hintSource: TaskRunnerHintSource;
  /** Colo of the Worker request that is creating the runner, when there is one. */
  callerColo: string | null;
  /** Trivial D1 queries the runner times at start (0 = no measurement). */
  probeSamples: number;
  probeTimeoutMs: number;
}

interface PlacementSettings {
  mode: string;
  cacheMinutes: number;
  probeSamples: number;
  probeTimeoutMs: number;
}

const HINTS = new Set<string>(DURABLE_OBJECT_LOCATION_HINTS);

/** A D1 region (`WNAM`) as a Durable Object location hint (`wnam`), or null when none matches. */
export function locationHintForD1Region(
  region: string | null | undefined
): DurableObjectLocationHint | null {
  const hint = region?.trim().toLowerCase();
  return hint && HINTS.has(hint) ? (hint as DurableObjectLocationHint) : null;
}

interface CachedRegion {
  hint: DurableObjectLocationHint | null;
  region: string | null;
  at: number;
}

/** Per isolate, keyed on the stable binding (never a per-request session facade). */
const primaryRegions = new WeakMap<D1Database, CachedRegion>();
interface RegionFlight {
  promise: Promise<CachedRegion>;
  deadlineAt: number;
}
const inFlight = new WeakMap<D1Database, RegionFlight>();

/** Test seam. */
export function __resetTaskRunnerPlacementCacheForTest(binding: D1Database): void {
  primaryRegions.delete(resolveD1BindingIdentity(binding));
  inFlight.delete(resolveD1BindingIdentity(binding));
}

async function probePrimaryRegion(binding: D1Database): Promise<CachedRegion> {
  // The raw binding has no session, so D1 sends this to the primary. A replica answer (should
  // a future runtime route raw queries elsewhere) says nothing about the primary: no hint.
  const result = await binding.prepare('SELECT 1 AS one').run();
  const meta = result.meta;
  const region = meta.served_by_primary === true ? (meta.served_by_region ?? null) : null;
  return { hint: locationHintForD1Region(region), region, at: Date.now() };
}

/**
 * The hint for the D1 primary's region. One query per isolate per TTL; concurrent callers share
 * it, each joining under its own timer and `timeoutMs` deadline (on celld a flight whose
 * starter's client went away never settles: lib/shared-flight.ts). A failed, slow or abandoned
 * lookup is not cached (the next start tries again) and yields no hint, so a start is never
 * delayed past the deadline.
 */
export async function resolveD1PrimaryLocationHint(
  database: D1Database,
  cacheMs: number,
  timeoutMs: number
): Promise<DurableObjectLocationHint | null> {
  const binding = resolveD1BindingIdentity(database);
  const cached = primaryRegions.get(binding);
  if (cached && Date.now() - cached.at < cacheMs) return cached.hint;
  let flight = inFlight.get(binding);
  if (!flight) {
    const started: RegionFlight = {
      promise: probePrimaryRegion(binding).finally(() => {
        if (inFlight.get(binding) === started) inFlight.delete(binding);
      }),
      deadlineAt: Date.now() + timeoutMs,
    };
    flight = started;
    inFlight.set(binding, flight);
  }
  try {
    const fresh = await joinSharedFlight(flight.promise, flight.deadlineAt, Date.now(), 0);
    primaryRegions.set(binding, fresh);
    if (!fresh.hint) {
      log.warn('task_runner_placement.primary_region_unmapped', {
        region: fresh.region,
        action: 'no_location_hint',
      });
    }
    return fresh.hint;
  } catch (error) {
    // A flight nobody can rely on any more: the next start starts its own.
    if (inFlight.get(binding) === flight) inFlight.delete(binding);
    log.warn('task_runner_placement.primary_region_lookup_failed', {
      error: error instanceof Error ? error.message : String(error),
      timedOut: error instanceof SharedFlightAbandonedError,
      action: 'no_location_hint',
    });
    return null;
  }
}

async function readPlacementSettings(env: Env): Promise<PlacementSettings> {
  try {
    const [mode, cacheMinutes, probeSamples, probeTimeoutMs] = await resolveAdminSettingDetailsMany(
      env,
      [
        'taskRunner.locationHint',
        'taskRunner.primaryRegionCacheMinutes',
        'taskRunner.placementProbeSamples',
        'taskRunner.placementProbeTimeoutMs',
      ]
    );
    return {
      mode: String(mode?.value ?? TASK_RUNNER_PLACEMENT_DEFAULTS.locationHint),
      cacheMinutes: Number(
        cacheMinutes?.value ?? TASK_RUNNER_PLACEMENT_DEFAULTS.primaryRegionCacheMinutes
      ),
      probeSamples: Number(
        probeSamples?.value ?? TASK_RUNNER_PLACEMENT_DEFAULTS.placementProbeSamples
      ),
      probeTimeoutMs: Number(
        probeTimeoutMs?.value ?? TASK_RUNNER_PLACEMENT_DEFAULTS.placementProbeTimeoutMs
      ),
    };
  } catch (error) {
    // Settings storage unavailable: keep starts working with today's placement.
    log.warn('task_runner_placement.settings_unavailable', {
      error: error instanceof Error ? error.message : String(error),
      action: 'no_location_hint',
    });
    return {
      mode: 'none',
      cacheMinutes: TASK_RUNNER_PLACEMENT_DEFAULTS.primaryRegionCacheMinutes,
      probeSamples: 0,
      probeTimeoutMs: TASK_RUNNER_PLACEMENT_DEFAULTS.placementProbeTimeoutMs,
    };
  }
}

/** Resolve where a new TaskRunner is created, and what its start measurement does. Never throws. */
export async function resolveTaskRunnerPlacement(env: Env): Promise<TaskRunnerPlacement> {
  const settings = await readPlacementSettings(env);
  const base = {
    callerColo: currentRequestColo(),
    probeSamples: settings.probeSamples,
    probeTimeoutMs: settings.probeTimeoutMs,
  };
  if (settings.mode === 'none') return { ...base, locationHint: null, hintSource: 'none' };
  if (settings.mode !== 'auto') {
    const hint = locationHintForD1Region(settings.mode);
    return { ...base, locationHint: hint, hintSource: hint ? 'setting' : 'none' };
  }
  const hint = await resolveD1PrimaryLocationHint(
    env.DATABASE,
    settings.cacheMinutes * 60_000,
    settings.probeTimeoutMs
  );
  return { ...base, locationHint: hint, hintSource: hint ? 'd1-primary' : 'none' };
}
