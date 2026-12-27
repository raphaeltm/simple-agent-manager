/**
 * `recover_saved_files`: puts a save SAM kept after a failed restore back into the chat's workspace.
 *
 * Every read is scoped to the token's own chat, project and user, and a save outside that scope
 * gets the same answer as one that does not exist. Answers never contain a storage key or URL.
 */
import { AppError } from '@simple-agent-manager/worker-core';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { lostFilesSentence, missingFilesSentence } from '../../services/session-kept-save-messages';
import { KeptSaveUnavailableError, sendKeptSave } from '../../services/session-kept-save-transfer';
import { listKeptSaves } from '../../services/session-kept-saves';
import { getTransferTimeout, resolveWorkspaceVmUrl } from '../../services/workspace-file-transfer';
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  jsonRpcError,
  type JsonRpcResponse,
  jsonRpcSuccess,
  type McpTokenData,
} from './_helpers';
import { requireWorkspaceId } from './library-tool-helpers';

const NOT_FOUND = 'This chat has no kept save with that saveId. It may have expired.';

export async function handleRecoverSavedFiles(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const workspaceError = requireWorkspaceId(requestId, tokenData);
  if (workspaceError) return workspaceError;
  const { saveId, part = 0 } = params;
  if (saveId !== undefined && typeof saveId !== 'string') {
    return jsonRpcError(requestId, INVALID_PARAMS, 'saveId must be a string');
  }
  if (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0) {
    return jsonRpcError(requestId, INVALID_PARAMS, 'part must be a whole number, 0 or more');
  }
  const { workspaceId, projectId, userId } = tokenData;
  const respond = (body: Record<string, unknown>) =>
    jsonRpcSuccess(requestId, {
      content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
    });

  try {
    const db = drizzle(env.DATABASE, { schema });
    const workspace = await db
      .select({ chatSessionId: schema.workspaces.chatSessionId })
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.id, workspaceId),
          eq(schema.workspaces.projectId, projectId),
          eq(schema.workspaces.userId, userId)
        )
      )
      .get();
    const chatSessionId = workspace?.chatSessionId ?? null;
    if (!chatSessionId || (tokenData.chatSessionId && tokenData.chatSessionId !== chatSessionId)) {
      log.warn('mcp.recover_saved_files.chat_mismatch', {
        workspaceId,
        projectId,
        expectedChatSessionId: tokenData.chatSessionId ?? null,
        receivedChatSessionId: chatSessionId,
        action: 'rejected',
      });
      return jsonRpcError(requestId, INVALID_PARAMS, NOT_FOUND);
    }
    const saves = await listKeptSaves(db, { chatSessionId, projectId, userId });
    if (saveId === undefined) {
      return respond({
        saves: saves.map((save) => ({
          saveId: save.id,
          savedCommit: save.baseCommit,
          savedBranch: save.gitBranch,
          sizeBytes: save.totalBytes,
          hasHomeFolder: save.homeR2Key !== null,
          hasRepositoryChanges: save.wipR2Key !== null,
          missing: missingFilesSentence(save),
          keptSince: save.createdAt,
          keptUntil: save.expiresAt,
        })),
      });
    }
    const save = saves.find((candidate) => candidate.id === saveId);
    if (!save) {
      log.warn('mcp.recover_saved_files.not_found', {
        workspaceId,
        projectId,
        chatSessionId,
        saveId: saveId.slice(0, 64),
        action: 'rejected',
      });
      return jsonRpcError(requestId, INVALID_PARAMS, NOT_FOUND);
    }
    const vm = await resolveWorkspaceVmUrl(db, env, workspaceId, projectId);
    if ('error' in vm) return jsonRpcError(requestId, INTERNAL_ERROR, vm.error);

    // Half the time one transfer may take, so the last part of a call still fits in the request.
    const sent = await sendKeptSave(
      env,
      save,
      { ...vm, workspaceId, userId },
      part,
      getTransferTimeout(env) / 2
    );
    if (!sent.done) {
      return respond({
        saveId: save.id,
        complete: false,
        nextPart: sent.nextPart,
        partCount: sent.partCount,
      });
    }
    log.info('mcp.recover_saved_files.sent', {
      workspaceId,
      projectId,
      chatSessionId,
      saveId: save.id,
      totalBytes: sent.totalBytes,
    });
    return respond({
      saveId: save.id,
      complete: true,
      sizeBytes: sent.totalBytes,
      savedCommit: save.baseCommit,
      savedBranch: save.gitBranch,
      notRecoverable: lostFilesSentence(sent.lost) ?? undefined,
      run: `sh "$(git rev-parse --git-common-dir)/../../.private/${sent.script}"`,
      next: 'Run this from inside your checkout. It prints where it put the files: `repository` is a separate Git worktree on the saved commit with the uncommitted changes, `home` holds the saved home folder. Compare them with your checkout and copy over only what is still needed; newer work stays yours. When you are done, `git worktree remove --force <repository>` and delete the folder.',
    });
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 429) {
      return jsonRpcError(requestId, INTERNAL_ERROR, error.message, {
        httpStatus: 429,
        retryable: true,
      });
    }
    log.error('mcp.recover_saved_files.error', { workspaceId, projectId, error: String(error) });
    if (error instanceof KeptSaveUnavailableError) {
      return jsonRpcError(requestId, INVALID_PARAMS, error.message);
    }
    return jsonRpcError(
      requestId,
      INTERNAL_ERROR,
      'The saved files could not be copied into this workspace. The save is still kept; try again.'
    );
  }
}
