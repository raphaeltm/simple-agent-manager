/**
 * MCP session tools — list_sessions, get_session_messages, search_messages, update_session_topic.
 *
 * Also exports TokenRow and groupTokensIntoMessages for use by tests and other modules.
 */
import {
  listSessionSummaries,
  readArchivedToolPayloads,
  readResourceHistory,
} from '@simple-agent-manager/operations';

import type { Env } from '../../env';
import { operationDeps } from '../../operation-ports';
import { getNetworkAudit } from '../../services/network-audit';
import * as projectDataService from '../../services/project-data';
import {
  getMcpLimits,
  INVALID_PARAMS,
  jsonRpcError,
  type JsonRpcResponse,
  type McpTokenData,
  prettyJsonTextResult,
  resolveSessionId,
  sanitizeUserInput,
} from './_helpers';
import { runWorkspaceOperation } from './workspace-operation-adapter';

export async function handleListSessions(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const limits = getMcpLimits(env);
  const status = typeof params.status === 'string' ? params.status : null;
  const requestedLimit = typeof params.limit === 'number' ? params.limit : limits.sessionListLimit;
  const limit = Math.min(Math.max(1, Math.round(requestedLimit)), limits.sessionListMax);

  const { sessions, total } = await listSessionSummaries(operationDeps(env), tokenData.projectId, {
    status,
    limit,
    taskId: null,
  });

  return prettyJsonTextResult(requestId, { sessions, total });
}

export { groupTokensIntoMessages, type TokenRow } from '@simple-agent-manager/operations';

export async function handleGetSessionMessages(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  return runWorkspaceOperation('get_session_messages', requestId, params, tokenData, env);
}

function parseOptionalScope(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export async function handleGetResourceHistory(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  if (params.projectNetworkAudit === true) {
    return prettyJsonTextResult(
      requestId,
      await getNetworkAudit(env, tokenData.projectId, params.networkAuditFilter)
    );
  }
  const explicitSessionId = parseOptionalScope(params.sessionId);
  const explicitTaskId = parseOptionalScope(params.taskId);
  const explicitWorkspaceId = parseOptionalScope(params.workspaceId);
  const hasExplicitScope = Boolean(explicitSessionId || explicitTaskId || explicitWorkspaceId);
  const sessionId = hasExplicitScope
    ? explicitSessionId
    : parseOptionalScope(tokenData.chatSessionId);
  const taskId = hasExplicitScope ? explicitTaskId : parseOptionalScope(tokenData.taskId);
  const workspaceId = hasExplicitScope
    ? explicitWorkspaceId
    : parseOptionalScope(tokenData.workspaceId);
  const detailChunkId = parseOptionalScope(params.chunkId);

  if (!sessionId && !taskId && !workspaceId) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'Provide sessionId, taskId, or workspaceId, or call from a workspace-scoped MCP token'
    );
  }

  const result = await readResourceHistory(operationDeps(env), {
    projectId: tokenData.projectId,
    sessionId,
    taskId,
    workspaceId,
    chunkId: detailChunkId,
  });

  return prettyJsonTextResult(requestId, result);
}

export async function handleSearchMessages(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  return runWorkspaceOperation('search_messages', requestId, params, tokenData, env);
}

function parseOptionalTimestamp(
  value: unknown,
  name: string
): { value: number | null; error: string | null } {
  if (value === undefined || value === null) return { value: null, error: null };
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return { value, error: null };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return { value: null, error: null };
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return { value: parsed, error: null };
  }
  return { value: null, error: `${name} must be an epoch-millisecond number or ISO timestamp` };
}

type ArchivedToolPayloadRequest = {
  messageId: string;
  sessionId: string;
  startTime: number | null;
  endTime: number | null;
  requestedLimit: number | null;
};

function parseArchivedToolPayloadRequest(params: Record<string, unknown>): {
  request: ArchivedToolPayloadRequest | null;
  error: string | null;
} {
  const messageId = typeof params.messageId === 'string' ? params.messageId.trim() : '';
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
  const startTime = parseOptionalTimestamp(params.startTime, 'startTime');
  if (startTime.error) return { request: null, error: startTime.error };
  const endTime = parseOptionalTimestamp(params.endTime, 'endTime');
  if (endTime.error) return { request: null, error: endTime.error };
  if (startTime.value !== null && endTime.value !== null && startTime.value > endTime.value) {
    return { request: null, error: 'startTime must be before or equal to endTime' };
  }
  if (!messageId && !sessionId && startTime.value === null && endTime.value === null) {
    return {
      request: null,
      error: 'Provide messageId, sessionId, startTime, or endTime to bound archive retrieval',
    };
  }

  return {
    request: {
      messageId,
      sessionId,
      startTime: startTime.value,
      endTime: endTime.value,
      requestedLimit: typeof params.limit === 'number' ? params.limit : null,
    },
    error: null,
  };
}

export async function handleGetArchivedToolPayloads(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const parsed = parseArchivedToolPayloadRequest(params);
  if (parsed.error || parsed.request === null) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      parsed.error ?? 'Invalid archive retrieval request'
    );
  }

  const read = await readArchivedToolPayloads(operationDeps(env), {
    projectId: tokenData.projectId,
    messageId: parsed.request.messageId || null,
    sessionId: parsed.request.sessionId || null,
    startTime: parsed.request.startTime,
    endTime: parsed.request.endTime,
    requestedLimit: parsed.request.requestedLimit,
  });
  if (!read.ok) {
    return jsonRpcError(requestId, INVALID_PARAMS, 'Session not found in this project');
  }

  return prettyJsonTextResult(requestId, read.result);
}

export async function handleUpdateSessionTopic(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const rawTopic = typeof params.topic === 'string' ? params.topic.trim() : '';
  if (!rawTopic) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'topic is required and must be a non-empty string'
    );
  }

  const limits = getMcpLimits(env);
  const topic = sanitizeUserInput(rawTopic).slice(0, limits.sessionTopicMaxLength);

  if (!topic) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'topic must contain visible characters after sanitization'
    );
  }

  // Resolve session ID from workspace
  const sessionId = await resolveSessionId(env, tokenData.workspaceId);
  if (!sessionId) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'No chat session found for the current workspace'
    );
  }

  const updated = await projectDataService.updateSessionTopic(
    env,
    tokenData.projectId,
    sessionId,
    topic
  );

  if (!updated) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'Session not found or is no longer active. Only active sessions can be renamed.'
    );
  }

  return prettyJsonTextResult(requestId, { updated: true, sessionId, topic });
}
