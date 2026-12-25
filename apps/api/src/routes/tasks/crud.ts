import { cronToHumanReadable } from '@simple-agent-manager/cron';
import { toOperationHttpError } from '@simple-agent-manager/operations';
import { applyIdeaStatusTransition, isIdeaStatus } from '@simple-agent-manager/operations';
import { getIdeaSessionLinks } from '@simple-agent-manager/operations';
import {
  type ListTaskEventsResponse,
  type ListTasksResponse,
  type TaskActorType,
  type TaskDetailResponse,
  type TaskStatus,
  type TaskTriggerExecutionInfo,
  type TaskTriggerInfo,
} from '@simple-agent-manager/shared';
import type { SQL } from 'drizzle-orm';
import { and, count, desc, eq, exists, gte, isNull, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { toDependencyResponse, toTaskResponse } from '../../lib/mappers';
import { parsePositiveInt, requireRouteParam } from '../../lib/route-helpers';
import { ulid } from '../../lib/ulid';
import { getUserId, requireApproved, requireAuth } from '../../middleware/auth';
import { errors } from '../../middleware/error';
import { requireOwnedWorkspace, requireProjectCapability } from '../../middleware/project-auth';
import { operationDeps, webOperationContext } from '../../operation-ports';
import {
  CreateTaskDependencySchema,
  CreateTaskSchema,
  DelegateTaskSchema,
  jsonValidator,
  UpdateTaskSchema,
  UpdateTaskStatusSchema,
} from '../../schemas';
import {
  resolveTaskAgentProfileHint,
  resolveTaskAgentProfileHints,
} from '../../services/agent-profile-display';
import { cancelTask } from '../../services/cancel-task';
import { getRuntimeLimits } from '../../services/limits';
import * as projectDataService from '../../services/project-data';
import {
  isLifecycleTaskStatus,
  recordTaskLifecycleEventBestEffort,
} from '../../services/project-lifecycle-events';
import { type TaskDependencyEdge, wouldCreateTaskDependencyCycle } from '../../services/task-graph';
import {
  canTransitionTaskStatus,
  getAllowedTaskTransitions,
  isExecutableTaskStatus,
  isTaskStatus,
} from '../../services/task-status';
import { cleanupTerminalTaskResourcesOrThrow } from '../../services/task-terminal-cleanup';
import { deleteKeptSavesForChat } from '../../services/session-kept-saves';
import { cleanupWorkspaceForDeletion } from '../../services/workspace-cleanup';
import {
  appendStatusEvent,
  computeBlockedForTask,
  computeBlockedSet,
  getTaskDependencies,
  parseTaskSortOrder,
  requireProjectTaskById,
  setTaskStatus,
} from './_helpers';

const crudRoutes = new Hono<{ Bindings: Env }>();

async function toDisplayTaskResponse(
  db: ReturnType<typeof drizzle<typeof schema>>,
  task: schema.Task,
  projectId: string,
  userId: string,
  blocked = false
) {
  const displayProfileHint = await resolveTaskAgentProfileHint(db, {
    hint: task.agentProfileHint,
    projectId,
    userId,
  });
  return toTaskResponse(task, blocked, displayProfileHint);
}

// Auth applied per-route to avoid Hono middleware leak across sibling subrouters.
// The callback route has been extracted to callback.ts (mounted before projectsRoutes).
// See .claude/rules/06-api-patterns.md and docs/notes/2026-05-12-task-callback-middleware-leak-postmortem.md.

crudRoutes.post(
  '/',
  requireAuth(),
  requireApproved(),
  jsonValidator(CreateTaskSchema),
  async (c) => {
    const userId = getUserId(c);
    const projectId = requireRouteParam(c, 'projectId');
    const db = drizzle(c.env.DATABASE, { schema });
    const limits = getRuntimeLimits(c.env);
    const body = c.req.valid('json');

    const project = await requireProjectCapability(db, projectId, userId, 'task:write');

    const title = body.title?.trim();
    if (!title) {
      throw errors.badRequest('title is required');
    }

    const [taskCountRow] = await db
      .select({ count: count() })
      .from(schema.tasks)
      .where(eq(schema.tasks.projectId, project.id));

    if ((taskCountRow?.count ?? 0) >= limits.maxTasksPerProject) {
      throw errors.badRequest(`Maximum ${limits.maxTasksPerProject} tasks allowed per project`);
    }

    let parentTaskId: string | null = null;
    if (body.parentTaskId) {
      const parent = await requireProjectTaskById(db, project.id, body.parentTaskId);
      if (parent.projectId !== project.id) {
        throw errors.badRequest('parentTaskId must reference a task in the same project');
      }
      parentTaskId = parent.id;
    }

    const now = new Date().toISOString();
    const taskId = ulid();

    await db.insert(schema.tasks).values({
      id: taskId,
      projectId: project.id,
      userId,
      parentTaskId,
      workspaceId: null,
      title,
      description: body.description?.trim() || null,
      status: 'draft',
      // Deliberately NOT an idea. This route creates an ordinary task, which starts out
      // undispatched; `is_idea` stays 0, so it does not appear in Ideas and the idea
      // transition table cannot move it (`operations/idea-identity.ts`). Before the flag
      // existed an idea was "a task in `draft`", which is also what this row is — so every
      // task created here was readable and completable as an idea by any project member.
      priority: body.priority ?? 0,
      agentProfileHint: body.agentProfileHint?.trim() || null,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    });

    await appendStatusEvent(db, taskId, null, 'draft', 'user', userId, 'Task created');

    const rows = await db.select().from(schema.tasks).where(eq(schema.tasks.id, taskId)).limit(1);

    const task = rows[0];
    if (!task) {
      throw errors.internal('Failed to load created task');
    }

    return c.json(await toDisplayTaskResponse(db, task, projectId, userId), 201);
  }
);

crudRoutes.get('/', requireAuth(), requireApproved(), async (c) => {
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

crudRoutes.get('/:taskId', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);
  const projectId = requireRouteParam(c, 'projectId');
  const taskId = requireRouteParam(c, 'taskId');
  const db = drizzle(c.env.DATABASE, { schema });

  await requireProjectCapability(db, projectId, userId, 'task:read');
  const task = await requireProjectTaskById(db, projectId, taskId);
  const dependencies = await getTaskDependencies(db, task.id);
  const blocked = await computeBlockedForTask(db, task.id);
  const displayProfileHint = await resolveTaskAgentProfileHint(db, {
    hint: task.agentProfileHint,
    projectId,
    userId,
  });

  // Enrich with trigger info when task was trigger-spawned
  let trigger: TaskTriggerInfo | undefined;
  let triggerExecution: TaskTriggerExecutionInfo | undefined;

  if (task.triggerId) {
    const [triggerRow] = await db
      .select({
        id: schema.triggers.id,
        name: schema.triggers.name,
        cronExpression: schema.triggers.cronExpression,
        cronTimezone: schema.triggers.cronTimezone,
      })
      .from(schema.triggers)
      .where(eq(schema.triggers.id, task.triggerId))
      .limit(1);

    if (triggerRow) {
      trigger = {
        id: triggerRow.id,
        name: triggerRow.name,
        cronExpression: triggerRow.cronExpression,
        cronTimezone: triggerRow.cronTimezone ?? 'UTC',
        cronHumanReadable: triggerRow.cronExpression
          ? cronToHumanReadable(triggerRow.cronExpression, triggerRow.cronTimezone ?? 'UTC')
          : undefined,
      };
    }
  }

  if (task.triggerExecutionId) {
    const [execRow] = await db
      .select({
        id: schema.triggerExecutions.id,
        sequenceNumber: schema.triggerExecutions.sequenceNumber,
        scheduledAt: schema.triggerExecutions.scheduledAt,
      })
      .from(schema.triggerExecutions)
      .where(eq(schema.triggerExecutions.id, task.triggerExecutionId))
      .limit(1);

    if (execRow) {
      triggerExecution = {
        id: execRow.id,
        sequenceNumber: execRow.sequenceNumber ?? 0,
        scheduledAt: execRow.scheduledAt ?? '',
      };
    }
  }

  const response: TaskDetailResponse = {
    ...toTaskResponse(task, blocked, displayProfileHint),
    dependencies: dependencies.map(toDependencyResponse),
    blocked,
    trigger,
    triggerExecution,
  };

  return c.json(response);
});

crudRoutes.patch(
  '/:taskId',
  requireAuth(),
  requireApproved(),
  jsonValidator(UpdateTaskSchema),
  async (c) => {
    const userId = getUserId(c);
    const projectId = requireRouteParam(c, 'projectId');
    const taskId = requireRouteParam(c, 'taskId');
    const db = drizzle(c.env.DATABASE, { schema });
    const body = c.req.valid('json');

    await requireProjectCapability(db, projectId, userId, 'task:write');
    const task = await requireProjectTaskById(db, projectId, taskId);

    if (
      body.title === undefined &&
      body.description === undefined &&
      body.priority === undefined &&
      body.parentTaskId === undefined
    ) {
      throw errors.badRequest('At least one field is required');
    }

    const nextValues: Partial<schema.NewTask> = {
      updatedAt: new Date().toISOString(),
    };

    if (body.title !== undefined) {
      const title = body.title.trim();
      if (!title) {
        throw errors.badRequest('title cannot be empty');
      }
      nextValues.title = title;
    }

    if (body.description !== undefined) {
      nextValues.description = body.description?.trim() || null;
    }

    if (body.priority !== undefined) {
      if (!Number.isInteger(body.priority)) {
        throw errors.badRequest('priority must be an integer');
      }
      nextValues.priority = body.priority;
    }

    if (body.parentTaskId !== undefined) {
      if (body.parentTaskId === null) {
        nextValues.parentTaskId = null;
      } else {
        const parentTaskId = body.parentTaskId.trim();
        if (!parentTaskId) {
          throw errors.badRequest('parentTaskId cannot be empty');
        }
        if (parentTaskId === task.id) {
          throw errors.badRequest('Task cannot be its own parent');
        }
        const parent = await requireProjectTaskById(db, projectId, parentTaskId);
        if (parent.projectId !== projectId) {
          throw errors.badRequest('parentTaskId must reference a task in the same project');
        }
        nextValues.parentTaskId = parent.id;
      }
    }

    await db
      .update(schema.tasks)
      .set(nextValues)
      .where(and(eq(schema.tasks.id, task.id), eq(schema.tasks.projectId, projectId)));

    const rows = await db.select().from(schema.tasks).where(eq(schema.tasks.id, task.id)).limit(1);

    const updatedTask = rows[0];
    if (!updatedTask) {
      throw errors.notFound('Task');
    }

    const blocked = await computeBlockedForTask(db, updatedTask.id);
    return c.json(await toDisplayTaskResponse(db, updatedTask, projectId, userId, blocked));
  }
);

crudRoutes.delete('/:taskId', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);
  const projectId = requireRouteParam(c, 'projectId');
  const taskId = requireRouteParam(c, 'taskId');
  const db = drizzle(c.env.DATABASE, { schema });

  await requireProjectCapability(db, projectId, userId, 'task:write');
  const task = await requireProjectTaskById(db, projectId, taskId);

  const [dependentCountRow] = await db
    .select({ count: count() })
    .from(schema.taskDependencies)
    .where(eq(schema.taskDependencies.dependsOnTaskId, task.id));

  if ((dependentCountRow?.count ?? 0) > 0) {
    throw errors.conflict('Cannot delete task while other tasks depend on it');
  }

  await cleanupTerminalTaskResourcesOrThrow(c.env, taskId, {
    status: 'cancelled',
    errorMessage: task.errorMessage,
    requiredUserId: userId,
    projectId,
    failureLogEvent: 'task.delete_cleanup_failed',
    logContext: { projectId, source: 'tasks.delete' },
    destructiveSessionEnd: true,
  });

  // project_id is defence-in-depth (rule 11), matching the other mutations in this file.
  await db
    .delete(schema.tasks)
    .where(and(eq(schema.tasks.id, task.id), eq(schema.tasks.projectId, projectId)));

  return c.json({ success: true });
});

