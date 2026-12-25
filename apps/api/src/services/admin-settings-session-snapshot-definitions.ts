import { type AdminSettingDefinition, integerDefinition } from './admin-setting-definitions';

export const DEFAULT_SESSION_SNAPSHOT_UNCOMPRESSED_MAX_MB = 2048;
/** Also the most a snapshot manifest may claim (`snapshotUncompressedCeilingBytes` in the VM agent). */
export const MAX_SESSION_SNAPSHOT_UNCOMPRESSED_MB = 16_384;

export type SessionSnapshotSettingName = 'sessionSnapshots.uncompressedMaxMb';

export const SESSION_SNAPSHOT_SETTINGS: readonly AdminSettingDefinition[] = [
  integerDefinition(
    'sessionSnapshots.uncompressedMaxMb',
    DEFAULT_SESSION_SNAPSHOT_UNCOMPRESSED_MAX_MB,
    'Operations',
    'Most megabytes of files outside the repository that one sleep save can hold before compression, which is also the most a wake writes back to disk. The saved copy itself is limited by SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES.',
    { min: 256, max: MAX_SESSION_SNAPSHOT_UNCOMPRESSED_MB }
  ),
];
