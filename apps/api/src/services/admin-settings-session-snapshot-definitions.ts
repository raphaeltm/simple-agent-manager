import { type AdminSettingDefinition, integerDefinition } from './admin-setting-definitions';

export const DEFAULT_SESSION_SNAPSHOT_UNCOMPRESSED_MAX_MB = 2048;

export type SessionSnapshotSettingName = 'sessionSnapshots.uncompressedMaxMb';

export const SESSION_SNAPSHOT_SETTINGS: readonly AdminSettingDefinition[] = [
  integerDefinition(
    'sessionSnapshots.uncompressedMaxMb',
    DEFAULT_SESSION_SNAPSHOT_UNCOMPRESSED_MAX_MB,
    'Operations',
    'Most megabytes of files outside the repository that one sleep reads and one wake writes back, before compression. The saved copy itself is limited by SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES.',
    { min: 256, max: 16384 }
  ),
];
