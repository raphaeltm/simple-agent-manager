/**
 * MCP tools `delete_library_file` and `delete_library_files`. Authorization and audit fields are
 * shared with `update_library_file` (`library-manage-shared.ts`, which documents the gates).
 */
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { resolveAdminSettingDetailsMany } from '../../services/admin-settings';
import { DEFAULT_LIBRARY_MCP_BULK_DELETE_MAX_FILES } from '../../services/admin-settings-library-definitions';
import { deleteFile, validateDirectory } from '../../services/file-library';
import {
  deleteLibraryFilesInChunks,
  type LibraryDeleteCandidate,
  type LibraryDeleteCriteria,
  libraryDeleteCriteriaConditions,
  selectLibraryFilesForDeletion,
} from '../../services/file-library-bulk-delete';
import {
  DEBUG_PACKAGE_DIRECTORY_PREFIX,
  isDebugPackageDirectory,
  mcpDebugPackageGrant,
} from '../../services/fleet-ops/debug-package-access';
import {
  INVALID_PARAMS,
  jsonRpcError,
  type JsonRpcResponse,
  mapServiceError,
  type McpTokenData,
} from './_helpers';
import {
  auditActor,
  authorize,
  filePath,
  loadVisibleFile,
  NOT_FOUND,
  readFileId,
  textResult,
} from './library-manage-shared';

// ─── delete_library_file ─────────────────────────────────────────────────────

export async function handleDeleteLibraryFile(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const fileId = readFileId(params);
  if (!fileId) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'fileId is required and must be a non-empty string'
    );
  }
  try {
    const gate = await authorize(requestId, env, tokenData, 'delete_library_file');
    if ('refusal' in gate) return gate.refusal;
    const found = await loadVisibleFile(gate.db, env, tokenData, fileId);
    if (!found) return jsonRpcError(requestId, INVALID_PARAMS, NOT_FOUND);

    const { file } = found;
    const audit = {
      ...(await auditActor(env, tokenData)),
      tool: 'delete_library_file',
      files: [{ fileId, path: filePath(file), sizeBytes: file.sizeBytes }],
    };
    // `deleteFile` removes the rows before the object, so record the attempt first: a failure
    // after the row delete still leaves an audit line.
    log.info('mcp.library_file.delete_started', audit);
    await deleteFile(gate.db, env.R2, tokenData.projectId, fileId);
    log.info('mcp.library_file.deleted', {
      ...audit,
      deletedCount: 1,
      deletedBytes: file.sizeBytes,
    });
    return textResult(requestId, {
      deleted: true,
      fileId,
      path: filePath(file),
      sizeBytes: file.sizeBytes,
    });
  } catch (err) {
    return mapServiceError(requestId, err, {
      notFoundMessage: NOT_FOUND,
      fallbackPrefix: 'Failed to delete library file',
      logTag: 'mcp.delete_library_file.error',
      logCtx: { projectId: tokenData.projectId, fileId },
    });
  }
}

// ─── delete_library_files ────────────────────────────────────────────────────

/** Parsed `delete_library_files` arguments, or the message explaining why they are invalid. */
function parseBulkDeleteParams(
  params: Record<string, unknown>,
  env: Env
):
  | {
      fileIds?: string[];
      directory?: string;
      recursive: boolean;
      createdBefore?: string;
      uploadSource?: 'user' | 'agent';
      dryRun: boolean;
      limit?: number;
    }
  | string {
  const hasIds = params.fileIds !== undefined;
  const hasDirectory = params.directory !== undefined;
  if (hasIds === hasDirectory) return 'Provide exactly one of fileIds or directory';

  let fileIds: string[] | undefined;
  if (hasIds) {
    if (
      !Array.isArray(params.fileIds) ||
      params.fileIds.length === 0 ||
      !params.fileIds.every((id) => typeof id === 'string' && id.trim())
    ) {
      return 'fileIds must be a non-empty array of file id strings';
    }
    fileIds = params.fileIds.map((id: string) => id.trim());
  }

  let directory: string | undefined;
  if (hasDirectory) {
    if (typeof params.directory !== 'string') return 'directory must be a string';
    try {
      directory = validateDirectory(params.directory, env);
    } catch {
      return 'Invalid directory path';
    }
  }
  if (params.recursive !== undefined && typeof params.recursive !== 'boolean') {
    return 'recursive must be a boolean';
  }

  let createdBefore: string | undefined;
  if (params.createdBefore !== undefined) {
    const at = typeof params.createdBefore === 'string' ? Date.parse(params.createdBefore) : NaN;
    if (Number.isNaN(at)) return 'createdBefore must be an ISO 8601 timestamp';
    createdBefore = new Date(at).toISOString();
  }

  if (params.source !== undefined && params.source !== 'user' && params.source !== 'agent') {
    return 'source must be "user" or "agent"';
  }
  if (params.dryRun !== undefined && typeof params.dryRun !== 'boolean') {
    return 'dryRun must be a boolean';
  }
  let limit: number | undefined;
  if (params.limit !== undefined) {
    if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1) {
      return 'limit must be a positive integer';
    }
    limit = params.limit;
  }
  return {
    fileIds,
    directory,
    // A folder means the folder and everything under it unless the caller says otherwise.
    recursive: params.recursive !== false,
    createdBefore,
    uploadSource: params.source as 'user' | 'agent' | undefined,
    dryRun: params.dryRun === true,
    limit,
  };
}

