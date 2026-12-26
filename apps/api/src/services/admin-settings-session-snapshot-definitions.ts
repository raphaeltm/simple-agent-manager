import { type AdminSettingDefinition, integerDefinition } from './admin-setting-definitions';

export const DEFAULT_SESSION_SNAPSHOT_UNCOMPRESSED_MAX_MB = 2048;
/** Also the most a snapshot manifest may claim (`snapshotUncompressedCeilingBytes` in the VM agent). */
export const MAX_SESSION_SNAPSHOT_UNCOMPRESSED_MB = 16_384;

export const DEFAULT_SLEEP_QUESTION_MINUTES = 5;
const MAX_SLEEP_QUESTION_MINUTES = 60;

export type SessionSnapshotSettingName =
  'sessionSnapshots.uncompressedMaxMb' | 'sessionSnapshots.askAgentMinutes';

export const SESSION_SNAPSHOT_SETTINGS: readonly AdminSettingDefinition[] = [
  integerDefinition(
    'sessionSnapshots.uncompressedMaxMb',
    DEFAULT_SESSION_SNAPSHOT_UNCOMPRESSED_MAX_MB,
    'Operations',
    'Most megabytes of files outside the repository that one sleep save can hold before compression, which is also the most a wake writes back to disk. The saved copy itself is limited by SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES.',
    { min: 256, max: MAX_SESSION_SNAPSHOT_UNCOMPRESSED_MB }
  ),
  integerDefinition(
    'sessionSnapshots.askAgentMinutes',
    DEFAULT_SLEEP_QUESTION_MINUTES,
    'Operations',
    'Minutes an idle agent has to decide what to keep when important files do not fit in a sleep save. After that the chat sleeps without them. 0 never asks.',
    { min: 0, max: MAX_SLEEP_QUESTION_MINUTES }
  ),
];
