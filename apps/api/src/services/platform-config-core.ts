import { SYSTEM_USER_ID } from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { resolveD1BindingIdentity } from '../lib/d1-session';
import { log } from '../lib/logger';
import { settleSharedFlight } from '../lib/shared-flight';
import {
  commitAdminSettingsStatements,
  resolveAdminSettingDetailsMany,
  validateAdminSettingsChanges,
} from './admin-settings';
import type { AdminSettingName } from './admin-settings-registry';
import { DEFAULT_CONFIG_READ_TIMEOUT_MS, MAX_CONFIG_READ_TIMEOUT_MS } from './config-read-deadline';
import { IoTimeoutError, withDeadline } from './fetch-timeout';
import {
  integrationAuditChanges,
  integrationChanges,
  type PlatformIntegrationChange,
  platformSourceFromSetting,
  withStoredClearsOnly,
} from './platform-config-changes';
import { buildPlatformIntegrationStatements, settingStatement } from './platform-config-statements';
import {
  creatorId,
  ENV_KEYS,
  readSetting,
  resolveSecret,
  resolveSetting,
  SECRET_KINDS,
  SETTING_KEYS,
  SETUP_COMPLETED_SETTING_KEY,
  trimOptional,
  writeSetting,
} from './platform-config-store';
import type {
  PlatformIntegrationInput,
  ResolvedPlatformConfig,
  ResolvedPlatformValue,
} from './platform-config-types';

/*
 * Core of the platform integration config: the per-isolate read cache, the resolver it fronts,
 * and the write path.
 *
 * The writers live here ON PURPOSE. `invalidatePlatformConfigCache` is module-private so that
 * every mutation of the data behind `ResolvedPlatformConfig` provably drops the cache in the same
 * file that owns it (see `.claude/rules/44-dual-write-migration-enumerate-writers.md`). Statement construction is split out, but every public writer and invalidation remain together
 * so no writer can forget the cache-generation fence.
 */

/**
 * Per-isolate cache TTL for the resolved platform config, in milliseconds.
 *
 * `resolvePlatformConfig` reads five fields outside Phase 1 for App/webhook/feedback callers.
 * Login bootstrap uses the focused OAuth resolver. This is the stable config case the
 * per-isolate cache in `.claude/rules/60-request-io-and-bundle-budgets.md` exists for.
 * Platform OAuth config changes at most a handful of times in a deployment's lifetime.
 */
const DEFAULT_PLATFORM_CONFIG_CACHE_MS = 60_000;

/**
 * How many times one resolve may join another request's read, or retry after a write revoked
 * its own, before it makes one unregistered read for itself. Bounds the recursion when flights
 * keep being abandoned or revoked. Internal safety margin, not an operator setting.
 */
const MAX_PLATFORM_CONFIG_JOIN_ATTEMPTS = 3;

/*
 * The writers below never return resolved values ON PURPOSE. A `ResolvedPlatformConfig` carries
 * every platform secret as plaintext `.value`, and a since-removed `PUT /api/setup/config` once
 * echoed a writer's result straight into its response body. They return only the audit record of
 * what changed (setting names and set/reset), which the owner security alerts describe. Callers
 * that need to report state use `getPlatformConfigStatus`, which projects to booleans and labels.
 */

export async function savePlatformIntegrationConfig(
  env: Env,
  input: PlatformIntegrationInput,
  updatedBy?: string
): Promise<PlatformIntegrationChange[]> {
  const by = creatorId(updatedBy);
  const expectedRevision = await validateAdminSettingsChanges(env, integrationChanges(input));
  const changes = await integrationAuditChanges(env, input);
  const statements = await buildPlatformIntegrationStatements(
    env,
    withStoredClearsOnly(input, changes),
    by,
    new Date().toISOString()
  );
  if (statements.length === 0) return [];
  try {
    await commitAdminSettingsStatements(env, {
      statements,
      changes,
      actorUserId: by,
      expectedRevision,
    });
  } finally {
    invalidatePlatformConfigCache();
  }
  return changes;
}

function runtimePreview(value: string): ResolvedPlatformValue {
  return { value, source: 'runtime', updatedAt: null, updatedBy: null };
}

