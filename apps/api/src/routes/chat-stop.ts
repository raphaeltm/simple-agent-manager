import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type { Hono } from 'hono';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log, serializeError } from '../lib/logger';
import { requireRouteParam } from '../lib/route-helpers';
import { ulid } from '../lib/ulid';
import { getUserId } from '../middleware/auth';
import { requireProjectCapability } from '../middleware/project-auth';
import * as chatPersistence from '../services/chat-persistence';
import { requireSessionWriter } from '../services/session-access';
import { deleteKeptSavesForChat } from '../services/session-kept-saves';
import { ensureSessionTaskBacked } from '../services/session-task-repair';
import { isSleepingContainerRuntime } from '../services/sleeping-container-runtime';
import { retireTaskCancellationPrompts } from '../services/task-cancellation-prompts';
import { taskRecoveryCancellationQuery } from '../services/task-recovery-cancellation';
import { canTransitionTaskStatus, isTaskStatus } from '../services/task-status';
import {
  cleanupTerminalTaskResources,
  type TerminalTaskCleanupStatus,
} from '../services/task-terminal-cleanup';
import { resolveLiveAgentSessionForChat } from './chat-workspace-resolver';

type Database = ReturnType<typeof drizzle<typeof schema>>;

interface StopRouteContext {
  projectId: string;
  sessionId: string;
  /** The session owner: selects the task, workspace and node. */
  userId: string;
  /** The person archiving (the owner or a grantee): recorded as the actor. */
  actorUserId: string;
  assertEffectAllowed?: () => Promise<void>;
  requireStopAcknowledgement?: boolean;
}

type TaskForStop = {
  id: string;
  status: string;
  errorMessage: string | null;
  projectId: string;
  userId: string;
  chatSessionId: string | null;
  workspaceId: string | null;
};

async function findTaskForStop(
  db: Database,
  taskId: string,
  context: StopRouteContext
): Promise<TaskForStop | undefined> {
  const [task] = await db
    .select({
      id: schema.tasks.id,
      status: schema.tasks.status,
      errorMessage: schema.tasks.errorMessage,
      projectId: schema.tasks.projectId,
      userId: schema.tasks.userId,
      chatSessionId: schema.tasks.chatSessionId,
      workspaceId: schema.tasks.workspaceId,
    })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.id, taskId),
        eq(schema.tasks.projectId, context.projectId),
        eq(schema.tasks.userId, context.userId)
      )
    )
    .limit(1);

  return task;
}

function getTerminalTaskStatus(task: TaskForStop | undefined): TerminalTaskCleanupStatus | null {
  if (task?.status === 'completed' || task?.status === 'failed' || task?.status === 'cancelled') {
    return task.status;
  }

  return null;
}

async function cancelExecutableTaskForArchive(
  db: Database,
  task: TaskForStop,
  taskId: string,
  userId: string
): Promise<void> {
  if (!isTaskStatus(task.status) || !canTransitionTaskStatus(task.status, 'cancelled')) {
    return;
  }

  const now = new Date().toISOString();
  const [cancelled] = await db.batch([
    db
      .update(schema.tasks)
      .set({
        status: 'cancelled',
        errorMessage: 'Archived by user',
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.tasks.id, taskId),
          eq(schema.tasks.projectId, task.projectId),
          eq(schema.tasks.status, task.status)
        )
      )
      .returning({ id: schema.tasks.id }),
    taskRecoveryCancellationQuery(db, task, now),
  ]);
  if (!cancelled.length) return;
  await db.insert(schema.taskStatusEvents).values({
    id: ulid(),
    taskId,
    fromStatus: task.status,
    toStatus: 'cancelled',
    actorType: 'user',
    actorId: userId,
    reason: 'Archived by user',
    createdAt: now,
  });
}

async function stopTaskBackedSession(
  env: Env,
  db: Database,
  taskId: string,
  context: StopRouteContext
): Promise<void> {
  const task = await findTaskForStop(db, taskId, context);
  const terminalStatus = getTerminalTaskStatus(task);
  await context.assertEffectAllowed?.();

  if (task && !terminalStatus) {
    await retireTaskCancellationPrompts(env, task, context.assertEffectAllowed);
    await context.assertEffectAllowed?.();
    await cancelExecutableTaskForArchive(db, task, taskId, context.actorUserId);
  }

  const cleanupStatus: TerminalTaskCleanupStatus = terminalStatus ?? 'cancelled';
  await cleanupTerminalTaskResources(env, taskId, {
    requiredUserId: context.requireStopAcknowledgement ? context.userId : context.actorUserId,
    status: cleanupStatus,
    errorMessage: cleanupStatus === 'failed' ? (task?.errorMessage ?? null) : 'Archived by user',
    destructiveSessionEnd: true,
    requireStopAcknowledgement: context.requireStopAcknowledgement,
    beforeSideEffect: context.assertEffectAllowed,
    logContext: {
      projectId: context.projectId,
      sessionId: context.sessionId,
      stopPath: 'task-session',
    },
  });
}

