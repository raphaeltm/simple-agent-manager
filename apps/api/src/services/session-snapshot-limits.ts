/**
 * How big one sleep save may be and how long a sleeping chat stays wakeable.
 *
 * The one resolver every consumer reads (rule 24): the upload routes, the completion check, the
 * expiry stamps, the sleep instructions and the sizes sent to the VM agent. Precedence for each
 * value: the admin setting once an admin has saved it, then the older Worker variable, then the
 * default.
 *
 * When the size cannot be read, the value this Worker read last is used, then the variable or
 * the default. When the retention cannot be read, a save is stamped with the longest time it may
 * be kept, never with a remembered value that an admin may have raised since: a save kept too
 * long costs storage, a save stamped too short is deleted for good.
 */
import type * as schema from '../db/schema';
import type { Env } from '../env';
import { resolveD1BindingIdentity } from '../lib/d1-session';
import { log } from '../lib/logger';
import { parsePositiveInt } from '../lib/route-helpers';
import { resolveAdminSettingDetails } from './admin-settings-resolution';
import {
  DEFAULT_SESSION_SNAPSHOT_SAVE_MAX_MB,
  DEFAULT_SESSION_SNAPSHOT_TTL_DAYS,
  legacySessionSnapshotSaveMaxBytes,
  MAX_SESSION_SNAPSHOT_TTL_DAYS,
  type SessionSnapshotSettingName,
} from './admin-settings-session-snapshot-definitions';
import { resolveR2ObjectUrlSigner } from './r2-s3-client';
import {
  getSessionSnapshotConfig,
  manifestArtifactSize,
  type SessionSnapshotTransferConfig,
} from './session-snapshot-artifacts';

const BYTES_PER_MB = 1024 * 1024;

export interface SessionSnapshotLimits {
  /** Days a sleeping chat stays wakeable; stamped into `expires_at` when the save is written. */
  ttlDays: number;
  /**
   * False when the retention could not be read. `ttlDays` is then the longest a save may be
   * kept: right for a stamp, wrong to quote to anyone as how long their save lasts.
   */
  ttlDaysKnown: boolean;
  /** Most bytes the HOME archive and the WIP bundle may take together, after compression. */
  totalBudgetBytes: number;
  /** Most bytes one saved file may take. Follows the save limit unless the variable sets it. */
  entryThresholdBytes: number;
}

export type SessionSnapshotConfig = SessionSnapshotTransferConfig & SessionSnapshotLimits;

/** What an admin saved for one setting, or that nothing is saved, or that it could not be read. */
type SavedSetting = { read: true; value: number | undefined } | { read: false };

/** The save size this Worker read last, per database. Kept for the size only. */
const lastSaveMax = new WeakMap<object, SavedSetting>();

/**
 * Only what an admin saved: a value that came from the variable or the default counts as none.
 * Each setting is read by itself, so one unreadable setting does not hide the other. Both reads
 * share the settings cache, so this costs at most one database read a minute.
 */
async function savedSetting(env: Env, name: SessionSnapshotSettingName): Promise<SavedSetting> {
  try {
    const setting = await resolveAdminSettingDetails(env, name);
    return {
      read: true,
      value:
        setting.source === 'database' && typeof setting.value === 'number'
          ? setting.value
          : undefined,
    };
  } catch (error) {
    log.warn('session_snapshot.limits_unavailable', {
      setting: name,
      error: error instanceof Error ? error.message : String(error),
    });
    return { read: false };
  }
}

/** The saved size, or the one read last when it cannot be read now. */
async function savedSaveMax(env: Env): Promise<SavedSetting> {
  const database = resolveD1BindingIdentity(env.DATABASE);
  const saved = await savedSetting(env, 'sessionSnapshots.saveMaxMb');
  if (!database) return saved;
  if (!saved.read) return lastSaveMax.get(database) ?? saved;
  lastSaveMax.set(database, saved);
  return saved;
}