/** Per-call cap: the `library.mcpBulkDeleteMaxFiles` admin setting (default 500). */
async function bulkDeleteMaxFiles(env: Env): Promise<number> {
  const [setting] = await resolveAdminSettingDetailsMany(env, ['library.mcpBulkDeleteMaxFiles']);
  const value = Number(setting?.value);
  return Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_LIBRARY_MCP_BULK_DELETE_MAX_FILES;
}

const describeFile = (file: LibraryDeleteCandidate) => ({
  fileId: file.id,
  path: filePath(file),
  sizeBytes: file.sizeBytes,
  uploadSource: file.uploadSource,
  createdAt: file.createdAt,
});

export async function handleDeleteLibraryFiles(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const parsed = parseBulkDeleteParams(params, env);
  if (typeof parsed === 'string') return jsonRpcError(requestId, INVALID_PARAMS, parsed);

  try {
    const gate = await authorize(requestId, env, tokenData, 'delete_library_files');
    if ('refusal' in gate) return gate.refusal;

    const maxFiles = await bulkDeleteMaxFiles(env);
    if (parsed.fileIds && new Set(parsed.fileIds).size > maxFiles) {
      return jsonRpcError(
        requestId,
        INVALID_PARAMS,
        `At most ${maxFiles} fileIds per call; split the list across several calls`
      );
    }
    const limit = Math.min(parsed.limit ?? maxFiles, maxFiles);
    const mayReadDebugPackages = (await mcpDebugPackageGrant(env, tokenData)) !== null;
    // Without the Operations read grant, debug packages are invisible: never matched, and an
    // explicit id for one is reported as not found.
    if (!mayReadDebugPackages && parsed.directory && isDebugPackageDirectory(parsed.directory)) {
      return jsonRpcError(requestId, INVALID_PARAMS, 'Invalid directory path');
    }

    const criteria: LibraryDeleteCriteria = {
      fileIds: parsed.fileIds,
      directory: parsed.directory,
      recursive: parsed.recursive,
      createdBefore: parsed.createdBefore,
      uploadSource: parsed.uploadSource,
      excludeDirectoryPrefix: mayReadDebugPackages ? undefined : DEBUG_PACKAGE_DIRECTORY_PREFIX,
    };
    const selection = await selectLibraryFilesForDeletion(
      gate.db,
      tokenData.projectId,
      criteria,
      limit
    );
    const selectedBytes = selection.files.reduce((sum, file) => sum + file.sizeBytes, 0);
    const remainingCount = selection.matchedCount - selection.files.length;
    const summary = {
      dryRun: parsed.dryRun,
      matchedCount: selection.matchedCount,
      matchedBytes: selection.matchedBytes,
      maxFilesPerCall: maxFiles,
      remainingCount,
      remainingBytes: selection.matchedBytes - selectedBytes,
      notFoundIds: selection.notFoundIds,
    };

    if (parsed.dryRun) {
      return textResult(requestId, {
        ...summary,
        wouldDeleteCount: selection.files.length,
        wouldDeleteBytes: selectedBytes,
        files: selection.files.map(describeFile),
        note:
          remainingCount > 0
            ? `${remainingCount} more matching files are beyond this call's limit; delete these, then call again.`
            : 'Pass these fileIds to delete_library_files to delete exactly this set.',
      });
    }

    const byId = new Map(selection.files.map((file) => [file.id, file]));
    const actor = await auditActor(env, tokenData);
    const { deletedIds, error } = await deleteLibraryFilesInChunks(
      gate.db,
      env.R2,
      tokenData.projectId,
      selection.files.map((file) => file.id),
      libraryDeleteCriteriaConditions(criteria),
      (ids) => {
        const chunk = ids.flatMap((id) => {
          const file = byId.get(id);
          return file ? [{ fileId: id, path: filePath(file), sizeBytes: file.sizeBytes }] : [];
        });
        log.info('mcp.library_file.deleted', {
          ...actor,
          tool: 'delete_library_files',
          files: chunk,
          deletedCount: chunk.length,
          deletedBytes: chunk.reduce((sum, file) => sum + file.sizeBytes, 0),
        });
      }
    );
    const deleted = deletedIds.flatMap((id) => {
      const file = byId.get(id);
      return file ? [file] : [];
    });
    const deletedSet = new Set(deletedIds);
    const notDeletedIds = selection.files.map((f) => f.id).filter((id) => !deletedSet.has(id));
    if (error) {
      log.error('mcp.delete_library_files.partial', {
        ...actor,
        deletedCount: deleted.length,
        notDeletedCount: notDeletedIds.length,
        error,
      });
    }
    return textResult(requestId, {
      ...summary,
      deletedCount: deleted.length,
      deletedBytes: deleted.reduce((sum, file) => sum + file.sizeBytes, 0),
      ...(error
        ? {
            // A chunk failed: the files listed in `files` are deleted; the rest are not known
            // to be. Calling again with the same arguments is safe and finishes the job.
            partial: true,
            error: `Deletion stopped early: ${error}`,
            notDeletedIds,
          }
        : {
            // Selected but no longer matching when the delete ran (deleted, moved or changed
            // by another caller in between); they were not deleted.
            skippedIds: notDeletedIds,
          }),
      files: deleted.map(describeFile),
    });
  } catch (err) {
    return mapServiceError(requestId, err, {
      fallbackPrefix: 'Failed to delete library files',
      logTag: 'mcp.delete_library_files.error',
      logCtx: { projectId: tokenData.projectId, dryRun: parsed.dryRun },
    });
  }
}
