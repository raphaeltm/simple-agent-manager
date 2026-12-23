/**
 * MCP tools that delete and reorganise project library files: `delete_library_file`,
 * `delete_library_files`, `update_library_file`. Content replacement stays
 * `replace_library_file` (`library-replace-tool.ts`).
 *
 * Authorization, in order: the workspace MCP-token lifecycle gate (`authenticateMcpRequest`,
 * every tool); the caller's CURRENT `project:update` capability, re-read from D1 per call
 * (`denyWhenMcpActorLacksCurrentProjectCapability`), the capability the REST routes in
 * `routes/library.ts` require; then every file lookup and write carries `project_id = ?`, so a
 * file of another project is "not found" and never touched. Debug packages answer "not found"
 * to tokens without the Operations read grant, as they do for list and download.
 *
 * Every delete and update writes a structured audit log line naming the project, file ids,
 * paths, sizes, and the calling task, chat session and workspace.
 */
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { resolveAdminSettingDetailsMany } from '../../services/admin-settings';
import { DEFAULT_LIBRARY_MCP_BULK_DELETE_MAX_FILES } from '../../services/admin-settings-library-definitions';
import {
  deleteFile,
  getFile,
  getMaxTagsPerFile,
  updateTags,
  validateDirectory,
} from '../../services/file-library';
import {
  deleteLibraryFilesInChunks,
  type LibraryDeleteCandidate,
  selectLibraryFilesForDeletion,
} from '../../services/file-library-bulk-delete';
import { validateFilename, validateTag } from '../../services/file-library-config';
import { moveFile } from '../../services/file-library-directories';
import { updateFileDescription } from '../../services/file-library-metadata';
import {
  DEBUG_PACKAGE_DIRECTORY_PREFIX,
  isDebugPackageDirectory,
  mcpDebugPackageFileAccess,
  mcpDebugPackageGrant,
} from '../../services/fleet-ops/debug-package-access';
import {
  INVALID_PARAMS,
  jsonRpcError,
  type JsonRpcResponse,
  jsonRpcSuccess,
  mapServiceError,
  type McpTokenData,
  resolveSessionId,
} from './_helpers';
import { denyWhenMcpActorLacksCurrentProjectCapability } from './orchestration-authority';

const NOT_FOUND = 'File not found in library';

type AppDb = ReturnType<typeof drizzle<typeof schema>>;

function textResult(requestId: string | number | null, value: unknown): JsonRpcResponse {
  return jsonRpcSuccess(requestId, {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  });
}

const filePath = (file: { directory: string; filename: string }) =>
  `${file.directory}${file.filename}`;

/** Who made the change, for the audit log. */
async function auditActor(env: Env, tokenData: McpTokenData) {
  const chatSessionId =
    tokenData.chatSessionId ??
    (tokenData.workspaceId ? await resolveSessionId(env, tokenData.workspaceId) : null);
  return {
    projectId: tokenData.projectId,
    userId: tokenData.userId,
    taskId: tokenData.taskId || null,
    chatSessionId,
    agentSessionId: tokenData.agentSessionId ?? null,
    workspaceId: tokenData.workspaceId || null,
  };
}

/** The common gate: database handle, or the JSON-RPC refusal. */
async function authorize(
  requestId: string | number | null,
  env: Env,
  tokenData: McpTokenData,
  toolName: string
): Promise<{ db: AppDb } | { refusal: JsonRpcResponse }> {
  const db = drizzle(env.DATABASE, { schema });
  const refusal = await denyWhenMcpActorLacksCurrentProjectCapability(
    requestId,
    db,
    tokenData,
    'project:update',
    toolName
  );
  return refusal ? { refusal } : { db };
}