export async function resolveSessionSnapshotLimits(env: Env): Promise<SessionSnapshotLimits> {
  const [saveMax, keepDays] = await Promise.all([
    savedSaveMax(env),
    savedSetting(env, 'sessionSnapshots.keepDays'),
  ]);
  const variableTtlDays = parsePositiveInt(
    env.SESSION_SNAPSHOT_TTL_DAYS,
    DEFAULT_SESSION_SNAPSHOT_TTL_DAYS
  );
  const configuredBudgetBytes =
    saveMax.read && saveMax.value !== undefined
      ? saveMax.value * BYTES_PER_MB
      : (legacySessionSnapshotSaveMaxBytes(env.SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES) ??
        DEFAULT_SESSION_SNAPSHOT_SAVE_MAX_MB * BYTES_PER_MB);
  // A self-hosted box without its own store key takes each artifact as one request to the box,
  // which has a fixed size limit. A save limit above it could never be uploaded.
  const totalBudgetBytes = Math.min(
    configuredBudgetBytes,
    resolveR2ObjectUrlSigner(env)?.maxPutBytes ?? configuredBudgetBytes
  );
  return {
    ttlDays: keepDays.read
      ? (keepDays.value ?? variableTtlDays)
      : Math.max(MAX_SESSION_SNAPSHOT_TTL_DAYS, variableTtlDays),
    ttlDaysKnown: keepDays.read,
    totalBudgetBytes,
    entryThresholdBytes: parsePositiveInt(
      env.SESSION_SNAPSHOT_ENTRY_THRESHOLD_BYTES,
      totalBudgetBytes
    ),
  };
}

/**
 * The most bytes the artifacts of one capture may take: the limit `prepare` gave the agent for
 * that capture. A capture can run for minutes, and Workers each hold the settings for up to a
 * minute, so the limit read now can differ from the one the agent packed for; a save that fit
 * its limit must not be refused at upload. The recorded value was resolved by this Worker, never
 * supplied by the agent. A capture prepared before the limit was recorded has none, and is
 * checked against the limit as it is now.
 */
export async function resolveSessionSnapshotCaptureBudgetBytes(
  env: Env,
  capture: Pick<schema.SessionSnapshot, 'captureBudgetBytes'>
): Promise<number> {
  const recorded = capture.captureBudgetBytes;
  if (typeof recorded === 'number' && Number.isSafeInteger(recorded) && recorded > 0) {
    return recorded;
  }
  return (await resolveSessionSnapshotLimits(env)).totalBudgetBytes;
}

/** The whole snapshot config a VM agent receives from `prepare`. */
export async function resolveSessionSnapshotConfig(env: Env): Promise<SessionSnapshotConfig> {
  return { ...getSessionSnapshotConfig(env), ...(await resolveSessionSnapshotLimits(env)) };
}

/**
 * The config a VM agent receives when it restores a save. The agent refuses a download larger
 * than `totalBudgetBytes` and, in an uncompressed archive, a file larger than
 * `entryThresholdBytes`. A save made under a larger limit must still be offered at its own size:
 * lowering the setting applies to new saves and never strands one that already exists (rule 71).
 * No file in an archive is larger than the archive, so the stored size bounds both.
 */
export async function resolveSessionSnapshotRestoreConfig(
  env: Env,
  snapshot: Pick<schema.SessionSnapshot, 'manifestJson'>
): Promise<SessionSnapshotConfig> {
  const config = await resolveSessionSnapshotConfig(env);
  const stored = Math.max(
    manifestArtifactSize(snapshot.manifestJson, 'home') ?? 0,
    manifestArtifactSize(snapshot.manifestJson, 'wip') ?? 0
  );
  return {
    ...config,
    totalBudgetBytes: Math.max(config.totalBudgetBytes, stored),
    entryThresholdBytes: Math.max(config.entryThresholdBytes, stored),
  };
}
