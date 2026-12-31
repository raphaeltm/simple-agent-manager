import { parsePositiveInt } from '../lib/route-helpers';
import { type AdminSettingDefinition, integerDefinition } from './admin-setting-definitions';

export const DEFAULT_SESSION_SNAPSHOT_UNCOMPRESSED_MAX_MB = 2048;
/** Also the most a snapshot manifest may claim (`snapshotUncompressedCeilingBytes` in the VM agent). */
export const MAX_SESSION_SNAPSHOT_UNCOMPRESSED_MB = 16_384;

/** Megabytes one sleep save may take after compression (`session-snapshot-limits.ts`). */
export const DEFAULT_SESSION_SNAPSHOT_SAVE_MAX_MB = 1024;
/**
 * The lowest an admin may set: the limit every installation ran with before this setting, so
 * nothing smaller has been run.
 */
const MIN_SESSION_SNAPSHOT_SAVE_MB = 256;
/**
 * The highest an admin may set. At the measured speeds (capture ~29 MB/s, then upload ~25 MB/s),
 * 2 GiB takes about 155 s to save, inside the final eviction capture (300 s), and about 85 s to
 * download, most of what an Instant wake has for launch plus restore (120 s), so a larger save
 * would regularly miss the wake. One upload to the store may be
 * 5 GiB, which is not the bound here. See rule 81 and the task that set it,
 * `tasks/archive/2026-12-28-sleep-save-size-admin-setting.md`.
 */
const MAX_SESSION_SNAPSHOT_SAVE_MB = 2048;

/** Days a sleeping chat's save is kept (`session-snapshot-limits.ts`). */
export const DEFAULT_SESSION_SNAPSHOT_TTL_DAYS = 7;
/**
 * A year, so a forgotten chat's save does not cost storage for ever. A save written while the
 * setting cannot be read gets at least this: kept too long costs storage, deleted too early
 * cannot be undone.
 */
export const MAX_SESSION_SNAPSHOT_TTL_DAYS = 365;

export const DEFAULT_SNAPSHOT_OBJECT_MAX_RETRY_DELAY_MS = 86_400_000;

export const DEFAULT_SLEEP_QUESTION_MINUTES = 5;
const MAX_SLEEP_QUESTION_MINUTES = 60;

export type SessionSnapshotSettingName =
  | 'sessionSnapshots.saveMaxMb'
  | 'sessionSnapshots.keepDays'
  | 'sessionSnapshots.uncompressedMaxMb'
  | 'sessionSnapshots.askAgentMinutes'
  | 'sessionSnapshots.objectCleanupMaxRetryDelayMs';

const BYTES_PER_MB = 1024 * 1024;

/**
 * The save size the older variable SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES sets, in bytes, or
 * undefined when it is unset or not a positive number. One reading for the limit that applies
 * (`resolveSessionSnapshotLimits`) and for what Admin → Settings shows.
 */
export function legacySessionSnapshotSaveMaxBytes(raw: string | undefined): number | undefined {
  const bytes = parsePositiveInt(raw, 0);
  return bytes > 0 ? bytes : undefined;
}

export const SESSION_SNAPSHOT_SETTINGS: readonly AdminSettingDefinition[] = [
  {
    ...integerDefinition(
      'sessionSnapshots.saveMaxMb',
      DEFAULT_SESSION_SNAPSHOT_SAVE_MAX_MB,
      'Operations',
      'Most megabytes one sleep save can take after compression: the agent state, the files outside the repository and the unpublished repository work together. Applies from the next save; a save already being made keeps the limit it started with, and existing saves still wake. Until a value is saved here, SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES applies if it is set, and is shown here in megabytes, rounded down. A self-hosted box without its own store key holds at most 1024.',
      { min: MIN_SESSION_SNAPSHOT_SAVE_MB, max: MAX_SESSION_SNAPSHOT_SAVE_MB }
    ),
    // The variable is in bytes and the setting in megabytes. It is shown outside the range too:
    // the limit that applies is the variable as set, so showing the default would be wrong.
    legacyEnvironment: 'SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES',
    legacyEnvironmentValue: (raw) => {
      const bytes = legacySessionSnapshotSaveMaxBytes(raw);
      return bytes === undefined ? null : Math.floor(bytes / BYTES_PER_MB);
    },
  },
  {
    ...integerDefinition(
      'sessionSnapshots.keepDays',
      DEFAULT_SESSION_SNAPSHOT_TTL_DAYS,
      'Operations',
      'Days a sleeping chat stays wakeable before its save is deleted. Applies to chats that go to sleep from now on; chats already asleep keep the date they got.',
      { min: 1, max: MAX_SESSION_SNAPSHOT_TTL_DAYS }
    ),
    // Shown outside the range too, for the same reason as the size above.
    legacyEnvironment: 'SESSION_SNAPSHOT_TTL_DAYS',
    legacyEnvironmentValue: (raw) => parsePositiveInt(raw, 0) || null,
  },
  integerDefinition(
    'sessionSnapshots.uncompressedMaxMb',
    DEFAULT_SESSION_SNAPSHOT_UNCOMPRESSED_MAX_MB,
    'Operations',
    'Most megabytes of files outside the repository that one sleep save can hold before compression, which is also the most a wake writes back to disk. The saved copy itself is limited by the sleep save size setting.',
    { min: 256, max: MAX_SESSION_SNAPSHOT_UNCOMPRESSED_MB }
  ),
  integerDefinition(
    'sessionSnapshots.objectCleanupMaxRetryDelayMs',
    DEFAULT_SNAPSHOT_OBJECT_MAX_RETRY_DELAY_MS,
    'Operations',
    'Longest delay in milliseconds between retries of expired save object cleanup. The delay grows with the cleanup entry age, with the sleep claim lease as its minimum. Failed entries retain their object keys and keep retrying automatically.',
    { min: 600_000, max: 604_800_000 }
  ),
  integerDefinition(
    'sessionSnapshots.askAgentMinutes',
    DEFAULT_SLEEP_QUESTION_MINUTES,
    'Operations',
    'Minutes an idle agent has to decide what to keep when important files do not fit in a sleep save. After that the chat sleeps without them. 0 never asks.',
    { min: 0, max: MAX_SLEEP_QUESTION_MINUTES }
  ),
];