/** Load one visible file of the caller's project, or null (missing, foreign, or hidden). */
async function loadVisibleFile(db: AppDb, env: Env, tokenData: McpTokenData, fileId: string) {
  try {
    const { file, tags } = await getFile(db, tokenData.projectId, fileId);
    if ((await mcpDebugPackageFileAccess(env, tokenData, file.directory)) === 'denied') {
      return null;
    }
    return { file, tags };
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
}

function readFileId(params: Record<string, unknown>): string | null {
  return typeof params.fileId === 'string' && params.fileId.trim() ? params.fileId.trim() : null;
}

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

    await deleteFile(gate.db, env.R2, tokenData.projectId, fileId);
    const { file } = found;
    log.info('mcp.library_file.deleted', {
      ...(await auditActor(env, tokenData)),
      tool: 'delete_library_file',
      files: [{ fileId, path: filePath(file), sizeBytes: file.sizeBytes }],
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

    const selection = await selectLibraryFilesForDeletion(
      gate.db,
      tokenData.projectId,
      {
        fileIds: parsed.fileIds,
        directory: parsed.directory,
        recursive: parsed.recursive,
        createdBefore: parsed.createdBefore,
        uploadSource: parsed.uploadSource,
        excludeDirectoryPrefix: mayReadDebugPackages ? undefined : DEBUG_PACKAGE_DIRECTORY_PREFIX,
      },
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
    const deletedIds = await deleteLibraryFilesInChunks(
      gate.db,
      env.R2,
      tokenData.projectId,
      selection.files.map((file) => file.id),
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
    return textResult(requestId, {
      ...summary,
      deletedCount: deleted.length,
      deletedBytes: deleted.reduce((sum, file) => sum + file.sizeBytes, 0),
      // Selected but gone by the time the delete ran (another caller deleted them first).
      alreadyGoneIds: selection.files.map((f) => f.id).filter((id) => !deletedIds.includes(id)),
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

// ─── update_library_file ─────────────────────────────────────────────────────

function readTagList(value: unknown, name: string, max: number): string[] | undefined | string {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((tag) => typeof tag === 'string')) {
    return `${name} must be an array of strings`;
  }
  if (value.length > max) return `${name} may list at most ${max} tags`;
  return value as string[];
}

export async function handleUpdateLibraryFile(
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
  for (const key of ['directory', 'filename'] as const) {
    if (params[key] !== undefined && (typeof params[key] !== 'string' || !params[key].trim())) {
      return jsonRpcError(requestId, INVALID_PARAMS, `${key} must be a non-empty string`);
    }
  }
  if (
    params.description !== undefined &&
    params.description !== null &&
    typeof params.description !== 'string'
  ) {
    return jsonRpcError(requestId, INVALID_PARAMS, 'description must be a string or null');
  }
  const maxTags = getMaxTagsPerFile(env);
  const addTags = readTagList(params.addTags, 'addTags', maxTags);
  const removeTags = readTagList(params.removeTags, 'removeTags', maxTags);
  if (typeof addTags === 'string') return jsonRpcError(requestId, INVALID_PARAMS, addTags);
  if (typeof removeTags === 'string') return jsonRpcError(requestId, INVALID_PARAMS, removeTags);

  const directory = params.directory as string | undefined;
  const filename = (params.filename as string | undefined)?.trim();
  // An empty string or null clears the description.
  const description =
    params.description === undefined
      ? undefined
      : params.description === null || (params.description as string).trim() === ''
        ? null
        : (params.description as string);
  const moving = directory !== undefined || filename !== undefined;
  const tagging = (addTags?.length ?? 0) > 0 || (removeTags?.length ?? 0) > 0;
  if (!moving && description === undefined && !tagging) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'Nothing to update: provide directory, filename, description, addTags or removeTags'
    );
  }

  try {
    const gate = await authorize(requestId, env, tokenData, 'update_library_file');
    if ('refusal' in gate) return gate.refusal;
    const found = await loadVisibleFile(gate.db, env, tokenData, fileId);
    if (!found) return jsonRpcError(requestId, INVALID_PARAMS, NOT_FOUND);
    const before = found.file;

    // Validate every requested change before the first write, so a bad tag or name cannot
    // leave the file half updated. Only a destination collision is found during the move.
    const target = directory !== undefined ? validateDirectory(directory, env) : before.directory;
    if (filename !== undefined) validateFilename(filename, env);
    for (const tag of addTags ?? []) validateTag(tag, env);
    const remaining = new Set(found.tags.map((tag) => tag.tag));
    for (const tag of removeTags ?? []) remaining.delete(tag);
    for (const tag of addTags ?? []) remaining.add(tag);
    if (remaining.size > maxTags) {
      return jsonRpcError(
        requestId,
        INVALID_PARAMS,
        `File would exceed maximum of ${maxTags} tags`
      );
    }

    let after = before;
    if (moving) {
      if (
        isDebugPackageDirectory(target) &&
        !isDebugPackageDirectory(before.directory) &&
        (await mcpDebugPackageGrant(env, tokenData)) === null
      ) {
        return jsonRpcError(requestId, INVALID_PARAMS, 'Invalid directory path');
      }
      after = await moveFile(gate.db, env, tokenData.projectId, fileId, {
        directory: target,
        filename,
      });
    }
    if (description !== undefined) {
      await updateFileDescription(gate.db, tokenData.projectId, fileId, description);
    }
    const tags = tagging
      ? await updateTags(
          gate.db,
          env,
          tokenData.projectId,
          fileId,
          { add: addTags, remove: removeTags },
          'agent'
        )
      : found.tags;

    const finalDescription = description !== undefined ? description : before.description;
    log.info('mcp.library_file.updated', {
      ...(await auditActor(env, tokenData)),
      tool: 'update_library_file',
      fileId,
      sizeBytes: before.sizeBytes,
      fromPath: filePath(before),
      toPath: filePath(after),
      descriptionChanged: description !== undefined,
      descriptionCleared: description === null,
      addedTags: addTags ?? [],
      removedTags: removeTags ?? [],
    });
    return textResult(requestId, {
      fileId,
      directory: after.directory,
      filename: after.filename,
      path: filePath(after),
      previousPath: filePath(before),
      description: finalDescription,
      tags: tags.map((tag) => tag.tag),
      sizeBytes: before.sizeBytes,
    });
  } catch (err) {
    return mapServiceError(requestId, err, {
      notFoundMessage: NOT_FOUND,
      fallbackPrefix: 'Failed to update library file',
      logTag: 'mcp.update_library_file.error',
      logCtx: { projectId: tokenData.projectId, fileId },
    });
  }
}
