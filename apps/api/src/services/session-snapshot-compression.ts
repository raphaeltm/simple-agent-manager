/**
 * Compression of the HOME archive in a session snapshot (`home.tar`).
 *
 * The VM agent compresses only when `prepare` offers it, and says in the restore request which
 * compression it can read (`packages/vm-agent/internal/server/session_snapshot_home_writer.go`).
 * Archives saved before this existed are plain tars and restore as before.
 */
import type { Env } from '../env';
import { log } from '../lib/logger';
import { maybeJsonRecord } from '../lib/runtime-validation';
import { errors } from '../middleware/error';
import { resolveAdminSetting } from './admin-settings-resolution';
import { DEFAULT_SESSION_SNAPSHOT_UNCOMPRESSED_MAX_MB } from './admin-settings-session-snapshot-definitions';

export const SESSION_SNAPSHOT_HOME_COMPRESSION = 'zstd';

const BYTES_PER_MB = 1024 * 1024;

/** The part of the snapshot config that tells an agent it may compress HOME, and how much to read. */
export async function sessionSnapshotCompressionConfig(env: Env): Promise<{
  homeCompression: typeof SESSION_SNAPSHOT_HOME_COMPRESSION;
  uncompressedMaxBytes: number;
}> {
  let maxMb: unknown;
  try {
    maxMb = await resolveAdminSetting(env, 'sessionSnapshots.uncompressedMaxMb');
  } catch (error) {
    // A setting that cannot be read must not keep a machine awake or a chat asleep.
    log.warn('session_snapshot.uncompressed_limit_unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    homeCompression: SESSION_SNAPSHOT_HOME_COMPRESSION,
    uncompressedMaxBytes:
      (typeof maxMb === 'number' ? maxMb : DEFAULT_SESSION_SNAPSHOT_UNCOMPRESSED_MAX_MB) *
      BYTES_PER_MB,
  };
}

/**
 * Refuse a wake on an agent that cannot read this snapshot. Only an Instant container still on the
 * previous image can be that old. It would report the archive as corrupt and start without the
 * saved files; an error leaves the snapshot untouched, so a later wake gets a current container.
 */
export function requireReadableHomeCompression(
  manifest: unknown,
  agentReads: string | undefined
): void {
  const home = maybeJsonRecord(maybeJsonRecord(maybeJsonRecord(manifest)?.artifacts)?.home);
  const compression = home?.compression;
  if (typeof compression !== 'string' || compression === '') return;
  if (compression === agentReads) return;
  throw errors.serviceUnavailable(
    'This workspace runs an older SAM agent that cannot read the saved session. Retry on a current one.'
  );
}