crudRoutes.post(
  '/:taskId/status',
  requireAuth(),
  requireApproved(),
  jsonValidator(UpdateTaskStatusSchema),
  async (c) => {
    const userId = getUserId(c);
    const projectId = requireRouteParam(c, 'projectId');
    const taskId = requireRouteParam(c, 'taskId');
    const db = drizzle(c.env.DATABASE, { schema });
    const body = c.req.valid('json');

    await requireProjectCapability(db, projectId, userId, 'task:write');
    const task = await requireProjectTaskById(db, projectId, taskId);

    if (!isTaskStatus(body.toStatus)) {
      throw errors.badRequest('Invalid toStatus value');
    }

    // An idea is not a task in flight: it has its own transition table, and this route must
    // agree with `update_idea` and the Ideas UI rather than validating with the task table
    // (`operations/idea-transitions.ts`).
    //
    // The flag IS the definition of an idea, so this reads the same thing
    // `ideaTaskPredicateSql` does — the two surfaces cannot disagree about which state machine
    // governs a row (`operations/idea-core.ts`).
    /*
     * ...but only while the row is actually IN that state machine. A legacy `ready` idea can
     * still be delegated (`/delegate`), which sets `delegated` and keeps `is_idea = 1`. Routing
     * on the flag alone then sent a later cancel into the idea table, which has never heard of
     * `delegated`, so the transition was rejected and `cancelTask` and the terminal cleanup
     * never ran — the row stranded mid-flight with no way out. An idea that has been handed to
     * a runner is, for status purposes, a task, and uses the task table like one.
     */
    if (task.isIdea && isIdeaStatus(task.status)) {
      try {
        await applyIdeaStatusTransition(webOperationContext(c, userId), {
          projectId,
          ideaId: task.id,
          status: body.toStatus,
        });
      } catch (error) {
        throw toOperationHttpError(error);
      }
      const ideaRows = await db
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.id, task.id))
        .limit(1);
      const idea = ideaRows[0];
      if (!idea) throw errors.notFound('Idea');
      return c.json(
        await toDisplayTaskResponse(
          db,
          idea,
          projectId,
          userId,
          await computeBlockedForTask(db, idea.id)
        )
      );
    }

    const blocked = await computeBlockedForTask(db, task.id);
    if (blocked && isExecutableTaskStatus(body.toStatus)) {
      throw errors.conflict('Task is blocked by unresolved dependencies');
    }

    if (!isTaskStatus(task.status)) {
      throw errors.badRequest(`Invalid task status in database: ${task.status}`);
    }

    if (!canTransitionTaskStatus(task.status, body.toStatus)) {
      throw errors.conflict(
        `Invalid transition ${task.status} -> ${body.toStatus}. Allowed: ${getAllowedTaskTransitions(task.status).join(', ') || 'none'}`
      );
    }

    if (body.toStatus === 'cancelled') {
      const cancelledTask = await cancelTask(c.env, db, task, userId, {
        ...body,
        waitUntil: (promise) => c.executionCtx.waitUntil(promise),
      });
      const nextBlocked = await computeBlockedForTask(db, cancelledTask.id);
      return c.json(await toDisplayTaskResponse(db, cancelledTask, projectId, userId, nextBlocked));
    }

    const updatedTask = await setTaskStatus(db, task, body.toStatus, 'user', userId, {
      reason: body.reason,
      outputSummary: body.outputSummary,
      outputBranch: body.outputBranch,
      outputPrUrl: body.outputPrUrl,
      errorMessage: body.errorMessage,
    });

    if (task.status !== body.toStatus && isLifecycleTaskStatus(body.toStatus)) {
      c.executionCtx.waitUntil(
        recordTaskLifecycleEventBestEffort(c.env, {
          projectId,
          taskId,
          status: body.toStatus,
          fromStatus: task.status,
          workspaceId: task.workspaceId,
          actorType: 'user',
          actorId: userId,
          reason: body.reason ?? body.errorMessage ?? null,
          source: 'tasks.user_status',
          occurredAt: updatedTask.updatedAt,
          title: task.title,
        })
      );
    }

    // Record activity event for task status change
    c.executionCtx.waitUntil(
      projectDataService
        .recordActivityEvent(
          c.env,
          projectId,
          `task.${body.toStatus}`,
          'user',
          userId,
          null,
          null,
          taskId,
          { title: task.title, fromStatus: task.status, toStatus: body.toStatus }
        )
        .catch((e) => {
          log.warn('task.activity_event_failed', { taskId, error: String(e) });
        })
    );

    // On terminal states, stop/fail the chat session and tear down task runtime resources.
    // requiredUserId scopes resource mutation to the caller so a project member cannot
    // tear down another member's workspace/node by cancelling their task.
    if (body.toStatus === 'completed' || body.toStatus === 'failed') {
      await cleanupTerminalTaskResourcesOrThrow(c.env, taskId, {
        status: body.toStatus,
        errorMessage: updatedTask.errorMessage,
        requiredUserId: userId,
        projectId,
        failureLogEvent: 'task.terminal_cleanup_failed',
        logContext: { projectId, source: 'tasks.status' },
      });
    }

    const nextBlocked = await computeBlockedForTask(db, updatedTask.id);
    return c.json(await toDisplayTaskResponse(db, updatedTask, projectId, userId, nextBlocked));
  }
);

