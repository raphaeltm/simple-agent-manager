import * as v from 'valibot';

import type { Env } from '../env';
import { resolveD1BindingIdentity } from '../lib/d1-session';
import { joinSharedFlight, SharedFlightAbandonedError } from '../lib/shared-flight';
import type { AdminSettingName } from './admin-settings-registry';
import { type AdminSettingsOperation, settingsUnavailable } from './admin-settings-unavailable';
import { DEFAULT_CONFIG_READ_TIMEOUT_MS } from './config-read-deadline';
import { withDeadline } from './fetch-timeout';
export { AdminSettingsUnavailableError } from './admin-settings-unavailable';

/** Safety ceiling, not a deploy-time tunable: no instance may hide edits longer than this. */
export const ADMIN_SETTINGS_CACHE_MAX_MS = 60_000;

export interface AdminSettingOverrideRow {
  key: string;
  value: string;
  updatedAt: string;
  updatedBy: string | null;
}

interface BindingCache {
  generation: number;
  snapshot?: { rows: AdminSettingOverrideRow[]; startedAt: number; expiresAt: number };
  inFlight?: {
    generation: number;
    startedAt: number;
    deadlineAt: number;
    promise: Promise<AdminSettingOverrideRow[]>;
  };
}

const overrideRowsSchema = v.array(
  v.object({
    key: v.string(),
    value: v.string(),
    updatedAt: v.string(),
    updatedBy: v.nullable(v.string()),
  })
);

async function loadOverrides(database: D1Database): Promise<AdminSettingOverrideRow[]> {
  const startedAt = Date.now();
  const result = await database
    .prepare(
      'SELECT key, value, updated_at AS updatedAt, updated_by AS updatedBy FROM platform_settings'
    )
    .all<unknown>();
  // Do not retain validation issues: they can contain settings values. The object
  // schema also strips unexpected fields before rows enter the cache.
  const parsed = v.safeParse(overrideRowsSchema, result.results);
  if (!result.success)
    throw settingsUnavailable(undefined, 'settings_read', startedAt, 'invalid_result');
  if (!parsed.success)
    throw settingsUnavailable(undefined, 'settings_read', startedAt, 'invalid_shape');
  return parsed.output;
}

/**
 * Persisted overrides only: resolve legacy environment values per call, outside this cache.
 * Secret plaintext never belongs in platform_settings or these snapshots.
 *
 * A writer invalidates its stable D1 binding after the atomic commit (also after ambiguous
 * failures). Other instances may retain their snapshot until TTL. Expired snapshots are
 * NEVER served on failure: consumers must explicitly apply their safe outage policy.
 */
export class AdminSettingsCache {
  private bindings = new WeakMap<D1Database, BindingCache>();
  private resetGeneration = 0;
  private readonly ttlMs: number;

  constructor(
    ttlMs = ADMIN_SETTINGS_CACHE_MAX_MS,
    private readonly now: () => number = () => Date.now(),
    private readonly load: (
      database: D1Database
    ) => Promise<AdminSettingOverrideRow[]> = loadOverrides
  ) {
    this.ttlMs =
      Number.isFinite(ttlMs) && ttlMs >= 0
        ? Math.min(ttlMs, ADMIN_SETTINGS_CACHE_MAX_MS)
        : ADMIN_SETTINGS_CACHE_MAX_MS;
  }

  private state(database: D1Database): BindingCache {
    const identity = resolveD1BindingIdentity(database);
    let state = this.bindings.get(identity);
    if (!state) {
      state = { generation: 0 };
      this.bindings.set(identity, state);
    }
    return state;
  }

  invalidate(database: D1Database): void {
    const state = this.state(database);
    state.generation += 1;
    delete state.snapshot;
    delete state.inFlight;
  }

  resetForTest(): void {
    this.resetGeneration += 1;
    this.bindings = new WeakMap();
  }

  /** Fresh admin reads bypass snapshots; all reads retain the mutation-generation fence. */
  async read(
    database: D1Database,
    fresh = false,
    maxAgeMs = this.ttlMs,
    readTimeoutMs = DEFAULT_CONFIG_READ_TIMEOUT_MS
  ): Promise<AdminSettingOverrideRow[]> {
    const ttlMs =
      Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? Math.min(maxAgeMs, this.ttlMs) : this.ttlMs;
    const useCache = !fresh && ttlMs > 0;
    const startedAt = Date.now();
    let state: BindingCache;
    let primary: D1Database;
    // A request facade may have anchored before an admin commit. Retrying that session
    // after invalidation cannot prove it has seen the write. Load through the raw primary
    // binding so a new generation never republishes an older session snapshot.
    try {
      state = this.state(database);
      primary = resolveD1BindingIdentity(database);
    } catch (error) {
      throw settingsUnavailable(error, 'settings_cache_init', startedAt);
    }
    // Bound repeated invalidation races. Never return an obsolete pre-save result to its caller.
    const resetGeneration = this.resetGeneration;
    const maxReadAttempts = 3;
    for (let attempt = 0; attempt < maxReadAttempts; attempt += 1) {
      const attemptGeneration = state.generation;
      const rows = await this.readAttempt(primary, state, useCache, ttlMs, readTimeoutMs);
      if (this.resetGeneration !== resetGeneration)
        throw settingsUnavailable(undefined, 'settings_read', startedAt, 'generation_changed');
      if (state.generation !== attemptGeneration) continue;
      if (rows) return rows;
    }
    throw settingsUnavailable(undefined, 'settings_read', startedAt, 'attempts_exhausted');
  }
  private liveSnapshot(state: BindingCache, useCache: boolean, ttlMs: number) {
    if (!useCache || !state.snapshot) return undefined;
    const expiresAt = Math.min(state.snapshot.expiresAt, state.snapshot.startedAt + ttlMs);
    if (this.now() >= expiresAt) return undefined;
    return structuredClone(state.snapshot.rows);
  }