/**
 * Tell the agent to stop before we tear its workspace down.
 *
 * Archiving used to be silent from the VM's point of view: the control plane
 * cancelled the task row and deleted the workspace while the agent kept running
 * — and kept spending tokens — until teardown reaped it.
 *
 * Strictly best-effort, and deliberately so. The dominant UI path archives an
 * already-sleeping session. A sleeping VM session has no live workspace at all, so
 * `resolveLiveAgentSessionForChat` throws a 404 by design; a sleeping Instant
 * session still resolves, and is skipped rather than woken. Archive must succeed
 * regardless of whether anything was there to signal, so every failure here is
 * logged and swallowed. Unlike `/cancel` (which keeps the session alive and
 * therefore must record a turn end), the teardown that follows is what
 * terminalizes the session state.
 */
async function signalAgentStopBestEffort(
  env: Env,
  db: Database,
  context: StopRouteContext
): Promise<void> {
  try {
    const { workspace, agentSession } = await resolveLiveAgentSessionForChat(db, {
      projectId: context.projectId,
      sessionId: context.sessionId,
      userId: context.userId,
    });
    if (isSleepingContainerRuntime(workspace)) {
      // Nothing runs in a sleeping Instant container, and a request would wake it
      // only for the teardown below to destroy it, racing that teardown's claim on
      // the node row.
      log.info('chat.stop_agent_signal_skipped', {
        projectId: context.projectId,
        sessionId: context.sessionId,
        reason: 'runtime_sleeping',
      });
      return;
    }

    const {
      cancelAgentSessionOnNode,
      stopAgentSessionOnNode,
      getNodeAgentBackgroundRequestTimeoutMs,
    } = await import('../services/node-agent');

    // Both calls run on the BACKGROUND timeout tier, not the interactive one.
    // Neither result is awaited for a decision — the archive proceeds either way
    // — so inheriting the 30s interactive budget would add up to a minute of
    // latency to a foreground archive precisely when the node is unreachable,
    // which is the case where the signal cannot land anyway (.claude/rules/47).
    //
    // Nor may a signal start or recover the container that the teardown below destroys: that
    // recovery holds the container's lifecycle lock, and the teardown would wait for it.
    const signalOptions = {
      requestTimeoutMs: getNodeAgentBackgroundRequestTimeoutMs(env),
      noWakeContainer: true,
      recoverContainerOnTimeout: false,
    };

    // Cancel first so an in-flight prompt is interrupted rather than left to
    // race the stop, then stop the session host itself.
    await context.assertEffectAllowed?.();
    await cancelAgentSessionOnNode(
      workspace.nodeId,
      workspace.id,
      agentSession.id,
      env,
      context.userId,
      signalOptions
    );
    await context.assertEffectAllowed?.();
    await stopAgentSessionOnNode(
      workspace.nodeId,
      workspace.id,
      agentSession.id,
      env,
      context.userId,
      signalOptions
    );
  } catch (err) {
    log.info('chat.stop_agent_signal_skipped', {
      projectId: context.projectId,
      sessionId: context.sessionId,
      ...serializeError(err),
    });
  }
}

export function registerChatStopRoute(chatRoutes: Hono<{ Bindings: Env }>): void {
  /**
   * POST /api/projects/:projectId/sessions/:sessionId/stop
   * Stop a chat session.
   */
  chatRoutes.post('/:sessionId/stop', async (c) => {
    const userId = getUserId(c);
    const projectId = requireRouteParam(c, 'projectId');
    const sessionId = requireRouteParam(c, 'sessionId');
    return c.json(await stopChat(c.env, userId, projectId, sessionId));
  });
}

export async function stopChat(
  env: Env,
  userId: string,
  projectId: string,
  sessionId: string,
  assertEffectAllowed?: () => Promise<void>,
  options: { requireStopAcknowledgement?: boolean } = {}
) {
  const db = drizzle(env.DATABASE, { schema });

  await requireProjectCapability(db, projectId, userId, 'task:write');
  const writer = await requireSessionWriter(env, projectId, sessionId, userId, {
    db,
    action: 'archive this session',
  });

  const context = {
    projectId,
    sessionId,
    userId: writer.ownerUserId,
    actorUserId: userId,
    assertEffectAllowed,
    requireStopAcknowledgement: options.requireStopAcknowledgement,
  };
  await assertEffectAllowed?.();
  const backingTask = await ensureSessionTaskBacked(db, env, {
    projectId,
    sessionId,
    fallbackUserId: writer.ownerUserId,
  });
  // Signal the agent BEFORE teardown — once the workspace row is gone there is
  // nothing left to resolve a node from.
  await signalAgentStopBestEffort(env, db, context);
  await stopTaskBackedSession(env, db, backingTask.id, context);
  await assertEffectAllowed?.();
  await chatPersistence.stopChatSession(env, projectId, sessionId);
  // As with the workspace, somebody else archiving the chat does not delete its owner's saves.
  await deleteKeptSavesForChat(env, { chatSessionId: sessionId, projectId, userId });

  // VM stop retains the workspace row for deferred deletion. SAM must not
  // present a stop acknowledgement as proof that the workspace was deleted.
  return options.requireStopAcknowledgement
    ? { status: 'stopped', workspaceStopped: true }
    : { status: 'stopped', workspaceDeleted: true };
}