// NOTE: The task callback route (POST /:taskId/status/callback) has been
// extracted to callback.ts and mounted BEFORE projectsRoutes in index.ts
// to avoid the Hono middleware scope leak from projectsRoutes.use('/*', requireAuth()).
// See: docs/notes/2026-05-12-task-callback-middleware-leak-postmortem.md

crudRoutes.post(
  '/:taskId/dependencies',
  requireAuth(),
  requireApproved(),
  jsonValidator(CreateTaskDependencySchema),
  async (c) => {
    const userId = getUserId(c);
    const projectId = requireRouteParam(c, 'projectId');
    const taskId = requireRouteParam(c, 'taskId');
    const db = drizzle(c.env.DATABASE, { schema });
    const limits = getRuntimeLimits(c.env);
    const body = c.req.valid('json');

    await requireProjectCapability(db, projectId, userId, 'task:write');
    const task = await requireProjectTaskById(db, projectId, taskId);
    const dependsOnTaskId = body.dependsOnTaskId?.trim();

    if (!dependsOnTaskId) {
      throw errors.badRequest('dependsOnTaskId is required');
    }

    if (dependsOnTaskId === task.id) {
      throw errors.badRequest('Task cannot depend on itself');
    }

    const dependencyTask = await requireProjectTaskById(db, projectId, dependsOnTaskId);
    if (dependencyTask.projectId !== projectId) {
      throw errors.badRequest('Dependency task must belong to the same project');
    }

    const [dependencyCountRow] = await db
      .select({ count: count() })
      .from(schema.taskDependencies)
      .where(eq(schema.taskDependencies.taskId, task.id));

    if ((dependencyCountRow?.count ?? 0) >= limits.maxTaskDependenciesPerTask) {
      throw errors.badRequest(
        `Maximum ${limits.maxTaskDependenciesPerTask} dependencies allowed per task`
      );
    }

    const projectEdges = await db
      .select({
        taskId: schema.taskDependencies.taskId,
        dependsOnTaskId: schema.taskDependencies.dependsOnTaskId,
      })
      .from(schema.taskDependencies)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskDependencies.taskId))
      .where(eq(schema.tasks.projectId, projectId));

    const edges: TaskDependencyEdge[] = projectEdges.map((edge) => ({
      taskId: edge.taskId,
      dependsOnTaskId: edge.dependsOnTaskId,
    }));

    if (wouldCreateTaskDependencyCycle(task.id, dependencyTask.id, edges)) {
      throw errors.conflict('Dependency would create a cycle');
    }

    const now = new Date().toISOString();
    try {
      await db.insert(schema.taskDependencies).values({
        taskId: task.id,
        dependsOnTaskId: dependencyTask.id,
        createdBy: userId,
        createdAt: now,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.toLowerCase().includes('unique')) {
        throw errors.conflict('Dependency already exists');
      }
      throw error;
    }

    return c.json(
      {
        taskId: task.id,
        dependsOnTaskId: dependencyTask.id,
        createdAt: now,
      },
      201
    );
  }
);

