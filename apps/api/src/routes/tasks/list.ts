/**
 * `GET /api/projects/:projectId/tasks` — the project task list.
 *
 * Split out of `crud.ts`, which is over the file-size ceiling (rule 18).
 */
import type { ListTasksResponse } from '@simple-agent-manager/shared';
import type { SQL } from 'drizzle-orm';
import { and, desc, eq, gte, lt } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { toTaskResponse } from '../../lib/mappers';
import { parsePositiveInt, requireRouteParam } from '../../lib/route-helpers';
import { getUserId, requireApproved, requireAuth } from '../../middleware/auth';
import { errors } from '../../middleware/error';
import { requireProjectCapability } from '../../middleware/project-auth';
import { resolveTaskAgentProfileHints } from '../../services/agent-profile-display';
import { getRuntimeLimits } from '../../services/limits';
import { isTaskStatus } from '../../services/task-status';
import { computeBlockedSet, parseTaskSortOrder } from './_helpers';

export const listRoutes = new Hono<{ Bindings: Env }>();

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

  let query = db
    .select()
    .from(schema.tasks)
    .where(and(...conditions))
    .$dynamic();

  if (sort === 'updatedAtDesc') {
    query = query.orderBy(desc(schema.tasks.updatedAt), desc(schema.tasks.id));
  } else if (sort === 'priorityDesc') {
    query = query.orderBy(
      desc(schema.tasks.priority),
      desc(schema.tasks.updatedAt),
      desc(schema.tasks.id)
    );
  } else {
    query = query.orderBy(desc(schema.tasks.createdAt), desc(schema.tasks.id));
  }

  const rows = await query.limit(limit + 1);

  const hasNextPage = rows.length > limit;
  const tasks = hasNextPage ? rows.slice(0, limit) : rows;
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
    nextCursor: hasNextPage ? (tasks[tasks.length - 1]?.id ?? null) : null,
  };

  return c.json(response);
});
