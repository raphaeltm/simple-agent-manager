/**
 * Shared MCP route helpers — types, constants, limits, rate limiting, auth, and tool definitions.
 *
 * Used across all MCP tool handler files (instruction-tools, task-tools, session-tools, idea-tools).
 */
import { getPlatformOperationLimits } from '@simple-agent-manager/operations';
import { DEFAULT_PROJECT_EVENT_LIMITS } from '@simple-agent-manager/shared';

import type { McpRateCounter } from '../../durable-objects/mcp-rate-counter';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { parsePositiveInt } from '../../lib/route-helpers';
import type { McpTokenData } from '../../services/mcp-token';
import { validateActiveWorkspaceMcpToken } from '../../services/mcp-token-lifecycle';
import { readStorageActivation } from '../../services/reliability-storage';
import { LIVE_TASK_STATUSES, WAKEABLE_TASK_STATUSES } from '../../services/task-status';

// Re-export McpTokenData for use by tool handler files
export type { McpTokenData } from '../../services/mcp-token';

// ─── JSON-RPC types ──────────────────────────────────────────────────────────

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export function jsonRpcSuccess(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

export function jsonTextResult(
  requestId: string | number | null,
  value: unknown,
  indent?: number
): JsonRpcResponse {
  return jsonRpcSuccess(requestId, {
    content: [{ type: 'text', text: JSON.stringify(value, null, indent) }],
  });
}

export function prettyJsonTextResult(
  requestId: string | number | null,
  value: unknown
): JsonRpcResponse {
  return jsonTextResult(requestId, value, 2);
}

export function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

// Standard JSON-RPC error codes
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

// ─── Configurable limits ─────────────────────────────────────────────────────

/** Default max length for progress/summary messages. Override via MAX_ACTIVITY_MESSAGE_LENGTH env var. */
const DEFAULT_ACTIVITY_MESSAGE_MAX_LENGTH = 2000;
/** Default max length for log messages. Override via MAX_LOG_MESSAGE_LENGTH env var. */
const DEFAULT_LOG_MESSAGE_MAX_LENGTH = 1000;
/** Default max length for task output summary stored in D1. Override via MAX_OUTPUT_SUMMARY_LENGTH env var. */
const DEFAULT_OUTPUT_SUMMARY_MAX_LENGTH = 10000;

export { type MessageRole, VALID_MESSAGE_ROLES, validateRoles } from '../../lib/message-roles';

/** Default HTTP-level rate limit for the /mcp endpoint (per token, per minute). Override via MCP_RATE_LIMIT env var. */
const DEFAULT_MCP_RATE_LIMIT = 120;
const DEFAULT_MCP_RATE_LIMIT_WINDOW_SECONDS = 60;

/** Default dispatch limits for agent-to-agent task spawning. */
const DEFAULT_MCP_DISPATCH_MAX_DEPTH = 3;
const DEFAULT_MCP_DISPATCH_MAX_PER_TASK = 5;
const DEFAULT_MCP_DISPATCH_MAX_ACTIVE_PER_PROJECT = 10;
const DEFAULT_MCP_DISPATCH_DESCRIPTION_MAX_LENGTH = 32_000;
const DEFAULT_MCP_DISPATCH_MAX_REFERENCES = 20;
const DEFAULT_MCP_DISPATCH_MAX_REFERENCE_LENGTH = 500;
const DEFAULT_MCP_DISPATCH_MAX_PRIORITY = 100;

/** Default page sizes for project awareness tools. Override via MCP_* env vars. */
const DEFAULT_MCP_SESSION_LIST_LIMIT = 10;
const DEFAULT_MCP_SESSION_LIST_MAX = 50;
const DEFAULT_MCP_MESSAGE_LIST_LIMIT = 50;
const DEFAULT_MCP_MESSAGE_LIST_MAX = 200;
const DEFAULT_MCP_MESSAGE_SEARCH_MAX = 20;
/** Default page size for list_triggers. Override via MCP_TRIGGER_LIST_LIMIT env var. */
const DEFAULT_MCP_TRIGGER_LIST_LIMIT = 20;
/** Max page size for list_triggers. Override via MCP_TRIGGER_LIST_MAX env var. */
const DEFAULT_MCP_TRIGGER_LIST_MAX = 100;
/** Default page size for list_incident_queue. Override via MCP_INCIDENT_LIST_LIMIT env var. */
const DEFAULT_MCP_INCIDENT_LIST_LIMIT = 10;
/** Max page size for list_incident_queue. Override via MCP_INCIDENT_LIST_MAX env var. */
const DEFAULT_MCP_INCIDENT_LIST_MAX = 50;
/** Max length for task description in list/search results. Override via MCP_TASK_DESCRIPTION_SNIPPET_LENGTH env var. */
const DEFAULT_MCP_TASK_DESCRIPTION_SNIPPET_LENGTH = 200;
/** Max length for idea link context string. Override via MCP_IDEA_CONTEXT_MAX_LENGTH env var. */
const DEFAULT_MCP_IDEA_CONTEXT_MAX_LENGTH = 500;
/** Max length for idea content (description). Override via MCP_IDEA_CONTENT_MAX_LENGTH env var. */
const DEFAULT_MCP_IDEA_CONTENT_MAX_LENGTH = 65_536;
/** Default page size for list_ideas. Override via MCP_IDEA_LIST_LIMIT env var. */
const DEFAULT_MCP_IDEA_LIST_LIMIT = 20;
/** Max page size for list_ideas. Override via MCP_IDEA_LIST_MAX env var. */
const DEFAULT_MCP_IDEA_LIST_MAX = 100;
/** Max results for search_ideas. Override via MCP_IDEA_SEARCH_MAX env var. */
const DEFAULT_MCP_IDEA_SEARCH_MAX = 20;
/** Max length for idea title. Override via MCP_IDEA_TITLE_MAX_LENGTH env var. */
const DEFAULT_MCP_IDEA_TITLE_MAX_LENGTH = 200;
/** Max length for session topic. Override via MCP_SESSION_TOPIC_MAX_LENGTH env var. */
const DEFAULT_MCP_SESSION_TOPIC_MAX_LENGTH = 200;
/** Max retry attempts for a single task via retry_subtask. Override via ORCHESTRATOR_MAX_RETRIES_PER_TASK env var. */
const DEFAULT_ORCHESTRATOR_MAX_RETRIES_PER_TASK = 3;
/** Max dependency edges per project via add_dependency. Override via ORCHESTRATOR_DEPENDENCY_MAX_EDGES env var. */
const DEFAULT_ORCHESTRATOR_DEPENDENCY_MAX_EDGES = 50;
/** Grace period in ms before hard stop after warning message. Override via ORCHESTRATOR_STOP_GRACE_MS env var. */
const DEFAULT_ORCHESTRATOR_STOP_GRACE_MS = 5000;
/** Max task-status CAS attempts after a hard stop. Override via ORCHESTRATOR_STOP_CAS_MAX_ATTEMPTS env var. */
const DEFAULT_ORCHESTRATOR_STOP_CAS_MAX_ATTEMPTS = 2;
/** Max length for injected messages to child agents. Override via ORCHESTRATOR_MESSAGE_MAX_LENGTH env var. */
const DEFAULT_ORCHESTRATOR_MESSAGE_MAX_LENGTH = 32_768;
/** Agent mailbox defaults (durable messaging). Override via MAILBOX_* env vars. */
const DEFAULT_MAILBOX_ACK_TIMEOUT_MS = 300_000; // 5 min
const DEFAULT_MAILBOX_REDELIVERY_MAX_ATTEMPTS = 5;
const DEFAULT_MAILBOX_TTL_MS = 3_600_000; // 1 hour
const DEFAULT_MAILBOX_DELIVERY_POLL_INTERVAL_MS = 30_000; // 30s
const DEFAULT_MAILBOX_MAX_MESSAGES_PER_PROJECT = 1_000;
const DEFAULT_MAILBOX_MESSAGE_MAX_LENGTH = 32_768;
/** Knowledge graph defaults. Override via KNOWLEDGE_* env vars. */
const DEFAULT_KNOWLEDGE_MAX_ENTITIES = 500;
const DEFAULT_KNOWLEDGE_MAX_OBSERVATIONS = 100;
const DEFAULT_KNOWLEDGE_SEARCH_LIMIT = 20;
const DEFAULT_KNOWLEDGE_AUTO_RETRIEVE_LIMIT = 20;
const DEFAULT_KNOWLEDGE_OBSERVATION_MAX_LENGTH = 1000;
const DEFAULT_KNOWLEDGE_ENTITY_NAME_MAX_LENGTH = 200;
const DEFAULT_KNOWLEDGE_DESCRIPTION_MAX_LENGTH = 2000;

export function getMcpLimits(env: Env) {
  const operationLimits = getPlatformOperationLimits(env);
  return {
    activityMessageMaxLength: parsePositiveInt(
      env.MAX_ACTIVITY_MESSAGE_LENGTH,
      DEFAULT_ACTIVITY_MESSAGE_MAX_LENGTH
    ),
    logMessageMaxLength: parsePositiveInt(
      env.MAX_LOG_MESSAGE_LENGTH,
      DEFAULT_LOG_MESSAGE_MAX_LENGTH
    ),
    outputSummaryMaxLength: parsePositiveInt(
      env.MAX_OUTPUT_SUMMARY_LENGTH,
      DEFAULT_OUTPUT_SUMMARY_MAX_LENGTH
    ),
    taskListLimit: operationLimits.taskListLimit,
    taskListMax: operationLimits.taskListMax,
    taskSearchMax: operationLimits.taskSearchMax,
    sessionListLimit: DEFAULT_MCP_SESSION_LIST_LIMIT,
    sessionListMax: DEFAULT_MCP_SESSION_LIST_MAX,
    messageListLimit: parsePositiveInt(env.MCP_MESSAGE_LIST_LIMIT, DEFAULT_MCP_MESSAGE_LIST_LIMIT),
    messageListMax: parsePositiveInt(env.MCP_MESSAGE_LIST_MAX, DEFAULT_MCP_MESSAGE_LIST_MAX),
    messageSearchMax: parsePositiveInt(env.MCP_MESSAGE_SEARCH_MAX, DEFAULT_MCP_MESSAGE_SEARCH_MAX),
    projectEventListLimit: parsePositiveInt(
      env.PROJECT_EVENT_LIST_LIMIT,
      DEFAULT_PROJECT_EVENT_LIMITS.listLimitDefault
    ),
    projectEventListMax: parsePositiveInt(
      env.PROJECT_EVENT_LIST_MAX,
      DEFAULT_PROJECT_EVENT_LIMITS.listLimitMax
    ),
    projectEventCursorMaxLength: parsePositiveInt(
      env.PROJECT_EVENT_SUBSCRIPTION_EVENT_CURSOR_MAX_LENGTH,
      DEFAULT_PROJECT_EVENT_LIMITS.subscriptionEventCursorMaxLength
    ),
    triggerListLimit: parsePositiveInt(env.MCP_TRIGGER_LIST_LIMIT, DEFAULT_MCP_TRIGGER_LIST_LIMIT),
    triggerListMax: parsePositiveInt(env.MCP_TRIGGER_LIST_MAX, DEFAULT_MCP_TRIGGER_LIST_MAX),
    incidentListLimit: parsePositiveInt(
      env.MCP_INCIDENT_LIST_LIMIT,
      DEFAULT_MCP_INCIDENT_LIST_LIMIT
    ),
    incidentListMax: parsePositiveInt(env.MCP_INCIDENT_LIST_MAX, DEFAULT_MCP_INCIDENT_LIST_MAX),
    taskDescriptionSnippetLength: parsePositiveInt(
      env.MCP_TASK_DESCRIPTION_SNIPPET_LENGTH,
      DEFAULT_MCP_TASK_DESCRIPTION_SNIPPET_LENGTH
    ),
    dispatchMaxDepth: parsePositiveInt(env.MCP_DISPATCH_MAX_DEPTH, DEFAULT_MCP_DISPATCH_MAX_DEPTH),
    dispatchMaxPerTask: parsePositiveInt(
      env.MCP_DISPATCH_MAX_PER_TASK,
      DEFAULT_MCP_DISPATCH_MAX_PER_TASK
    ),
    dispatchMaxActivePerProject: parsePositiveInt(
      env.MCP_DISPATCH_MAX_ACTIVE_PER_PROJECT,
      DEFAULT_MCP_DISPATCH_MAX_ACTIVE_PER_PROJECT
    ),
    dispatchDescriptionMaxLength: parsePositiveInt(
      env.MCP_DISPATCH_DESCRIPTION_MAX_LENGTH,
      DEFAULT_MCP_DISPATCH_DESCRIPTION_MAX_LENGTH
    ),
    dispatchMaxReferences: parsePositiveInt(
      env.MCP_DISPATCH_MAX_REFERENCES,
      DEFAULT_MCP_DISPATCH_MAX_REFERENCES
    ),
    dispatchMaxReferenceLength: parsePositiveInt(
      env.MCP_DISPATCH_MAX_REFERENCE_LENGTH,
      DEFAULT_MCP_DISPATCH_MAX_REFERENCE_LENGTH
    ),
    dispatchMaxPriority: parsePositiveInt(
      env.MCP_DISPATCH_MAX_PRIORITY,
      DEFAULT_MCP_DISPATCH_MAX_PRIORITY
    ),
    ideaContextMaxLength: parsePositiveInt(
      env.MCP_IDEA_CONTEXT_MAX_LENGTH,
      DEFAULT_MCP_IDEA_CONTEXT_MAX_LENGTH
    ),
    ideaContentMaxLength: parsePositiveInt(
      env.MCP_IDEA_CONTENT_MAX_LENGTH,
      DEFAULT_MCP_IDEA_CONTENT_MAX_LENGTH
    ),
    ideaListLimit: parsePositiveInt(env.MCP_IDEA_LIST_LIMIT, DEFAULT_MCP_IDEA_LIST_LIMIT),
    ideaListMax: parsePositiveInt(env.MCP_IDEA_LIST_MAX, DEFAULT_MCP_IDEA_LIST_MAX),
    ideaSearchMax: parsePositiveInt(env.MCP_IDEA_SEARCH_MAX, DEFAULT_MCP_IDEA_SEARCH_MAX),
    ideaTitleMaxLength: parsePositiveInt(
      env.MCP_IDEA_TITLE_MAX_LENGTH,
      DEFAULT_MCP_IDEA_TITLE_MAX_LENGTH
    ),
    sessionTopicMaxLength: parsePositiveInt(
      env.MCP_SESSION_TOPIC_MAX_LENGTH,
      DEFAULT_MCP_SESSION_TOPIC_MAX_LENGTH
    ),
    orchestratorMaxRetriesPerTask: parsePositiveInt(
      env.ORCHESTRATOR_MAX_RETRIES_PER_TASK,
      DEFAULT_ORCHESTRATOR_MAX_RETRIES_PER_TASK
    ),
    orchestratorDependencyMaxEdges: parsePositiveInt(
      env.ORCHESTRATOR_DEPENDENCY_MAX_EDGES,
      DEFAULT_ORCHESTRATOR_DEPENDENCY_MAX_EDGES
    ),
    orchestratorStopGraceMs: parsePositiveInt(
      env.ORCHESTRATOR_STOP_GRACE_MS,
      DEFAULT_ORCHESTRATOR_STOP_GRACE_MS
    ),
    orchestratorStopCasMaxAttempts: parsePositiveInt(
      env.ORCHESTRATOR_STOP_CAS_MAX_ATTEMPTS,
      DEFAULT_ORCHESTRATOR_STOP_CAS_MAX_ATTEMPTS
    ),
    orchestratorMessageMaxLength: parsePositiveInt(
      env.ORCHESTRATOR_MESSAGE_MAX_LENGTH,
      DEFAULT_ORCHESTRATOR_MESSAGE_MAX_LENGTH
    ),
    knowledgeMaxEntities: parsePositiveInt(
      env.KNOWLEDGE_MAX_ENTITIES_PER_PROJECT,
      DEFAULT_KNOWLEDGE_MAX_ENTITIES
    ),
    knowledgeMaxObservations: parsePositiveInt(
      env.KNOWLEDGE_MAX_OBSERVATIONS_PER_ENTITY,
      DEFAULT_KNOWLEDGE_MAX_OBSERVATIONS
    ),
    knowledgeSearchLimit: parsePositiveInt(
      env.KNOWLEDGE_SEARCH_LIMIT,
      DEFAULT_KNOWLEDGE_SEARCH_LIMIT
    ),
    knowledgeAutoRetrieveLimit: parsePositiveInt(
      env.KNOWLEDGE_AUTO_RETRIEVE_LIMIT,
      DEFAULT_KNOWLEDGE_AUTO_RETRIEVE_LIMIT
    ),
    knowledgeObservationMaxLength: parsePositiveInt(
      env.KNOWLEDGE_OBSERVATION_MAX_LENGTH,
      DEFAULT_KNOWLEDGE_OBSERVATION_MAX_LENGTH
    ),
    knowledgeEntityNameMaxLength: parsePositiveInt(
      env.KNOWLEDGE_ENTITY_NAME_MAX_LENGTH,
      DEFAULT_KNOWLEDGE_ENTITY_NAME_MAX_LENGTH
    ),
    knowledgeDescriptionMaxLength: parsePositiveInt(
      env.KNOWLEDGE_DESCRIPTION_MAX_LENGTH,
      DEFAULT_KNOWLEDGE_DESCRIPTION_MAX_LENGTH
    ),
    // Mailbox (durable messaging)
    mailboxAckTimeoutMs: parsePositiveInt(
      env.MAILBOX_ACK_TIMEOUT_MS,
      DEFAULT_MAILBOX_ACK_TIMEOUT_MS
    ),
    mailboxRedeliveryMaxAttempts: parsePositiveInt(
      env.MAILBOX_REDELIVERY_MAX_ATTEMPTS,
      DEFAULT_MAILBOX_REDELIVERY_MAX_ATTEMPTS
    ),
    mailboxTtlMs: parsePositiveInt(env.MAILBOX_TTL_MS, DEFAULT_MAILBOX_TTL_MS),
    mailboxDeliveryPollIntervalMs: parsePositiveInt(
      env.MAILBOX_DELIVERY_POLL_INTERVAL_MS,
      DEFAULT_MAILBOX_DELIVERY_POLL_INTERVAL_MS
    ),
    mailboxMaxMessagesPerProject: parsePositiveInt(
      env.MAILBOX_MAX_MESSAGES_PER_PROJECT,
      DEFAULT_MAILBOX_MAX_MESSAGES_PER_PROJECT
    ),
    mailboxMessageMaxLength: parsePositiveInt(
      env.MAILBOX_MESSAGE_MAX_LENGTH,
      DEFAULT_MAILBOX_MESSAGE_MAX_LENGTH
    ),
  };
}

export { sanitizeUserInput } from '../../lib/sanitize-user-input';

// MCP protocol constants
export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_SERVER_NAME = 'sam-mcp';
export const MCP_SERVER_VERSION = '1.0.0';

// Task status sets (canonical definitions: services/task-status.ts)
export const ACTIVE_STATUSES: string[] = [...LIVE_TASK_STATUSES];

// Sleeping agents retain their task/chat identity and can receive durable wakes
// or parent cancellation. They cannot act as live callers or consume dispatch slots.
export const AGENT_TARGET_STATUSES: string[] = [...WAKEABLE_TASK_STATUSES];

// ─── Rate limiting ──────────────────────────────────────────────────────────

export function getMcpRateLimit(env: Env): number {
  const val = parsePositiveInt(env.MCP_RATE_LIMIT as string, DEFAULT_MCP_RATE_LIMIT);
  return val;
}

function getMcpRateLimitWindow(env: Env): number {
  const val = parsePositiveInt(
    env.MCP_RATE_LIMIT_WINDOW_SECONDS as string,
    DEFAULT_MCP_RATE_LIMIT_WINDOW_SECONDS
  );
  return val;
}

/** Owner is selected by the window start, never by request arrival or DO availability.
 * Pre-cutover KV is retained only for the bridge release; see the rollout runbook. */
export async function checkMcpRateLimit(
  kv: KVNamespace,
  taskId: string,
  env: Env
): Promise<
  | { allowed: true; remaining: number; resetAt: number }
  | { allowed: false; remaining: 0; resetAt: number; retryAfter: number }
> {
  const limit = getMcpRateLimit(env);
  const windowSeconds = getMcpRateLimitWindow(env);
  const now = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(now / windowSeconds) * windowSeconds;
  const resetAt = windowStart + windowSeconds;
  // Every failure below refuses the call with a 500. Record which step failed and
  // for whom, so "every tool call fails" is diagnosable from stored logs alone.
  let stage: 'activation_read' | 'durable_counter' | 'kv_counter' = 'activation_read';
  let rateCutoverAt: number | null = null;
  try {
    return await consumeMcpRate();
  } catch (err) {
    log.error('mcp.rate_limit_check_failed', {
      rateLimitKey: taskId,
      stage,
      windowStart,
      windowSeconds,
      rateCutoverAt,
      action: 'refused_500',
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  async function consumeMcpRate(): ReturnType<typeof checkMcpRateLimit> {
    // Pin the window before awaiting shared configuration. A request that saw no
    // future activation can never resume in a different, DO-owned window.
    const activation = await readStorageActivation(env.DATABASE);
    if (activation && activation.windowSeconds !== windowSeconds)
      throw new Error('MCP rate window differs from shared activation');
    const cutover = activation?.rateCutoverAt ?? null;
    rateCutoverAt = cutover;
    if (cutover !== null && windowStart >= cutover) {
      stage = 'durable_counter';
      if (!env.MCP_RATE_COUNTER) throw new Error('MCP_RATE_COUNTER binding required after cutover');
      const stub = env.MCP_RATE_COUNTER.get(
        env.MCP_RATE_COUNTER.idFromName(taskId)
      ) as DurableObjectStub<McpRateCounter>;
      return stub.consume(windowStart, resetAt, limit);
    }
    stage = 'kv_counter';
    const key = `ratelimit:mcp:${taskId}:${windowStart}`;

    const existing = await kv.get<{ count: number; windowStart: number }>(key, 'json');

    if (!existing || existing.windowStart !== windowStart) {
      await kv.put(key, JSON.stringify({ count: 1, windowStart }), {
        expirationTtl: windowSeconds + 60,
      });
      return { allowed: true, remaining: limit - 1, resetAt };
    }

    const newCount = existing.count + 1;
    const allowed = newCount <= limit;
    const remaining = Math.max(0, limit - newCount);

    await kv.put(key, JSON.stringify({ count: newCount, windowStart }), {
      expirationTtl: windowSeconds + 60,
    });

    if (!allowed) {
      const retryAfter = Math.max(1, resetAt - now);
      return { allowed: false, remaining: 0, resetAt, retryAfter };
    }

    return { allowed: true, remaining, resetAt };
  }
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

/**
 * Returns [tokenData, rawToken] or [null, null].
 * Unlike extractBearerToken(), this returns null on missing/malformed auth
 * because MCP endpoints fall through to unauthenticated handling. A token whose
 * workspace is no longer active is rejected too (`validateActiveWorkspaceMcpToken`).
 */
export async function authenticateMcpRequest(
  authHeader: string | undefined,
  env: Env
): Promise<[McpTokenData, string] | [null, null]> {
  if (!authHeader?.startsWith('Bearer ') || authHeader.length <= 7) {
    return [null, null];
  }
  const token = authHeader.slice(7);
  const data = await validateActiveWorkspaceMcpToken(env, token);
  return data ? [data, token] : [null, null];
}

// ─── Session resolution ─────────────────────────────────────────────────────

/**
 * Resolve the current chat session ID from the workspace ID in the MCP token.
 * Returns null if the workspace has no linked session.
 */
export async function resolveSessionId(env: Env, workspaceId: string): Promise<string | null> {
  try {
    const row = await env.DATABASE.prepare('SELECT chat_session_id FROM workspaces WHERE id = ?')
      .bind(workspaceId)
      .first<{ chat_session_id: string | null }>();
    return row?.chat_session_id ?? null;
  } catch (err) {
    log.error('mcp.resolve_session_id_failed', { workspaceId, error: String(err) });
    return null;
  }
}

// ─── Shared CRUD error mapping ──────────────────────────────────────────────

/**
 * Map service-layer errors to JSON-RPC responses. Shared by profile-tools and skill-tools
 * to avoid duplicating the same status-code switch in every handler.
 *
 * @param notFoundMessage - message returned for 404 errors
 * @param fallbackPrefix - prefix for the generic error message (e.g., "Failed to get skill")
 * @param logTag - structured log tag (e.g., "mcp.get_skill_failed")
 * @param logCtx - extra fields for the structured log entry
 */
export function mapServiceError(
  requestId: string | number | null,
  err: unknown,
  opts: {
    notFoundMessage?: string;
    fallbackPrefix: string;
    logTag: string;
    logCtx?: Record<string, unknown>;
    clientErrorCodes?: number[];
  }
): JsonRpcResponse {
  const status = (err as { statusCode?: number }).statusCode;
  const message = (err as Error).message;

  if (opts.notFoundMessage && status === 404) {
    return jsonRpcError(requestId, INVALID_PARAMS, opts.notFoundMessage);
  }
  const clientCodes = opts.clientErrorCodes ?? [400, 403, 409];
  if (status && clientCodes.includes(status)) {
    return jsonRpcError(requestId, INVALID_PARAMS, message);
  }

  log.error(opts.logTag, { ...opts.logCtx, error: String(err) });
  return jsonRpcError(requestId, INTERNAL_ERROR, `${opts.fallbackPrefix}: ${message}`);
}

// Re-export tool definitions from dedicated file
export { MCP_TOOLS } from './tool-definitions';