crudRoutes.delete('/:taskId/dependencies', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);
  const projectId = requireRouteParam(c, 'projectId');
  const taskId = requireRouteParam(c, 'taskId');
  const dependsOnTaskId = c.req.query('dependsOnTaskId')?.trim();
  const db = drizzle(c.env.DATABASE, { schema });

  await requireProjectCapability(db, projectId, userId, 'task:write');
  await requireProjectTaskById(db, projectId, taskId);

  if (!dependsOnTaskId) {
    throw errors.badRequest('dependsOnTaskId query parameter is required');
  }

  const result = await db
    .delete(schema.taskDependencies)
    .where(
      and(
        eq(schema.taskDependencies.taskId, taskId),
        eq(schema.taskDependencies.dependsOnTaskId, dependsOnTaskId)
      )
    )
    .returning();

  if (result.length === 0) {
    throw errors.notFound('Task dependency');
  }

  return c.json({ success: true });
});

crudRoutes.post(
  '/:taskId/delegate',
  requireAuth(),
  requireApproved(),
  jsonValidator(DelegateTaskSchema),
  async (c) => {
    const userId = getUserId(c);
    const projectId = requireRouteParam(c, 'projectId');
    const taskId = requireRouteParam(c, 'taskId');
    const db = drizzle(c.env.DATABASE, { schema });
    const body = c.req.valid('json');

    await requireProjectCapability(db, projectId, userId, 'task:write');
    const task = await requireProjectTaskById(db, projectId, taskId);

    // Reachable for an idea only if that idea is ALREADY `ready`. Nothing can put one there
    // any more: the idea transition table no longer offers `draft -> ready`, because ideas
    // are not run in place — Start work creates a new linked task instead. Rows that reached
    // `ready` before that keep this path rather than being stranded with no way to run
    // (`operations/idea-transitions.ts`, rule 71).
    if (task.status !== 'ready') {
      throw errors.conflict('Only ready tasks can be delegated');
    }

    const blocked = await computeBlockedForTask(db, task.id);
    if (blocked) {
      throw errors.conflict('Blocked tasks cannot be delegated');
    }

    const workspaceId = body.workspaceId?.trim();
    if (!workspaceId) {
      throw errors.badRequest('workspaceId is required');
    }

    const workspace = await requireOwnedWorkspace(db, workspaceId, userId);
    if (workspace.projectId !== projectId) {
      throw errors.notFound('Workspace');
    }
    if (workspace.status !== 'running') {
      throw errors.badRequest('Workspace must be running to accept delegated tasks');
    }

    const now = new Date().toISOString();

    await db
      .update(schema.tasks)
      .set({
        workspaceId: workspace.id,
        status: 'delegated',
        updatedAt: now,
      })
      .where(and(eq(schema.tasks.id, task.id), eq(schema.tasks.projectId, projectId)));

    await appendStatusEvent(
      db,
      task.id,
      task.status as TaskStatus,
      'delegated',
      'user',
      userId,
      'Delegated to workspace'
    );

    const rows = await db.select().from(schema.tasks).where(eq(schema.tasks.id, task.id)).limit(1);

    const updatedTask = rows[0];
    if (!updatedTask) {
      throw errors.notFound('Task');
    }

    return c.json(await toDisplayTaskResponse(db, updatedTask, projectId, userId));
  }
);