function overlayPreview(
  target: ResolvedPlatformValue,
  value: string | undefined
): ResolvedPlatformValue {
  const trimmed = trimOptional(value);
  return trimmed ? runtimePreview(trimmed) : target;
}

export async function previewPlatformIntegrationConfig(
  env: Env,
  input: PlatformIntegrationInput
): Promise<ResolvedPlatformConfig> {
  const current = await resolvePlatformConfig(env);
  const github = input.github ?? {};
  const google = input.google ?? {};
  const googleInfrastructure = input.googleInfrastructure ?? {};
  const gitlab = input.gitlab ?? {};
  const feedback = input.feedback ?? {};

  return {
    github: {
      clientId: overlayPreview(current.github.clientId, github.clientId),
      clientSecret: overlayPreview(current.github.clientSecret, github.clientSecret),
      appId: overlayPreview(current.github.appId, github.appId),
      appPrivateKey: overlayPreview(current.github.appPrivateKey, github.appPrivateKey),
      appSlug: overlayPreview(current.github.appSlug, github.appSlug),
      webhookSecret: overlayPreview(current.github.webhookSecret, github.webhookSecret),
    },
    google: {
      clientId: overlayPreview(current.google.clientId, google.clientId),
      clientSecret: overlayPreview(current.google.clientSecret, google.clientSecret),
    },
    googleInfrastructure: {
      clientId: overlayPreview(
        current.googleInfrastructure.clientId,
        googleInfrastructure.clientId
      ),
      clientSecret: overlayPreview(
        current.googleInfrastructure.clientSecret,
        googleInfrastructure.clientSecret
      ),
    },
    gitlab: {
      host: overlayPreview(current.gitlab.host, gitlab.host),
      clientId: overlayPreview(current.gitlab.clientId, gitlab.clientId),
      clientSecret: overlayPreview(current.gitlab.clientSecret, gitlab.clientSecret),
    },
    feedback: {
      projectId: feedback.remove
        ? { value: null, source: 'unset', updatedAt: null, updatedBy: null }
        : overlayPreview(current.feedback.projectId, feedback.projectId),
    },
  };
}

export async function completeSetupWithConfig(
  env: Env,
  input: PlatformIntegrationInput,
  updatedBy?: string
): Promise<PlatformIntegrationChange[]> {
  const by = creatorId(updatedBy);
  const expectedRevision = await validateAdminSettingsChanges(env, integrationChanges(input));
  const now = new Date().toISOString();
  const changes = await integrationAuditChanges(env, input);
  const statements = await buildPlatformIntegrationStatements(
    env,
    withStoredClearsOnly(input, changes),
    by,
    now
  );
  statements.push(settingStatement(env, SETUP_COMPLETED_SETTING_KEY, 'true', by, now));

  try {
    await commitAdminSettingsStatements(env, {
      statements,
      changes,
      actorUserId: by,
      expectedRevision,
    });
  } finally {
    invalidatePlatformConfigCache();
  }
  return changes;
}

interface PlatformConfigCacheEntry {
  /**
   * The binding this entry was resolved from. A cached value is only ever served back to the
   * same `D1Database` object, so a config resolved from one datastore can never be handed to a
   * caller holding a different one (test suites build a fresh in-memory D1 per case).
   *
   * This is the STABLE per-isolate binding, not whatever `env.DATABASE` happens to be: on the
   * Worker `fetch` path every request carries its own D1 session facade (`lib/d1-session.ts`),
   * so `resolvePlatformConfig` stores and compares `resolveD1BindingIdentity(env.DATABASE)`.
   * Keying on the facade would miss this cache on every request and pay the five-query read.
   */
  database: D1Database;
  config: ResolvedPlatformConfig;
  /** epoch ms when this entry becomes stale */
  expiresAt: number;
}

/**
 * Module-scoped cache — Workers re-use the isolate across requests within an instance, so this
 * gives the intended "last value for up to TTL" behaviour. The cache keys on its D1 binding,
 * because a binding's identity can vary per request (see `database` below).
 */
let platformConfigCache: PlatformConfigCacheEntry | null = null;

