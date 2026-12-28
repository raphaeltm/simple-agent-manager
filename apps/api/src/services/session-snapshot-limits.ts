/**
 * How big one sleep save may be and how long a sleeping chat stays wakeable.
 *
 * The one resolver every consumer reads (rule 24): the upload routes, the completion check, the
 * expiry stamps, the sleep instructions and the sizes sent to the VM agent. Precedence for each
 * value: the admin setting once an admin has saved it, then the older Worker variable, then the
 * default. A settings read that fails falls back to the variable or the default and is logged,
 * so an unreadable setting cannot keep a machine awake or a chat asleep.
 */
import type * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { parsePositiveInt } from '../lib/route-helpers';
import { resolveAdminSettingDetailsMany } from './admin-settings-resolution';
import {
  DEFAULT_SESSION_SNAPSHOT_SAVE_MAX_MB,
  DEFAULT_SESSION_SNAPSHOT_TTL_DAYS,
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
  /** Most bytes the HOME archive and the WIP bundle may take together, after compression. */
  totalBudgetBytes: number;
  /** Most bytes one saved file may take. Follows the save limit unless the variable sets it. */
  entryThresholdBytes: number;
}

export type SessionSnapshotConfig = SessionSnapshotTransferConfig & SessionSnapshotLimits;

interface SavedLimits {
  saveMaxMb?: number;
  keepDays?: number;
}

/** Only what an admin saved. A value that came from the variable or the default is ignored here. */
async function savedLimits(env: Env): Promise<SavedLimits> {
  try {
    const [saveMax, keepDays] = await resolveAdminSettingDetailsMany(env, [
      'sessionSnapshots.saveMaxMb',
      'sessionSnapshots.keepDays',
    ]);
    return {
      saveMaxMb:
        saveMax?.source === 'database' && typeof saveMax.value === 'number'
          ? saveMax.value
          : undefined,
      keepDays:
        keepDays?.source === 'database' && typeof keepDays.value === 'number'
          ? keepDays.value
          : undefined,
    };
  } catch (error) {
    log.warn('session_snapshot.limits_unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

export async function resolveSessionSnapshotLimits(env: Env): Promise<SessionSnapshotLimits> {
  const saved = await savedLimits(env);
  const configuredBudgetBytes =
    saved.saveMaxMb !== undefined
      ? saved.saveMaxMb * BYTES_PER_MB
      : parsePositiveInt(
          env.SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES,
          DEFAULT_SESSION_SNAPSHOT_SAVE_MAX_MB * BYTES_PER_MB
        );
  // A self-hosted box without its own store key takes each artifact as one request to the box,
  // which has a fixed size limit. A save limit above it could never be uploaded.
  const totalBudgetBytes = Math.min(
    configuredBudgetBytes,
    resolveR2ObjectUrlSigner(env)?.maxPutBytes ?? configuredBudgetBytes
  );
  return {
    ttlDays:
      saved.keepDays ??
      parsePositiveInt(env.SESSION_SNAPSHOT_TTL_DAYS, DEFAULT_SESSION_SNAPSHOT_TTL_DAYS),
    totalBudgetBytes,
    entryThresholdBytes: parsePositiveInt(
      env.SESSION_SNAPSHOT_ENTRY_THRESHOLD_BYTES,
      totalBudgetBytes
    ),
  };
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
