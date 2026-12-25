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
import { getFile } from '../../services/file-library';
import { mcpDebugPackageFileAccess } from '../../services/fleet-ops/debug-package-access';
import {
  type JsonRpcResponse,
  jsonRpcSuccess,
  type McpTokenData,
  resolveSessionId,
} from './_helpers';
import { denyWhenMcpActorLacksCurrentProjectCapability } from './orchestration-authority';

export const NOT_FOUND = 'File not found in library';

export type AppDb = ReturnType<typeof drizzle<typeof schema>>;

export function textResult(requestId: string | number | null, value: unknown): JsonRpcResponse {
  return jsonRpcSuccess(requestId, {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  });
}

export const filePath = (file: { directory: string; filename: string }) =>
  `${file.directory}${file.filename}`;

/** Who made the change, for the audit log. */
export async function auditActor(env: Env, tokenData: McpTokenData) {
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
export async function authorize(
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
export async function loadVisibleFile(
  db: AppDb,
  env: Env,
  tokenData: McpTokenData,
  fileId: string
) {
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

export function readFileId(params: Record<string, unknown>): string | null {
  return typeof params.fileId === 'string' && params.fileId.trim() ? params.fileId.trim() : null;
}