/**
 * Bumped by every invalidation. A resolve captures this before its (slow, five-round-trip) read
 * and may only publish its result if the value is unchanged when the read completes — otherwise
 * a write landed mid-read and this result is already stale. Without the compare-and-set, a slow
 * reader that started BEFORE a config write can finish AFTER it and overwrite the fresh entry
 * with the pre-write snapshot, which would silently reinstate a just-rotated secret for a full
 * TTL. See `.claude/rules/45-durable-object-concurrency-mutex.md` — the same check-then-act
 * across an `await` hazard, here in module scope rather than a Durable Object.
 */
let platformConfigCacheGeneration = 0;

/**
 * The read currently in flight for a given binding, so N concurrent misses on a cold or
 * just-expired isolate collapse into ONE five-query read instead of N.
 */
let platformConfigInFlight: {
  database: D1Database;
  generation: number;
  deadlineAt: number;
  promise: Promise<ResolvedPlatformConfig>;
} | null = null;

/** Exported for tests only. */
export function __resetPlatformConfigCacheForTest(): void {
  platformConfigCache = null;
  platformConfigInFlight = null;
  platformConfigCacheGeneration += 1;
}

/**
 * Drops the per-isolate cache. Called after every write that can change a resolved value so the
 * writing isolate observes its own write immediately. Other isolates converge within the TTL.
 *
 * Module-private: every writer of the data behind `ResolvedPlatformConfig` lives in this file
 * (`savePlatformIntegrationConfig`, `completeSetupWithConfig`). If a writer is ever added
 * elsewhere it must export this and call it — see `.claude/rules/44-dual-write-migration-enumerate-writers.md`.
 */
function invalidatePlatformConfigCache(): void {
  platformConfigCache = null;
  // Any read already in flight started before this write, so its result is stale: revoke its
  // right to publish, and make the next caller start a fresh read rather than join it.
  platformConfigInFlight = null;
  platformConfigCacheGeneration += 1;
}

/** Cache TTL in ms. `0` disables caching entirely (every call re-reads D1). */
export function resolvePlatformConfigCacheMs(env: Env): number {
  const configured = Number(env.PLATFORM_CONFIG_CACHE_MS ?? DEFAULT_PLATFORM_CONFIG_CACHE_MS);
  return Number.isFinite(configured) && configured >= 0
    ? Math.min(configured, DEFAULT_PLATFORM_CONFIG_CACHE_MS)
    : DEFAULT_PLATFORM_CONFIG_CACHE_MS;
}

/**
 * Resolves the platform integration config, serving a per-isolate cached copy when one is live.
 *
 * Costs five D1 round-trips on a miss for the legacy fields; 0 on a hit. Callers that need several projections of the
 * config (`createAuth` needs three) should resolve once and use the `select*` helpers below
 * rather than calling the `get*` wrappers repeatedly.
 *
 * A failed read is deliberately NOT cached: caching a fail-closed default would mean caching
 * "no OAuth configured", which would disable every social login for a full TTL — strictly
 * worse than re-reading. A rejected read therefore propagates and populates nothing.
 */
export async function resolvePlatformConfig(
  env: Env,
  now: number = Date.now(),
  readTimeoutCeilingMs = MAX_CONFIG_READ_TIMEOUT_MS
): Promise<ResolvedPlatformConfig> {
  const fields = (['github', 'google', 'googleInfrastructure', 'gitlab'] as const).flatMap(
    (provider) =>
      (provider === 'gitlab'
        ? ['host', 'clientId', 'clientSecret']
        : ['clientId', 'clientSecret']
      ).map((field) => ({
        provider,
        field,
        name: `integration.${provider}.${field}` as AdminSettingName,
      }))
  );
  const settings = await resolveAdminSettingDetailsMany(env, [
    ...fields.map((item) => item.name),
    'performance.configReadTimeoutMs',
  ]);
  const timeoutMs = Math.min(
    readTimeoutCeilingMs,
    Number(settings.at(-1)?.value ?? DEFAULT_CONFIG_READ_TIMEOUT_MS)
  );
  const legacy = await resolveLegacyPlatformConfig(env, now, timeoutMs);
  const config = structuredClone(legacy);
  fields.forEach(({ provider, field }, index) => {
    const setting = settings[index];
    if (!setting) throw new Error('Platform settings are unavailable.');
    const source = platformSourceFromSetting(setting.source);
    (config[provider] as unknown as Record<string, ResolvedPlatformValue>)[field] = {
      value: typeof setting.value === 'string' ? setting.value : null,
      source,
      updatedAt: setting.updatedAt,
      updatedBy: setting.updatedBy,
    };
  });
  return config;
}

