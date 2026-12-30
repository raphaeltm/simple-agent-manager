/**
 * Workspace tools — Category A (direct D1/API) and Category C (Worker-side DNS).
 *
 * These tools do NOT require VM agent proxy. They handle queries against D1,
 * GitHub API, and DNS directly from the Cloudflare Worker.
 *
 * Category B tools (proxied to VM agent) remain in workspace-tools.ts.
 */
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import * as v from 'valibot';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { parsePositiveInt } from '../../lib/route-helpers';
import { listAgentActivityTasks } from '../../services/agent-activity';
import { ENVIRONMENT_REPORT_ID_PREFIX } from '../../services/environment-report-identity';
import { redactEnvironmentReportData } from '../../services/environment-report-redaction';
import {
  DEFAULT_MAX_CONTEXT_LENGTH,
  DEFAULT_MAX_MESSAGE_LENGTH,
  getFieldLimit,
  serializeBoundedContext,
  truncate,
} from '../../services/observability-fields';
import { persistErrorBatchStrict } from '../../services/observability-strict';
import {
  getMcpLimits,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  jsonRpcError,
  type JsonRpcResponse,
  jsonRpcSuccess,
  type McpTokenData,
} from './_helpers';
import { runWorkspaceOperation } from './workspace-operation-adapter';

// ─── Configurable defaults (Constitution Principle XI) ──────────────────────

/** Max size (bytes) for diagnostic data in report_environment_issue. Override via WORKSPACE_TOOL_DIAGNOSTIC_MAX_BYTES. */
const DEFAULT_DIAGNOSTIC_MAX_BYTES = 4096;

// ─── Category A: Handled directly in sam-mcp ────────────────────────────────

function optionalFilterValue(field: string, normalize: (value: string) => string = (s) => s) {
  return v.optional(
    v.nullable(
      v.pipe(
        v.string(`${field} must be a string`),
        v.trim(),
        v.transform(normalize),
        v.nonEmpty(`${field} must be a non-empty string`)
      )
    )
  );
}

const ListProjectAgentsArgsSchema = v.object({
  prHeadBranch: optionalFilterValue('prHeadBranch'),
  // Stored PR URLs are canonical (no trailing slash); tolerate one on input.
  prUrl: optionalFilterValue('prUrl', (url) => url.replace(/\/+$/, '')),
});

