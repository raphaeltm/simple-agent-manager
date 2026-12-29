/** Advisory dispatch admission; the task INSERT repeats concurrency limits atomically. */
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { generateTaskTitle, getTaskTitleConfig } from '../../services/task-title';
import {
  ACTIVE_STATUSES,
  getMcpLimits,
  INVALID_PARAMS,
  jsonRpcError,
  type McpTokenData,
} from './_helpers';

export async function checkDispatchAdmission(
  db: ReturnType<typeof drizzle<typeof schema>>,
  env: Env,
  input: {
    requestId: string | number | null;
    tokenData: McpTokenData;
    description: string;
    currentTask: Pick<schema.Task, 'dispatchDepth'>;
    project: schema.Project;
  }
) {
  const { requestId, tokenData, description, currentTask, project } = input;
  const limits = getMcpLimits(env);
  const newDepth = currentTask.dispatchDepth + 1;
  // ── Parallel: pre-flight checks and AI title ────────────────────────────
  const titleConfig = getTaskTitleConfig(env);
  const [[childCountResult], [activeDispatchedResult], taskTitle] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)` })
      .from(schema.tasks)
      .where(
        and(
          eq(schema.tasks.parentTaskId, tokenData.taskId),
          eq(schema.tasks.projectId, tokenData.projectId),
          inArray(schema.tasks.status, ACTIVE_STATUSES)
        )
      ),
    db
      .select({ count: sql<number>`count(*)` })
      .from(schema.tasks)
      .where(
        and(
          eq(schema.tasks.projectId, tokenData.projectId),
          inArray(schema.tasks.status, ACTIVE_STATUSES),
          sql`${schema.tasks.dispatchDepth} > 0`
        )
      ),
    generateTaskTitle(env, description, titleConfig),
  ]);

  // ── Apply per-project overrides to dispatch limits ──────────────────────
  const effectiveMaxDepth = project?.maxDispatchDepth ?? limits.dispatchMaxDepth;
  const effectiveMaxPerTask = project?.maxSubTasksPerTask ?? limits.dispatchMaxPerTask;
  const effectiveMaxActive = project?.maxConcurrentTasks ?? limits.dispatchMaxActivePerProject;

  // Re-check depth with project override (initial check above used platform default)
  if (newDepth > effectiveMaxDepth) {
    log.warn('mcp.dispatch_task.depth_exceeded', {
      taskId: tokenData.taskId,
      projectId: tokenData.projectId,
      currentDepth: currentTask.dispatchDepth,
      maxDepth: effectiveMaxDepth,
    });
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      `Dispatch depth limit exceeded. Current depth: ${currentTask.dispatchDepth}, max allowed: ${effectiveMaxDepth}. ` +
        'Agent-dispatched tasks have a depth limit to prevent runaway recursive spawning.'
    );
  }

  // ── Advisory pre-checks (fast-fail before expensive operations) ─────────
  const childCount = childCountResult?.count ?? 0;
  if (childCount >= effectiveMaxPerTask) {
    log.warn('mcp.dispatch_task.per_task_limit', {
      taskId: tokenData.taskId,
      projectId: tokenData.projectId,
      childCount,
      maxPerTask: effectiveMaxPerTask,
    });
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      `Per-task dispatch limit reached (${childCount}/${effectiveMaxPerTask}). ` +
        'A single agent can only dispatch a limited number of tasks to prevent resource exhaustion.'
    );
  }

  const activeDispatched = activeDispatchedResult?.count ?? 0;
  if (activeDispatched >= effectiveMaxActive) {
    log.warn('mcp.dispatch_task.project_active_limit', {
      projectId: tokenData.projectId,
      activeDispatched,
      maxActive: effectiveMaxActive,
    });
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      `Project has ${activeDispatched} active agent-dispatched tasks (limit: ${effectiveMaxActive}). ` +
        'Wait for existing tasks to complete before dispatching more.'
    );
  }

  return { taskTitle, effectiveMaxPerTask, effectiveMaxActive };
}