async function resolveLegacyPlatformConfig(
  env: Env,
  now: number = Date.now(),
  timeoutMs = DEFAULT_CONFIG_READ_TIMEOUT_MS,
  joinAttempt = 0
): Promise<ResolvedPlatformConfig> {
  // A missing binding is NOT a usable cache key: `undefined === undefined` would make every
  // database-less env share one entry. Such an env also resolves purely from `env` values
  // (`readSetting` / `resolveSecret` short-circuit when there is no `prepare`), so there is
  // nothing to save by caching it.
  //
  // The key MUST be the stable per-isolate binding, not `env.DATABASE` itself: the Worker
  // `fetch` entry point hands every request a fresh request-scoped D1 session facade
  // (`lib/d1-session.ts`), and keying on the facade would miss this cache on EVERY request
  // and pay the five-round-trip read below each time. `resolveD1BindingIdentity` unwraps the
  // facade; it returns a raw binding unchanged. Reads still go through `env.DATABASE`, so a
  // cache miss is served by the caller's session.
  const database = isCacheableBinding(env.DATABASE) ? resolveD1BindingIdentity(env.DATABASE) : null;

  const cached = platformConfigCache;
  if (database && cached && cached.database === database && now < cached.expiresAt) {
    return cached.config;
  }

  const ttl = resolvePlatformConfigCacheMs(env);
  if (!database || ttl <= 0) {
    const config = await withDeadline(() => readPlatformConfigFromStore(env), timeoutMs);
    if (cached && cached.database === database) {
      // Caching is off for this binding — do not let a previous entry linger.
      platformConfigCache = null;
    }
    return config;
  }

  // Join a read already in flight for this same binding and generation rather than issuing a
  // second identical five-query burst.
  const joinable = platformConfigInFlight;
  if (
    joinable &&
    joinable.database === database &&
    joinable.generation === platformConfigCacheGeneration &&
    Date.now() < joinable.deadlineAt &&
    // Do not inherit a longer caller's budget. Replacing the flight revokes its
    // publication rights through the existing identity/generation checks below.
    joinable.deadlineAt <= Date.now() + timeoutMs &&
    joinAttempt < MAX_PLATFORM_CONFIG_JOIN_ATTEMPTS
  ) {
    // Joined under this request's own timer, and resumed in its own turn (lib/shared-flight.ts):
    // on celld a flight whose starter's client went away never settles, and a plain await would
    // also run the rest of this request as part of the starter's.
    const joined = await settleSharedFlight(joinable.promise, joinable.deadlineAt);
    if (joined.abandoned) {
      // The first caller to notice drops the dead flight and starts the replacement read; the
      // other waiters, woken by their own timers just after, join that one.
      if (platformConfigInFlight === joinable) platformConfigInFlight = null;
      return resolveLegacyPlatformConfig(env, Date.now(), timeoutMs, joinAttempt + 1);
    }
    if (
      platformConfigCacheGeneration !== joinable.generation ||
      platformConfigInFlight !== joinable
    )
      return resolveLegacyPlatformConfig(env, Date.now(), timeoutMs, joinAttempt + 1);
    return joined.value;
  }

  // Past the attempt bound (flights kept being abandoned or revoked): one read of our own, not
  // registered and not published, so it cannot displace another request's live flight. Like the
  // starter and joiner paths, it never returns a read a write revoked while it was pending. It
  // cannot retry (that is what the bound stops), so it fails the same way a read that outlived
  // its deadline does: config unavailable for this request, which the caller may retry.
  if (joinAttempt >= MAX_PLATFORM_CONFIG_JOIN_ATTEMPTS) {
    const fallbackGeneration = platformConfigCacheGeneration;
    const config = await withDeadline(() => readPlatformConfigFromStore(env), timeoutMs);
    if (platformConfigCacheGeneration !== fallbackGeneration) {
      throw new IoTimeoutError('Platform configuration changed while it was being read');
    }
    return config;
  }

  const generation = platformConfigCacheGeneration;
  const promise = withDeadline(() => readPlatformConfigFromStore(env), timeoutMs);
  const deadlineAt = Date.now() + timeoutMs;
  platformConfigInFlight = { database, generation, deadlineAt, promise };

  try {
    const config = await promise;
    if (platformConfigInFlight?.promise !== promise)
      return resolveLegacyPlatformConfig(env, Date.now(), timeoutMs, joinAttempt + 1);
    if (Date.now() >= deadlineAt)
      throw new IoTimeoutError('Platform configuration read exceeded its deadline');
    if (platformConfigCacheGeneration === generation) {
      // No write landed while we were reading, so this result is still current: publish it.
      platformConfigCache = { database, config, expiresAt: now + ttl };
    }
    if (platformConfigCacheGeneration !== generation)
      return resolveLegacyPlatformConfig(env, Date.now(), timeoutMs, joinAttempt + 1);
    return config;
  } finally {
    if (platformConfigInFlight?.promise === promise) {
      platformConfigInFlight = null;
    }
  }
}