export async function handleListProjectAgents(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  // A malformed filter must fail loudly: ignoring it would list every agent,
  // which a caller checking PR ownership would read as an answer.
  const parsed = v.safeParse(ListProjectAgentsArgsSchema, params);
  if (!parsed.success) {
    return jsonRpcError(requestId, INVALID_PARAMS, parsed.issues[0].message);
  }
  const prHeadBranch = parsed.output.prHeadBranch ?? undefined;
  const prUrl = parsed.output.prUrl ?? undefined;
  const filter = prHeadBranch || prUrl ? { prHeadBranch, prUrl } : null;

  try {
    const tasks = await listAgentActivityTasks(env, {
      projectId: tokenData.projectId,
      activeOnly: true,
      excludeTaskId: tokenData.taskId,
      ...(filter ? { ownsPullRequest: { headBranch: prHeadBranch, url: prUrl } } : {}),
    });

    const agents = tasks.map((t) => ({
      taskId: t.id,
      title: t.title,
      status: t.status,
      state: t.agentActivityState,
      branch: t.outputBranch,
      workspaceBranch: t.workspaceBranch,
      outputPrUrl: t.outputPrUrl,
      workspaceId: t.workspaceId,
    }));

    // Echoing the applied filter lets the caller tell "no owners" apart from a
    // server that ignored the arguments.
    const result = { totalAgents: agents.length, agents, ...(filter ? { filter } : {}) };
    return jsonRpcSuccess(requestId, {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    });
  } catch (e) {
    return jsonRpcError(
      requestId,
      INTERNAL_ERROR,
      `Failed to list project agents: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export async function handleGetPeerAgentOutput(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const taskId = params.taskId;
  if (typeof taskId !== 'string' || !taskId.trim()) {
    return jsonRpcError(requestId, INVALID_PARAMS, 'taskId is required');
  }

  try {
    const response = await runWorkspaceOperation(
      'get_task_details',
      requestId,
      { taskId },
      tokenData,
      env
    );
    if (response.error) {
      return response.error.message === 'Task not found in this project'
        ? jsonRpcError(requestId, INVALID_PARAMS, `Task ${taskId} not found in this project`)
        : response;
    }
    const result = response.result as { content: Array<{ text: string }> };
    const task = v.parse(
      v.object({
        id: v.string(),
        title: v.string(),
        status: v.string(),
        description: v.nullable(v.string()),
        outputSummary: v.nullable(v.string()),
        outputBranch: v.nullable(v.string()),
      }),
      JSON.parse(result.content[0]?.text ?? '{}')
    );
    const limits = getMcpLimits(env);
    return jsonRpcSuccess(requestId, {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              id: task.id,
              title: task.title,
              status: task.status,
              description: task.description?.slice(0, limits.taskDescriptionSnippetLength),
              summary: task.outputSummary,
              branch: task.outputBranch,
            },
            null,
            2
          ),
        },
      ],
    });
  } catch (e) {
    return jsonRpcError(
      requestId,
      INTERNAL_ERROR,
      `Failed to get peer agent output: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export async function handleGetTaskDependencies(
  requestId: string | number | null,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  if (!tokenData.taskId) {
    return jsonRpcError(requestId, INVALID_PARAMS, 'This tool requires a task-scoped MCP token');
  }

  try {
    const db = drizzle(env.DATABASE, { schema });

    // Get current task
    const [currentTask] = await db
      .select({
        id: schema.tasks.id,
        title: schema.tasks.title,
        parentTaskId: schema.tasks.parentTaskId,
      })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, tokenData.taskId))
      .limit(1);

    if (!currentTask) {
      return jsonRpcError(requestId, INTERNAL_ERROR, 'Current task not found');
    }

    // Targeted queries instead of fetching all project tasks
    const taskSelect = {
      id: schema.tasks.id,
      title: schema.tasks.title,
      status: schema.tasks.status,
      parentTaskId: schema.tasks.parentTaskId,
      outputBranch: schema.tasks.outputBranch,
    };

    // Upstream: parent task (if any)
    const upstream = currentTask.parentTaskId
      ? await db
          .select(taskSelect)
          .from(schema.tasks)
          .where(eq(schema.tasks.id, currentTask.parentTaskId))
          .limit(1)
      : [];

    // Downstream: tasks whose parent is the current task
    const downstream = await db
      .select(taskSelect)
      .from(schema.tasks)
      .where(
        and(
          eq(schema.tasks.parentTaskId, tokenData.taskId),
          eq(schema.tasks.projectId, tokenData.projectId)
        )
      )
      .limit(50);

    // Siblings: tasks with the same parent (excluding self)
    const siblings = currentTask.parentTaskId
      ? (
          await db
            .select(taskSelect)
            .from(schema.tasks)
            .where(
              and(
                eq(schema.tasks.parentTaskId, currentTask.parentTaskId),
                eq(schema.tasks.projectId, tokenData.projectId)
              )
            )
            .limit(51)
        ).filter((t) => t.id !== tokenData.taskId)
      : [];

    return jsonRpcSuccess(requestId, {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              currentTask: { id: currentTask.id, title: currentTask.title },
              upstream: upstream.map((t) => ({
                id: t.id,
                title: t.title,
                status: t.status,
                branch: t.outputBranch,
              })),
              downstream: downstream.map((t) => ({
                id: t.id,
                title: t.title,
                status: t.status,
                branch: t.outputBranch,
              })),
              siblings: siblings.map((t) => ({
                id: t.id,
                title: t.title,
                status: t.status,
                branch: t.outputBranch,
              })),
            },
            null,
            2
          ),
        },
      ],
    });
  } catch (e) {
    return jsonRpcError(
      requestId,
      INTERNAL_ERROR,
      `Failed to get task dependencies: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export async function handleReportEnvironmentIssue(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const category = params.category;
  const severity = params.severity;
  const description = params.description;

  if (typeof category !== 'string' || !category.trim()) {
    return jsonRpcError(requestId, INVALID_PARAMS, 'category is required');
  }
  if (typeof severity !== 'string' || !['low', 'medium', 'high', 'critical'].includes(severity)) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'severity must be one of: low, medium, high, critical'
    );
  }
  if (typeof description !== 'string' || !description.trim()) {
    return jsonRpcError(requestId, INVALID_PARAMS, 'description is required');
  }

  try {
    const messageLimit = getFieldLimit(
      env,
      'OBSERVABILITY_ERROR_MESSAGE_MAX_LENGTH',
      DEFAULT_MAX_MESSAGE_LENGTH
    );
    const contextLimit = getFieldLimit(
      env,
      'OBSERVABILITY_ERROR_CONTEXT_MAX_LENGTH',
      DEFAULT_MAX_CONTEXT_LENGTH
    );
    const safeCategory = truncate(redactEnvironmentReportData(category), messageLimit);
    const context = {
      severity,
      category: safeCategory,
      projectId: tokenData.projectId,
      workspaceId: tokenData.workspaceId,
      taskId: tokenData.taskId || null,
      sessionId: tokenData.chatSessionId ?? null,
      agentSessionId: tokenData.agentSessionId ?? null,
    };
    const diagnosticLimit = Math.min(
      parsePositiveInt(env.WORKSPACE_TOOL_DIAGNOSTIC_MAX_BYTES, DEFAULT_DIAGNOSTIC_MAX_BYTES),
      Math.max(
        0,
        contextLimit -
          JSON.stringify({ ...context, diagnosticData: null }).length +
          JSON.stringify(null).length
      )
    );
    // Redact the complete value before any preview/truncation can sever a secret's shape.
    let diagnosticData: unknown =
      params.diagnosticData === undefined
        ? undefined
        : JSON.parse(
            serializeBoundedContext(
              { data: redactEnvironmentReportData(params.diagnosticData) },
              diagnosticLimit
            )
          );
    if (
      diagnosticData !== undefined &&
      new TextEncoder().encode(JSON.stringify(diagnosticData)).byteLength > diagnosticLimit
    ) {
      diagnosticData = { contextTruncated: true };
    }
    if (
      diagnosticData !== undefined &&
      new TextEncoder().encode(JSON.stringify(diagnosticData)).byteLength > diagnosticLimit
    ) {
      throw new Error('Diagnostic budget cannot hold truncation metadata');
    }
    const storedContext = {
      ...context,
      ...(diagnosticData === undefined ? {} : { diagnosticData }),
    };
    // Do not let the generic context sentinel discard verified attribution/category/severity.
    if (JSON.stringify(storedContext).length > contextLimit)
      throw new Error('Report metadata exceeds storage limit');
    const level = severity === 'low' ? 'info' : severity === 'medium' ? 'warn' : 'error';
    await persistErrorBatchStrict(
      env.OBSERVABILITY_DATABASE,
      [
        {
          id: `${ENVIRONMENT_REPORT_ID_PREFIX}${crypto.randomUUID()}`,
          source: 'api',
          level,
          message: `[Environment report: ${severity}] [${safeCategory}] ${redactEnvironmentReportData(description)}`,
          context: storedContext,
          userId: tokenData.userId,
          workspaceId: tokenData.workspaceId,
          taskId: tokenData.taskId || null,
          sessionId: tokenData.chatSessionId ?? null,
        },
      ],
      env
    );

    return jsonRpcSuccess(requestId, {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ status: 'reported', category: safeCategory, severity }),
        },
      ],
    });
  } catch {
    // Storage exceptions may echo SQL bind values. Never log the exception/report here.
    log.warn('workspace_tools.report_issue_failed');
    return jsonRpcSuccess(requestId, {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            status: 'report_failed',
            note: 'Issue storage could not be confirmed. Retry later.',
          }),
        },
      ],
    });
  }
}
