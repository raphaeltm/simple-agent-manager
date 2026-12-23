/**
 * MCP tool `update_library_file`: move, rename, describe and retag a library file. Content
 * replacement stays `replace_library_file`. Gates and audit fields: `library-manage-shared.ts`.
 */
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { resolveAdminSettingDetailsMany } from '../../services/admin-settings';
import { DEFAULT_LIBRARY_MCP_DESCRIPTION_MAX_LENGTH } from '../../services/admin-settings-library-definitions';
import { getMaxTagsPerFile, updateTags, validateDirectory } from '../../services/file-library';
import { validateFilename, validateTag } from '../../services/file-library-config';
import { moveFile } from '../../services/file-library-directories';
import { updateFileDescription } from '../../services/file-library-metadata';
import {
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

// ─── update_library_file ─────────────────────────────────────────────────────

/** The `library.mcpDescriptionMaxLength` admin setting (default 2,000). */
async function descriptionMaxLength(env: Env): Promise<number> {
  const [setting] = await resolveAdminSettingDetailsMany(env, ['library.mcpDescriptionMaxLength']);
  const value = Number(setting?.value);
  return Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_LIBRARY_MCP_DESCRIPTION_MAX_LENGTH;
}

function readTagList(value: unknown, name: string, max: number): string[] | undefined | string {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((tag) => typeof tag === 'string')) {
    return `${name} must be an array of strings`;
  }
  if (value.length > max) return `${name} may list at most ${max} tags`;
  // Deduplicated: `updateTags` inserts each listed tag, and a repeat would violate the key.
  return [...new Set(value as string[])];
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
    if (typeof description === 'string') {
      const maxLength = await descriptionMaxLength(env);
      if (description.length > maxLength) {
        return jsonRpcError(
          requestId,
          INVALID_PARAMS,
          `description may be at most ${maxLength} characters`
        );
      }
    }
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