function isCacheableBinding(database: D1Database | undefined): database is D1Database {
  return typeof database?.prepare === 'function';
}

async function readPlatformConfigFromStore(env: Env): Promise<ResolvedPlatformConfig> {
  // Phase 1 OAuth fields are overlaid by the shared resolver. Read only the
  // app/webhook/feedback fields that remain outside that registry here.
  const [githubAppId, githubAppPrivateKey, githubAppSlug, githubWebhookSecret, feedbackProjectId] =
    await Promise.all([
      resolveSetting(env, SETTING_KEYS.githubAppId, ENV_KEYS.githubAppId),
      resolveSecret(env, 'github', SECRET_KINDS.githubAppPrivateKey, ENV_KEYS.githubAppPrivateKey),
      resolveSetting(env, SETTING_KEYS.githubAppSlug, ENV_KEYS.githubAppSlug),
      resolveSecret(env, 'github', SECRET_KINDS.githubWebhookSecret, ENV_KEYS.githubWebhookSecret),
      resolveSetting(env, SETTING_KEYS.feedbackProjectId, ENV_KEYS.feedbackProjectId),
    ]);
  const empty: ResolvedPlatformValue = {
    value: null,
    source: 'unset',
    updatedAt: null,
    updatedBy: null,
  };

  return {
    github: {
      clientId: { ...empty },
      clientSecret: { ...empty },
      appId: githubAppId,
      appPrivateKey: githubAppPrivateKey,
      appSlug: githubAppSlug,
      webhookSecret: githubWebhookSecret,
    },
    google: {
      clientId: { ...empty },
      clientSecret: { ...empty },
    },
    googleInfrastructure: {
      clientId: { ...empty },
      clientSecret: { ...empty },
    },
    gitlab: {
      host: { ...empty },
      clientId: { ...empty },
      clientSecret: { ...empty },
    },
    feedback: {
      projectId: feedbackProjectId,
    },
  };
}

/**
 * First-run setup is over once it was completed, or once the install has an owner.
 *
 * Installs that predate the setup wizard (#1528) already had a superadmin but never wrote
 * `setup.completed`, so `/setup` stayed open behind `SETUP_TOKEN` and was used on 2026-11-12 to
 * take over production. An active superadmin can change every integration in Admin, so setup has
 * nothing left to do; the row is written then, so a later role change cannot reopen it.
 * `SETUP_FORCE` stays the explicit lockout-recovery override.
 */
export async function isSetupCompleted(env: Env): Promise<boolean> {
  const forced = env.SETUP_FORCE === 'true';
  if (forced) return false;
  const row = await readSetting(env, SETUP_COMPLETED_SETTING_KEY);
  if (row.value === 'true') return true;
  const owner = await env.DATABASE.prepare(
    `SELECT id FROM users WHERE role = 'superadmin' AND status = 'active' AND id != ?
     ORDER BY created_at, id LIMIT 1`
  )
    .bind(SYSTEM_USER_ID)
    .first<{ id: string }>();
  if (!owner) return false;
  try {
    await setSetupCompleted(env, owner.id);
  } catch (err) {
    // Setup is closed either way; a failed write only means the next check writes again.
    log.error('platform-config.setup_completed_write_failed', {
      ownerId: owner.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return true;
}

export async function setSetupCompleted(env: Env, updatedBy?: string): Promise<void> {
  await writeSetting(env, SETUP_COMPLETED_SETTING_KEY, 'true', creatorId(updatedBy));
}
