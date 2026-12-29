import type { Env } from '../env';
import { resolveD1BindingIdentity } from '../lib/d1-session';
import { getCredentialEncryptionKey } from '../lib/secrets';
import { settleSharedFlight } from '../lib/shared-flight';
import { errors } from '../middleware/error';
import {
  adminSettingCacheMs,
  AdminSettingsCache,
  AdminSettingsUnavailableError,
  LEGACY_KV_CACHE_MAX_MS,
} from './admin-settings-cache';
import {
  type CredentialRow,
  readIntegrationCredentialRows,
} from './admin-settings-credential-read';
import { DecryptedCredentialValues } from './admin-settings-credential-values';
import {
  InvalidStoredAdminSettingError,
  invalidStoredSettingDetails,
  parseValue,
  validStoredValue,
} from './admin-settings-invalid-stored';
import {
  type AdminSettingDefinition,
  type AdminSettingName,
  adminSettingsRegistry,
  type AdminSettingValue,
  findAdminSetting,
  publicAdminSettingDefinition,
} from './admin-settings-registry';
import { readAdminSettingsSnapshot } from './admin-settings-snapshot';
import { settingsUnavailable } from './admin-settings-unavailable';
import { DEFAULT_CONFIG_READ_TIMEOUT_MS } from './config-read-deadline';
import { withDeadline } from './fetch-timeout';
export type { CredentialRow } from './admin-settings-credential-read';
export function requiredDefinition(name: string): AdminSettingDefinition {
  const def = findAdminSetting(name);
  if (!def) throw errors.badRequest('Unknown admin setting');
  return def;
}
export const cache = new AdminSettingsCache();
let generations = new WeakMap<D1Database, number>();
let generationClock = 0;
let resetGeneration = 0;
export function adminSettingsGeneration(db: D1Database): number {
  return generations.get(db) ?? resetGeneration;
}
const decryptedCredentials = new DecryptedCredentialValues();
let credentialCache = new WeakMap<
  D1Database,
  {
    startedAt: number;
    expiresAt: number;
    deadlineAt: number;
    pending: boolean;
    promise: Promise<CredentialRow[]>;
  }
>();
export async function credentialRows(
  env: Env,
  fresh = false,
  attempt = 0
): Promise<CredentialRow[]> {
  if (attempt >= 3)
    throw settingsUnavailable(undefined, 'credential_read', Date.now(), 'attempts_exhausted');
  const db = resolveD1BindingIdentity(env.DATABASE);
  if (!db || typeof db.prepare !== 'function') throw new AdminSettingsUnavailableError();
  const generation = adminSettingsGeneration(db);
  const ttlMs = adminSettingCacheMs(env, 'integration.github.clientSecret');
  const useCache = !fresh && ttlMs > 0;
  const existing = credentialCache.get(db);
  if (
    useCache &&
    existing &&
    (!existing.pending || Date.now() < existing.deadlineAt) &&
    Math.min(existing.expiresAt, existing.startedAt + ttlMs) > Date.now()
  ) {
    // Own-timer join: a celld flight whose starter left never settles (lib/shared-flight.ts).
    const joined = await settleSharedFlight(existing.promise, existing.deadlineAt);
    if (joined.abandoned && credentialCache.get(db) === existing) credentialCache.delete(db);
    if (joined.abandoned) return credentialRows(env, false, attempt + 1);
    const rows = joined.value;
    if (credentialCache.get(db) !== existing) return credentialRows(env, false, attempt + 1);
    if (adminSettingsGeneration(db) !== generation)
      throw settingsUnavailable(
        undefined,
        'credential_read',
        existing.startedAt,
        'generation_changed'
      );
    if (Date.now() >= Math.min(existing.expiresAt, existing.startedAt + ttlMs))
      throw settingsUnavailable(
        undefined,
        'credential_read',
        existing.startedAt,
        'snapshot_expired'
      );
    return rows;
  }
  const startedAt = Date.now();
  const entry = {
    startedAt,
    expiresAt: Date.now() + ttlMs,
    deadlineAt: Date.now() + DEFAULT_CONFIG_READ_TIMEOUT_MS,
    pending: true,
    promise: readIntegrationCredentialRows(db),
  };
  if (useCache) credentialCache.set(db, entry);
  try {
    const rows = await entry.promise;
    if (useCache && credentialCache.get(db) !== entry)
      return credentialRows(env, false, attempt + 1);
    if (adminSettingsGeneration(db) !== generation)
      throw settingsUnavailable(
        undefined,
        'credential_read',
        entry.startedAt,
        'generation_changed'
      );
    if (Date.now() >= entry.deadlineAt || (ttlMs > 0 && Date.now() >= entry.expiresAt))
      throw settingsUnavailable(undefined, 'credential_read', entry.startedAt, 'snapshot_expired');
    entry.pending = false;
    return rows;
  } catch (error) {
    if (credentialCache.get(db) === entry) credentialCache.delete(db);
    throw new AdminSettingsUnavailableError(error);
  }
}
let kvCache = new WeakMap<
  D1Database,
  Map<
    string,
    {
      startedAt: number;
      expiresAt: number;
      deadlineAt: number;
      pending: boolean;
      promise: Promise<string | null>;
    }
  >