crudRoutes.get('/:taskId/events', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);
  const projectId = requireRouteParam(c, 'projectId');
  const taskId = requireRouteParam(c, 'taskId');
  const db = drizzle(c.env.DATABASE, { schema });
  const limits = getRuntimeLimits(c.env);

  await requireProjectCapability(db, projectId, userId, 'task:read');
  await requireProjectTaskById(db, projectId, taskId);

  const requestedLimit = parsePositiveInt(c.req.query('limit'), limits.taskListDefaultPageSize);
  const limit = Math.min(requestedLimit, limits.taskListMaxPageSize);

  const events = await db
    .select()
    .from(schema.taskStatusEvents)
    .where(eq(schema.taskStatusEvents.taskId, taskId))
    .orderBy(desc(schema.taskStatusEvents.createdAt))
    .limit(limit);

  const response: ListTaskEventsResponse = {
    events: events.map((event) => ({
      id: event.id,
      taskId: event.taskId,
      fromStatus: (event.fromStatus as TaskStatus | null) ?? null,
      toStatus: event.toStatus as TaskStatus,
      actorType: event.actorType as TaskActorType,
      actorId: event.actorId,
      reason: event.reason,
      createdAt: event.createdAt,
    })),
  };

  return c.json(response);
});

// ─── Close conversation endpoint ──────────────────────────────────────────────
// Human-initiated completion for conversation-mode tasks.
// POST /api/projects/:projectId/tasks/:taskId/close
crudRoutes.post('/:taskId/close', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);
  const projectId = requireRouteParam(c, 'projectId');
  const taskId = requireRouteParam(c, 'taskId');
  const db = drizzle(c.env.DATABASE, { schema });

  await requireProjectCapability(db, projectId, userId, 'task:write');
  const task = await requireProjectTaskById(db, projectId, taskId);

  // Only conversation-mode tasks can be closed via this endpoint
  if (task.taskMode !== 'conversation') {
    throw errors.badRequest(
      'Only conversation-mode tasks can be closed via this endpoint. Use complete_task for task-mode tasks.'
    );
  }

  // A completed conversation may retry interrupted cleanup without a second transition.
  const closableStatuses: TaskStatus[] = ['in_progress', 'delegated', 'sleeping'];
  if (task.status !== 'completed' && !closableStatuses.includes(task.status as TaskStatus)) {
    throw errors.badRequest(
      `Task cannot be closed from status '${task.status}'. Must be in_progress, delegated or sleeping.`
    );
  }

  // Resolve the exact caller-owned workspace before claiming archive intent.
  // Cleanup revalidates this identity, rather than adopting a later assignment.
  const [workspace] = task.workspaceId
    ? await db
        .select()
        .from(schema.workspaces)
        .where(
          and(
            eq(schema.workspaces.id, task.workspaceId),
            eq(schema.workspaces.userId, userId),
            eq(schema.workspaces.projectId, projectId),
            task.chatSessionId ? eq(schema.workspaces.chatSessionId, task.chatSessionId) : undefined
          )
        )
        .limit(1)
    : [];
  const archiveChatSessionId = task.chatSessionId ?? workspace?.chatSessionId ?? null;

  const now = task.completedAt ?? new Date().toISOString();

  const archiveRevision = task.status === 'completed' ? task.updatedAt : now;

  // Fence wake/assignment/status changes between lookup and terminal transition.
  const [rows] = await db.batch([
    db
      .update(schema.tasks)
      .set({
        status: 'completed',
        completedAt: now,
        executionStep: null,
        updatedAt: archiveRevision,
      })
      .where(
        and(
          eq(schema.tasks.id, taskId),
          eq(schema.tasks.projectId, projectId),
          eq(schema.tasks.status, task.status),
          eq(schema.tasks.updatedAt, task.updatedAt),
          task.workspaceId === null
            ? isNull(schema.tasks.workspaceId)
            : eq(schema.tasks.workspaceId, task.workspaceId)
        )
      )
      .returning({ id: schema.tasks.id }),
    db
      .update(schema.sessionSnapshots)
      // Archive is irreversible: revoke both future and already-claimed wakes
      // in the same transaction as completion, before asynchronous teardown.
      // Keep object keys/metadata until authorized runtime deletion is proven.
      .set({ sleepingAt: null, recoveryAttemptId: null })
      .where(
        and(
          eq(schema.sessionSnapshots.projectId, projectId),
          // Project members may archive the task, but may only revoke the
          // recovery claim belonging to its exact workspace owner.
          exists(
            db
              .select({ id: schema.workspaces.id })
              .from(schema.workspaces)
              .where(
                and(
                  eq(schema.workspaces.id, schema.sessionSnapshots.workspaceId),
                  eq(schema.workspaces.projectId, projectId),
                  eq(schema.workspaces.chatSessionId, schema.sessionSnapshots.chatSessionId),
                  eq(schema.workspaces.userId, schema.sessionSnapshots.userId)
                )
              )
          ),
          archiveChatSessionId === null
            ? sql`0`
            : eq(schema.sessionSnapshots.chatSessionId, archiveChatSessionId),
          task.workspaceId === null
            ? sql`0`
            : eq(schema.sessionSnapshots.workspaceId, task.workspaceId),
          exists(
            db
              .select({ id: schema.tasks.id })
              .from(schema.tasks)
              .where(
                and(
                  eq(schema.tasks.id, taskId),
                  eq(schema.tasks.projectId, projectId),
                  eq(schema.tasks.status, 'completed'),
                  eq(schema.tasks.updatedAt, archiveRevision)
                )
              )
          )
        )
      ),
  ]);
  if (rows.length === 0) {
    throw errors.conflict('Conversation changed while archiving. Refresh and try again.');
  }

  if (task.status !== 'completed') {
    await appendStatusEvent(
      db,
      taskId,
      task.status as TaskStatus,
      'completed',
      'user',
      userId,
      'Conversation closed by user'
    );

    c.executionCtx.waitUntil(
      recordTaskLifecycleEventBestEffort(c.env, {
        projectId,
        taskId,
        status: 'completed',
        fromStatus: task.status,
        workspaceId: task.workspaceId,
        actorType: 'user',
        actorId: userId,
        reason: 'Conversation closed by user',
        source: 'tasks.conversation_close',
        occurredAt: now,
        title: task.title,
      })
    );

    // Record activity event (best-effort)
    c.executionCtx.waitUntil(
      projectDataService
        .recordActivityEvent(
          c.env,
          projectId,
          'task.completed',
          'user',
          userId,
          null,
          null,
          taskId,
          { reason: 'Conversation closed by user' }
        )
        .catch(() => {
          /* best-effort */
        })
    );
  }

  // Immediately clean up the linked workspace so Archive has the same
  // user-visible lifecycle semantics as Complete & Delete.
  //
  // The workspace lookup is deliberately caller-scoped, mirroring cleanupTaskRun's
  // requiredUserId guard: closing a shared conversation task is project-authorized, but
  // destroying the workspace it ran on is not — a member must never delete another
  // member's compute by archiving their conversation. When the caller does not own the
  // workspace we skip and log, leaving teardown to the node-cleanup sweep.
  if (task.workspaceId) {
    if (workspace) {
      const cleanup = await cleanupWorkspaceForDeletion({
        db,
        env: c.env,
        workspace,
        userId,
        logContext: { taskId, projectId, closePath: 'conversation' },
      });
      if (cleanup.status === 'retry') {
        throw errors.conflict(
          'Conversation archived; workspace cleanup is pending. Retry Archive to check cleanup.'
        );
      }
      if (cleanup.status === 'fenced' || cleanup.status === 'superseded') {
        throw errors.conflict(
          'Conversation archived; workspace changed during cleanup and was preserved.'
        );
      }
    } else {
      log.info('task.close.workspace_cleanup_skipped_owner_mismatch', {
        taskId,
        projectId,
        workspaceId: task.workspaceId,
        requiredUserId: userId,
        action: 'skipped',
      });
    }
  }

  // An archived chat cannot wake, so nobody could recover its kept saves. Best effort: they expire.
  if (archiveChatSessionId) {
    c.executionCtx.waitUntil(
      deleteKeptSavesForChat(c.env, {
        chatSessionId: archiveChatSessionId,
        projectId,
        userId,
      }).catch((error) =>
        log.warn('task.close.kept_save_delete_failed', { taskId, projectId, error: String(error) })
      )
    );
  }

  log.info('task.conversation_closed', { taskId, projectId, userId });

  return c.json({ status: 'completed', closedAt: now });
});

/**
 * GET /api/projects/:projectId/tasks/:taskId/sessions
 * List all chat sessions linked to a task (idea). Useful for the Ideas page timeline.
 */
crudRoutes.get('/:taskId/sessions', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);
  const projectId = requireRouteParam(c, 'projectId');
  const taskId = requireRouteParam(c, 'taskId');
  const db = drizzle(c.env.DATABASE, { schema });

  await requireProjectCapability(db, projectId, userId, 'task:read');

  const sessions = await getIdeaSessionLinks(operationDeps(c.env), projectId, taskId);

  return c.json({ sessions, count: sessions.length });
});

export { crudRoutes };
