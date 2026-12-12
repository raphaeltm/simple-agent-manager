/**
 * MCP idea tools — session-idea linking (link_idea, unlink_idea, list_linked_ideas,
 * find_related_ideas) and idea management (create_idea, update_idea, get_idea,
 * list_ideas, search_ideas).
 */
import { ideaTaskPredicateSql } from '@simple-agent-manager/operations';
import { recordLink, removeLink } from '@simple-agent-manager/operations';

import type { Env } from '../../env';
import { operationDeps } from '../../operation-ports';
import { listSessionIdeas } from '../../services/session-ideas';
import {
  getMcpLimits,
  INVALID_PARAMS,
  jsonRpcError,
  type JsonRpcResponse,
  jsonRpcSuccess,
  type McpTokenData,
  resolveSessionId,
  sanitizeUserInput,
} from './_helpers';
import { runWorkspaceOperation } from './workspace-operation-adapter';

export async function handleLinkIdea(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
  if (!taskId) {
    return jsonRpcError(requestId, INVALID_PARAMS, 'taskId is required');
  }

  const limits = getMcpLimits(env);
  const context =
    typeof params.context === 'string'
      ? sanitizeUserInput(params.context.trim()).slice(0, limits.ideaContextMaxLength)
      : null;

  // Resolve session ID from workspace
  const sessionId = await resolveSessionId(env, tokenData.workspaceId);
  if (!sessionId) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'No chat session found for the current workspace'
    );
  }

  // Verify the task exists in this project
  const task = await env.DATABASE.prepare(
    `SELECT id, title FROM tasks WHERE id = ? AND project_id = ? AND ${ideaTaskPredicateSql()}`
  )
    .bind(taskId, tokenData.projectId)
    .first<{ id: string; title: string }>();

  if (!task) {
    return jsonRpcError(requestId, INVALID_PARAMS, `Idea not found in this project: ${taskId}`);
  }

  await recordLink(operationDeps(env), tokenData.projectId, {
    sourceKind: 'session',
    sourceId: sessionId,
    targetKind: 'idea',
    targetId: taskId,
    relation: 'linked',
    origin: 'explicit',
    context,
  });

  return jsonRpcSuccess(requestId, {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            linked: true,
            sessionId,
            taskId,
            taskTitle: task.title,
            context,
          },
          null,
          2
        ),
      },
    ],
  });
}

export async function handleUnlinkIdea(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
  if (!taskId) {
    return jsonRpcError(requestId, INVALID_PARAMS, 'taskId is required');
  }

  const sessionId = await resolveSessionId(env, tokenData.workspaceId);
  if (!sessionId) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'No chat session found for the current workspace'
    );
  }

  await removeLink(operationDeps(env), tokenData.projectId, {
    sourceKind: 'session',
    sourceId: sessionId,
    targetKind: 'idea',
    targetId: taskId,
    relation: 'linked',
  });

  return jsonRpcSuccess(requestId, {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ unlinked: true, sessionId, taskId }, null, 2),
      },
    ],
  });
}

export async function handleListLinkedIdeas(
  requestId: string | number | null,
  _params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const sessionId = await resolveSessionId(env, tokenData.workspaceId);
  if (!sessionId) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'No chat session found for the current workspace'
    );
  }

  const enriched = await listSessionIdeas(env, tokenData.projectId, sessionId, async (ids) => {
    const placeholders = ids.map(() => '?').join(', ');
    const rows = await env.DATABASE.prepare(
      // Through the shared predicate: a link to a row that is not an idea can only be a
      // legacy one, and showing it to an agent as a linked IDEA would be a claim this
      // module is not entitled to make (`operations/idea-identity.ts`).
      `SELECT id, title, status FROM tasks
        WHERE project_id = ? AND ${ideaTaskPredicateSql()} AND id IN (${placeholders})`
    )
      .bind(tokenData.projectId, ...ids)
      .all<{ id: string; title: string; status: string }>();
    return rows.results ?? [];
  });

  return jsonRpcSuccess(requestId, {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            sessionId,
            ideas: enriched,
            count: enriched.length,
          },
          null,
          2
        ),
      },
    ],
  });
}

export async function handleFindRelatedIdeas(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  return runWorkspaceOperation('find_related_ideas', requestId, params, tokenData, env);
}

// ─── Idea management handlers ────────────────────────────────────────────────

export async function handleCreateIdea(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  return runWorkspaceOperation('create_idea', requestId, params, tokenData, env);
}

export { validateIdeaStatusTransition } from '@simple-agent-manager/operations';

export async function handleUpdateIdea(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  return runWorkspaceOperation('update_idea', requestId, params, tokenData, env);
}

export async function handleListIdeaUpdates(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  return runWorkspaceOperation('list_idea_updates', requestId, params, tokenData, env);
}

export async function handleGetIdea(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  return runWorkspaceOperation('get_idea', requestId, params, tokenData, env);
}

export async function handleGetLinkedContext(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  return runWorkspaceOperation('get_linked_context', requestId, params, tokenData, env);
}

export async function handleListIdeas(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  return runWorkspaceOperation('list_ideas', requestId, params, tokenData, env);
}

export async function handleSearchIdeas(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  return runWorkspaceOperation('search_ideas', requestId, params, tokenData, env);
}