>();
type KvReads = ReadonlyMap<string, Promise<{ value: string | null } | { error: unknown }>>;
async function legacyKv(
  env: Env,
  key: string,
  fresh: boolean,
  ttlMs = LEGACY_KV_CACHE_MAX_MS,
  attempt = 0,
  preloaded?: KvReads
) {
  const pending = preloaded?.get(key);
  if (pending) {
    const result = await pending;
    if ('error' in result) throw result.error;
    return result.value;
  }
  if (attempt >= 3) throw new AdminSettingsUnavailableError();
  const db = resolveD1BindingIdentity(env.DATABASE);
  const generation = adminSettingsGeneration(db);
  let map = kvCache.get(db);
  if (!map) {
    map = new Map();
    kvCache.set(db, map);
  }
  const useCache = !fresh && ttlMs > 0;
  const cached = map.get(key);
  if (
    useCache &&
    cached &&
    (!cached.pending || Date.now() < cached.deadlineAt) &&
    Math.min(cached.expiresAt, cached.startedAt + ttlMs) > Date.now()
  ) {
    const joined = await settleSharedFlight(cached.promise, cached.deadlineAt); // as above
    if (joined.abandoned && map.get(key) === cached) map.delete(key);
    if (joined.abandoned) return legacyKv(env, key, false, ttlMs, attempt + 1);
    const value = joined.value;
    if (map.get(key) !== cached) return legacyKv(env, key, false, ttlMs, attempt + 1);
    if (
      adminSettingsGeneration(db) !== generation ||
      Date.now() >= Math.min(cached.expiresAt, cached.startedAt + ttlMs)
    )
      throw new AdminSettingsUnavailableError();
    return value;
  }
  const entry = {
    startedAt: Date.now(),
    expiresAt: Date.now() + ttlMs,
    deadlineAt: Date.now() + DEFAULT_CONFIG_READ_TIMEOUT_MS,
    pending: true,
    promise: withDeadline(() => env.KV.get(key), DEFAULT_CONFIG_READ_TIMEOUT_MS),
  };
  if (useCache) map.set(key, entry);
  try {
    const value = await entry.promise;
    if (useCache && map.get(key) !== entry) return legacyKv(env, key, false, ttlMs, attempt + 1);
    if (
      adminSettingsGeneration(db) !== generation ||
      Date.now() >= entry.deadlineAt ||
      (ttlMs > 0 && Date.now() >= entry.expiresAt)
    )
      throw new AdminSettingsUnavailableError();
    entry.pending = false;
    return value;
  } catch {
    if (map.get(key) === entry) map.delete(key);
    throw new AdminSettingsUnavailableError();
  }
}
let disabled = new WeakMap<D1Database, Set<string>>();
/** Compatibility test seam; outstanding reads retain a distinct generation and must fail. */
export function __resetAdminSettingsCacheForTest(): void {
  decryptedCredentials.clear();
  resetGeneration = ++generationClock;
  generations = new WeakMap();
  credentialCache = new WeakMap();
  kvCache = new WeakMap();
  disabled = new WeakMap();
  cache.resetForTest();
}
export function invalidateAdminSettings(env: Env): void {
  const db = resolveD1BindingIdentity(env.DATABASE);
  generations.set(db, ++generationClock);
  cache.invalidate(env.DATABASE);
  credentialCache.delete(resolveD1BindingIdentity(env.DATABASE));
  kvCache.delete(resolveD1BindingIdentity(env.DATABASE));
}
function observe(env: Env, name: string, value: AdminSettingValue): void {
  const db = resolveD1BindingIdentity(env.DATABASE);
  let values = disabled.get(db);
  if (!values) {
    values = new Set();
    disabled.set(db, values);
  }
  if (value === false) values.add(name);
  else values.delete(name);
}
function operationalKvKey(env: Env, def: AdminSettingDefinition): string | null {
  if (def.legacyKv === 'cron')
    return env.CRON_SWEEPS_ENABLED_KV_KEY ?? 'control-loops:cron-enabled';
  if (def.legacyKv === 'alarms')
    return env.DO_ALARMS_ENABLED_KV_KEY ?? 'control-loops:alarms-enabled';
  return null;
}
async function hasEmergencyVeto(
  env: Env,
  def: AdminSettingDefinition,
  fresh = false,
  kvReads?: KvReads
): Promise<boolean> {
  const key = operationalKvKey(env, def);
  if (!key) return false;
  const value = await legacyKv(env, key, fresh, adminSettingCacheMs(env, def.name), 0, kvReads);
  return value === 'false' || value === 'disabled';
}
export type OverrideRows = Awaited<ReturnType<AdminSettingsCache['read']>>;
async function credentialDetails(
  env: Env,
  def: AdminSettingDefinition,
  secretValue: boolean,
  credentials?: CredentialRow[]
) {
  const credential = def.credential;
  if (!credential) return null;
  const result = (credentials ?? (await credentialRows(env))).find(
    (row) => row.provider === credential.provider && row.kind === credential.kind
  );
  if (!result) return null;
  return {
    value: secretValue
      ? await decryptedCredentials.read(result, getCredentialEncryptionKey(env))
      : null,
    configured: true,
    source: 'database' as const,
    updatedAt: result.updatedAt,
    updatedBy: result.updatedBy,
  };
}
function kvDetails(env: Env, def: AdminSettingDefinition, value: boolean) {
  observe(env, def.name, value);
  return { value, configured: true, source: 'kv' as const, updatedAt: null, updatedBy: null };
}
async function overrideDetails(
  env: Env,
  def: AdminSettingDefinition,
  rows: OverrideRows,
  fresh: boolean,
  kvReads?: KvReads
) {
  const row = rows.find((row) => row.key === def.name);
  if (!row) return null;
  const value = parseValue(def, row.value);
  if (!validStoredValue(def, value)) throw new InvalidStoredAdminSettingError();
  if (value === true && (await hasEmergencyVeto(env, def, fresh, kvReads)))
    return kvDetails(env, def, false);
  observe(env, def.name, value as AdminSettingValue);
  return {
    value: value as AdminSettingValue,
    configured: true,
    source: 'database' as const,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
  };
}
function environmentDetails(env: Env, def: AdminSettingDefinition, secretValue: boolean) {
  const raw = def.legacyEnvironment ? env[def.legacyEnvironment] : undefined;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const convert = def.legacyEnvironmentValue;
  const value = convert ? convert(raw) : parseValue(def, raw);
  if (convert ? value === null : def.category !== 'OAuth' && !def.validate(value)) return null;
  observe(env, def.name, value as AdminSettingValue);
  return {
    value: def.secret && !secretValue ? null : (value as AdminSettingValue),
    configured: true,
    source: 'environment' as const,
    updatedAt: null,
    updatedBy: null,
  };
}
async function legacyKvDetails(
  env: Env,
  def: AdminSettingDefinition,
  fresh: boolean,
  kvReads?: KvReads
) {
  if (!def.legacyKv) return null;
  const key = operationalKvKey(env, def);
  if (!key) return null;
  const value = await legacyKv(env, key, fresh, adminSettingCacheMs(env, def.name), 0, kvReads);
  if (value === null) return null;
  const enabled = value !== 'false' && value !== 'disabled';
  return kvDetails(env, def, enabled);
}
export async function resolved(
  env: Env,
  def: AdminSettingDefinition,
  rows: OverrideRows,
  secretValue: boolean,
  credentials?: CredentialRow[],
  fresh = false,
  kvReads?: KvReads
) {
  const stored = def.credential
    ? await credentialDetails(env, def, secretValue, credentials)
    : await overrideDetails(env, def, rows, fresh, kvReads);
  if (stored) return stored;
  const environment = environmentDetails(env, def, secretValue);
  if (environment) return environment;
  const kv = await legacyKvDetails(env, def, fresh, kvReads);
  if (kv) return kv;
  observe(env, def.name, def.defaultValue);
  return {
    value: def.defaultValue,
    configured: false,
    source: 'default' as const,
    updatedAt: null,
    updatedBy: null,
  };
}
/** Resolve a related group with one row/ciphertext read, including when caching is disabled. */
export async function resolveAdminSettingDetailsMany(
  env: Env,
  names: AdminSettingName[],
  options: { fresh?: boolean } = {}
) {
  const definitions = names.map(requiredDefinition);
  const primary = resolveD1BindingIdentity(env.DATABASE);
  const maxAge = Math.min(...names.map((name) => adminSettingCacheMs(env, name)));
  const startedAt = Date.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    const generation = adminSettingsGeneration(primary);
    try {
      const [rows, credentials] = await Promise.all([
        cache.read(primary, options.fresh ?? false, maxAge, DEFAULT_CONFIG_READ_TIMEOUT_MS),
        definitions.some((def) => def.credential)
          ? credentialRows(env, options.fresh)
          : Promise.resolve([]),
      ]);
      const values = await Promise.all(
        definitions.map((def) => resolved(env, def, rows, true, credentials))
      );
      if (adminSettingsGeneration(primary) !== generation) continue;
      return values;
    } catch (error) {
      if (adminSettingsGeneration(primary) !== generation) continue;
      throw settingsUnavailable(
        error,
        'setting_resolve',
        startedAt,
        error instanceof InvalidStoredAdminSettingError ? 'invalid_stored_value' : undefined
      );
    }
  }
  throw settingsUnavailable(undefined, 'setting_resolve', startedAt, 'attempts_exhausted');
}
export async function resolveAdminSettingDetails(env: Env, name: AdminSettingName) {
  const [setting] = await resolveAdminSettingDetailsMany(env, [name]);
  if (!setting) throw new AdminSettingsUnavailableError();
  return setting;
}
export async function resolveAdminSetting(
  env: Env,
  name: AdminSettingName
): Promise<AdminSettingValue> {
  const def = findAdminSetting(name);
  if (!def) throw errors.badRequest('Unknown admin setting');
  try {
    return (
      await resolved(
        env,
        def,
        await cache.read(
          env.DATABASE,
          false,
          adminSettingCacheMs(env, name),
          DEFAULT_CONFIG_READ_TIMEOUT_MS
        ),
        true
      )
    ).value;
  } catch {
    // Emergency containment remains available independently of D1 health.
    try {
      if (await hasEmergencyVeto(env, def)) {
        observe(env, name, false);
        return false;
      }
    } catch {
      /* Keep the previously observed brake when KV is unavailable too. */
    }
    return outageValue(env, def, name);
  }
}
function outageValue(
  env: Env,
  def: AdminSettingDefinition,
  name: AdminSettingName
): AdminSettingValue {
  if (def.unavailableValue !== undefined) return def.unavailableValue;
  if (
    def.legacyEnvironment &&
    typeof env[def.legacyEnvironment] === 'string' &&
    parseValue(def, String(env[def.legacyEnvironment])) === false
  )
    return false;
  if (def.type === 'boolean') {
    return disabled.get(resolveD1BindingIdentity(env.DATABASE))?.has(name)
      ? false
      : def.defaultValue;
  }
  if (def.category === 'OAuth') return null;
  return def.defaultValue;
}
export async function readAdminSettings(env: Env, options: { fresh?: boolean } = {}) {
  const primary = resolveD1BindingIdentity(env.DATABASE);
  try {
    const snapshotPromise = withDeadline(
      () => readAdminSettingsSnapshot(primary),
      DEFAULT_CONFIG_READ_TIMEOUT_MS
    );
    const kvReads = new Map<string, Promise<{ value: string | null } | { error: unknown }>>();
    for (const def of adminSettingsRegistry()) {
      const key = operationalKvKey(env, def);
      if (key && !kvReads.has(key))
        kvReads.set(
          key,
          legacyKv(env, key, options.fresh ?? true, adminSettingCacheMs(env, def.name)).then(
            (value) => ({ value }),
            (error: unknown) => ({ error })
          )
        );
    }
    const snapshot = await snapshotPromise;
    if (snapshot.revision === undefined) throw new AdminSettingsUnavailableError();
    const { rows, credentials } = snapshot;
    const settings = await Promise.all(
      adminSettingsRegistry().map(async (def) => {
        const definition = publicAdminSettingDefinition(def);
        try {
          return {
            ...definition,
            ...(await resolved(env, def, rows, false, credentials, options.fresh ?? true, kvReads)),
          };
        } catch (error) {
          if (!(error instanceof InvalidStoredAdminSettingError)) throw error;
          const fallback = (await hasEmergencyVeto(env, def, true, kvReads))
            ? false
            : outageValue(env, def, def.name);
          return { ...definition, ...invalidStoredSettingDetails(primary, def, rows, fallback) };
        }
      })
    );
    return { revision: snapshot.revision, settings, history: snapshot.history };
  } catch {
    throw new AdminSettingsUnavailableError();
  }
}
export type AdminSettingsView = Awaited<ReturnType<typeof readAdminSettings>>;
export { adminSettingCacheMs } from './admin-settings-cache';
