/**
 * `GET /api/projects/:projectId/tasks` — the project task list.
 *
 * Split out of `crud.ts`, which is over the file-size ceiling (rule 18).
 */
import type { ListTasksResponse, ListTaskSummariesResponse } from '@simple-agent-manager/shared';
import type { SQL } from 'drizzle-orm';
import { and, desc, eq, gte, lt } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { type TaskSummaryRow, toTaskResponse, toTaskSummaryResponse } from '../../lib/mappers';
import { parsePositiveInt, requireRouteParam } from '../../lib/route-helpers';
import { getUserId, requireApproved, requireAuth } from '../../middleware/auth';
import { errors } from '../../middleware/error';
import { requireProjectCapability } from '../../middleware/project-auth';
import { resolveTaskAgentProfileHints } from '../../services/agent-profile-display';
import { getRuntimeLimits } from '../../services/limits';
import { isTaskStatus } from '../../services/task-status';
import { computeBlockedSet, parseTaskSortOrder } from './_helpers';

export const listRoutes = new Hono<{ Bindings: Env }>();

/**
 * Columns read for `?fields=summary`. Prompts, results, evidence and placement JSON are most of a
 * task row, so the summary leaves them out of the query and not only out of the response.
 */
const TASK_SUMMARY_COLUMNS = {
  id: schema.tasks.id,
  title: schema.tasks.title,
  parentTaskId: schema.tasks.parentTaskId,
  status: schema.tasks.status,
  terminalReason: schema.tasks.terminalReason,
  errorMessage: schema.tasks.errorMessage,
  executionStep: schema.tasks.executionStep,
  admissionState: schema.tasks.admissionState,
  triggeredBy: schema.tasks.triggeredBy,
  connectorClientName: schema.tasks.connectorClientName,
  dispatchDepth: schema.tasks.dispatchDepth,
  taskMode: schema.tasks.taskMode,
} satisfies Record<keyof TaskSummaryRow, unknown>;

/** Queries read one row past the page; that row only says whether another page follows. */
function toPage<T extends { id: string }>(rows: T[], limit: number) {
  const hasNextPage = rows.length > limit;
  const tasks = hasNextPage ? rows.slice(0, limit) : rows;
  return { tasks, nextCursor: hasNextPage ? (tasks[tasks.length - 1]?.id ?? null) : null };
}

listRoutes.get('/', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);
  const projectId = requireRouteParam(c, 'projectId');
  const db = drizzle(c.env.DATABASE, { schema });
  const limits = getRuntimeLimits(c.env);

  await requireProjectCapability(db, projectId, userId, 'task:read');

  const requestedStatus = c.req.query('status');
  if (requestedStatus && !isTaskStatus(requestedStatus)) {
    throw errors.badRequest('Invalid status filter');
  }

  const minPriorityQuery = c.req.query('minPriority');
  const minPriority = minPriorityQuery ? Number.parseInt(minPriorityQuery, 10) : undefined;
  if (minPriorityQuery && (!Number.isFinite(minPriority) || Number.isNaN(minPriority))) {
    throw errors.badRequest('minPriority must be an integer');
  }

  const fields = c.req.query('fields');
  if (fields && fields !== 'summary') {
    throw errors.badRequest('Invalid fields; use summary or omit it');
  }

  const sort = parseTaskSortOrder(c.req.query('sort'));
  const requestedLimit = parsePositiveInt(c.req.query('limit'), limits.taskListDefaultPageSize);
  const limit = Math.min(requestedLimit, limits.taskListMaxPageSize);
  const cursor = c.req.query('cursor')?.trim();

  const conditions: SQL[] = [eq(schema.tasks.projectId, projectId)];

  if (requestedStatus) {
    conditions.push(eq(schema.tasks.status, requestedStatus));
  }

  if (minPriority !== undefined) {
    conditions.push(gte(schema.tasks.priority, minPriority));
  }

  if (cursor) {
    conditions.push(lt(schema.tasks.id, cursor));
  }

  const where = and(...conditions);
  let orderBy: SQL[];
  if (sort === 'updatedAtDesc') {
    orderBy = [desc(schema.tasks.updatedAt), desc(schema.tasks.id)];
  } else if (sort === 'priorityDesc') {
    orderBy = [desc(schema.tasks.priority), desc(schema.tasks.updatedAt), desc(schema.tasks.id)];
  } else {
    orderBy = [desc(schema.tasks.createdAt), desc(schema.tasks.id)];
  }

  if (fields === 'summary') {
    const { tasks, nextCursor } = toPage(
      await db
        .select(TASK_SUMMARY_COLUMNS)
        .from(schema.tasks)
        .where(where)
        .orderBy(...orderBy)
        .limit(limit + 1),
      limit
    );
    const blockedSet = await computeBlockedSet(
      db,
      tasks.map((task) => task.id)
    );
    const summaries: ListTaskSummariesResponse = {
      tasks: tasks.map((task) => toTaskSummaryResponse(task, blockedSet.has(task.id))),
      nextCursor,
    };
    return c.json(summaries);
  }

  const { tasks, nextCursor } = toPage(
    await db
      .select()
      .from(schema.tasks)
      .where(where)
      .orderBy(...orderBy)
      .limit(limit + 1),
    limit
  );
  const taskIds = tasks.map((task) => task.id);
  // Independent of each other — one reads task_dependencies, the other agent_profiles, and
  // neither consumes the other's result. Concurrent, so the request waits for the slower
  // instead of their sum. This is the highest-round-trip route measured (2618 ms p50).
  const [blockedSet, displayProfileHints] = await Promise.all([
    computeBlockedSet(db, taskIds),
    resolveTaskAgentProfileHints(db, {
      hints: tasks.map((task) => task.agentProfileHint),
      projectId,
      userId,
    }),
  ]);

  const response: ListTasksResponse = {
    tasks: tasks.map((task) =>
      toTaskResponse(
        task,
        blockedSet.has(task.id),
        task.agentProfileHint
          ? (displayProfileHints.get(task.agentProfileHint) ?? task.agentProfileHint)
          : null
      )
    ),
    nextCursor,
  };

  return c.json(response);
});