  private flight(
    primary: D1Database,
    state: BindingCache,
    useCache: boolean,
    readTimeoutMs: number
  ) {
    const existing = useCache ? state.inFlight : undefined;
    if (existing?.generation === state.generation && this.now() < existing.deadlineAt)
      return existing;
    const startedAt = Date.now();
    const flight = {
      generation: state.generation,
      startedAt: this.now(),
      deadlineAt: this.now() + readTimeoutMs,
      promise: withDeadline(() => this.load(primary), readTimeoutMs).catch((error: unknown) => {
        throw settingsUnavailable(error, 'settings_read', startedAt);
      }),
    };
    if (useCache) state.inFlight = flight;
    return flight;
  }

  /** Undefined means invalidated during this attempt; the bounded outer loop retries. */
  private async readAttempt(
    primary: D1Database,
    state: BindingCache,
    useCache: boolean,
    ttlMs: number,
    readTimeoutMs: number
  ) {
    const startedAt = Date.now();
    let operation: AdminSettingsOperation = 'settings_snapshot_clone';
    let flight: BindingCache['inFlight'];
    try {
      const snapshot = this.liveSnapshot(state, useCache, ttlMs);
      if (snapshot) return snapshot;
      operation = 'settings_flight_start';
      flight = this.flight(primary, state, useCache, readTimeoutMs);
      operation = 'settings_flight_join';
      // Joined under this request's own timer: on celld a flight whose starter's client went
      // away never settles (lib/shared-flight.ts).
      const rows = await joinSharedFlight(flight.promise, flight.deadlineAt, this.now());
      operation = 'settings_snapshot_publish';
      if (state.generation !== flight.generation) return undefined;
      if (useCache && state.inFlight !== flight) {
        if (state.inFlight || state.snapshot) return undefined;
        throw settingsUnavailable(undefined, 'settings_read', flight.startedAt, 'flight_replaced');
      }
      // Slow responses cannot extend freshness beyond the start of their read.
      if (this.now() >= flight.deadlineAt || (ttlMs > 0 && this.now() >= flight.startedAt + ttlMs))
        throw settingsUnavailable(undefined, 'settings_read', flight.startedAt, 'snapshot_expired');
      if (useCache)
        state.snapshot = {
          rows: structuredClone(rows),
          startedAt: flight.startedAt,
          expiresAt: flight.startedAt + ttlMs,
        };
      return structuredClone(rows);
    } catch (error) {
      if (flight && error instanceof SharedFlightAbandonedError) {
        // Drop the dead flight; the bounded outer loop starts this request's own read.
        if (state.inFlight === flight) delete state.inFlight;
        return undefined;
      }
      if (flight && state.generation !== flight.generation) return undefined;
      if (flight && useCache && state.inFlight !== flight) {
        if (state.inFlight || state.snapshot) return undefined;
        throw settingsUnavailable(error, operation, startedAt);
      }
      if (flight && useCache && state.inFlight === flight) delete state.snapshot;
      throw settingsUnavailable(error, operation, startedAt);
    } finally {
      if (flight && state.inFlight === flight) delete state.inFlight;
    }
  }
}

export const LEGACY_KV_CACHE_MAX_MS = 30_000;
function isOperationalSetting(name: AdminSettingName): boolean {
  return name === 'operations.cronSweepsEnabled' || name === 'operations.doAlarmsEnabled';
}
/** Honor shorter legacy convergence windows, including zero, within the safety ceiling. */
export function adminSettingCacheMs(env: Env, name: AdminSettingName): number {
  // A long-lived SamSession must observe an installation stop before its next effect.
  if (name === 'operations.samOperatorDisabled') return 0;
  // The debugger-tools dial is a trust boundary: turning it down must apply to the next call.
  if (name === 'operations.debuggerTools') return 0;
  // Who may attest a stuck node's server is gone is a trust boundary too.
  if (name === 'operations.operatorNodeDeletionAllowAgentSessions') return 0;
  const ceiling =
    name === 'operations.cronSweepsEnabled' || name === 'operations.doAlarmsEnabled'
      ? LEGACY_KV_CACHE_MAX_MS
      : ADMIN_SETTINGS_CACHE_MAX_MS;
  let raw: string | undefined;
  if (name.startsWith('integration.')) raw = env.PLATFORM_CONFIG_CACHE_MS;
  else if (isOperationalSetting(name)) raw = env.CONTROL_LOOP_KILL_SWITCH_CACHE_MS;
  let configured = ceiling;
  if (raw !== undefined) {
    configured = isOperationalSetting(name) ? Number.parseInt(raw, 10) : Number(raw);
  }
  return Number.isFinite(configured) && configured >= 0 ? Math.min(configured, ceiling) : ceiling;
}
