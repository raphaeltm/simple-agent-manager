import { type AdminSettingDefinition, integerDefinition } from './admin-setting-definitions';

/** Whole-file AES-GCM needs plaintext and ciphertext concurrently in a 128 MiB isolate. */
export const LIBRARY_MULTIPART_DEFAULTS = {
  fileMaxBytes: 50 * 1024 * 1024,
  overheadMaxBytes: 64 * 1024,
  maxParts: 16,
  maxHeaderBytes: 8192,
  readTimeoutMs: 120_000,
} as const;
/** Upper bound an operator may set `library.multipartReadTimeoutMs` to. */
export const LIBRARY_MULTIPART_READ_TIMEOUT_MAX_MS = 600_000;
export type LibrarySettingName =
  | `library.multipart${
      'FileMaxBytes' | 'OverheadMaxBytes' | 'MaxParts' | 'MaxHeaderBytes' | 'ReadTimeoutMs'}`
  | 'library.mcpBulkDeleteMaxFiles';

/**
 * Most files one `delete_library_files` MCP call may delete or preview. Each call deletes in
 * chunks under the D1 bind limit (four round trips per chunk), so 500 files is about 24 round
 * trips; the 10,000-file project cap clears in 20 calls.
 */
export const DEFAULT_LIBRARY_MCP_BULK_DELETE_MAX_FILES = 500;
/** One R2 batch delete takes at most 1,000 keys; keep the per-call cap within that scale. */
export const LIBRARY_MCP_BULK_DELETE_MAX_FILES_CEILING = 1000;

export const LIBRARY_SETTINGS: AdminSettingDefinition[] = [
  integerDefinition(
    'library.multipartFileMaxBytes',
    LIBRARY_MULTIPART_DEFAULTS.fileMaxBytes,
    'Operations',
    'Browser Library upload/replacement file ceiling in bytes, also constrained by LIBRARY_UPLOAD_MAX_BYTES. Maximum 50 MiB preserves memory for unchanged whole-file encryption.',
    { min: 1, max: LIBRARY_MULTIPART_DEFAULTS.fileMaxBytes }
  ),
  integerDefinition(
    'library.multipartOverheadMaxBytes',
    LIBRARY_MULTIPART_DEFAULTS.overheadMaxBytes,
    'Operations',
    'Additional browser multipart wire bytes beyond the file ceiling; also limits aggregate metadata before decoding.',
    { min: 1024, max: 1024 * 1024 }
  ),
  integerDefinition(
    'library.multipartMaxParts',
    LIBRARY_MULTIPART_DEFAULTS.maxParts,
    'Operations',
    'Maximum parts in one browser Library multipart request. One file and optional metadata normally use at most seven.',
    { min: 1, max: 64 }
  ),
  integerDefinition(
    'library.multipartMaxHeaderBytes',
    LIBRARY_MULTIPART_DEFAULTS.maxHeaderBytes,
    'Operations',
    'Maximum header bytes per browser Library multipart part.',
    { min: 256, max: 16 * 1024 }
  ),
  integerDefinition(
    'library.multipartReadTimeoutMs',
    LIBRARY_MULTIPART_DEFAULTS.readTimeoutMs,
    'Operations',
    'Total time to receive and parse a browser Library upload. At 50 MiB the default permits about 427 KiB/s; concurrent materializing writes in an isolate receive 429 and may retry.',
    { min: 1000, max: LIBRARY_MULTIPART_READ_TIMEOUT_MAX_MS }
  ),
  integerDefinition(
    'library.mcpBulkDeleteMaxFiles',
    DEFAULT_LIBRARY_MCP_BULK_DELETE_MAX_FILES,
    'Operations',
    'Most project Library files one delete_library_files MCP call may delete or preview. A larger match is reported as remaining for a later call.',
    { min: 1, max: LIBRARY_MCP_BULK_DELETE_MAX_FILES_CEILING }
  ),
];
