import { log } from '../../lib/logger';
import { prepareMessageSessionHandoff } from '../../services/message-session-handoff';
import {
  sessionRecoveryAuthorityRevoked,
  SessionRecoveryAuthorityRevokedError,
} from '../../services/session-recovery-authority-revocation';
import { recoveryWorkspaceWriteFence } from '../../services/session-recovery-workspace-binding';
import { projectDataGuardForReservedSubmission } from './reserved-project-data-guard';
import type { TaskRunnerContext, TaskRunnerState } from './types';

/**
 * TDF-6: Ensure the chat session is linked to the workspace in both D1 and the
 * ProjectData DO. This is idempotent — safe to call on every retry/recovery.
 *
 * D1 update is done FIRST and separately because:
 * - D1 chat_session_id on workspace is used by idle cleanup and task completion hooks
 * - Even if the DO call fails, D1 must have the link for downstream correctness
 */
export async function ensureSessionLinked(
  state: TaskRunnerState,
  workspaceId: string,
  rc: TaskRunnerContext
): Promise<void> {
  const chatSessionId = state.stepResults.chatSessionId;
  if (!chatSessionId) return;

  const now = new Date().toISOString();
  const recoveryFence = recoveryWorkspaceWriteFence(
    state.config.resumeSnapshotChatSessionId
      ? {
          taskId: state.taskId,
          projectId: state.projectId,
          userId: state.userId,
          chatSessionId,
          recoveryAttemptId: state.config.recoveryAttemptId ?? null,
        }
      : undefined
  );

  // Network failure leaves the old binding intact and remains retryable. Only
  // database/link conflicts below are classified as permanent failures.
  const previousSessionId = await prepareMessageSessionHandoff(
    rc.env,
    workspaceId,
    state.projectId,
    state.userId,
    chatSessionId
  );

  try {
    const linked = await rc.env.DATABASE.prepare(
      `UPDATE workspaces SET chat_session_id = ?, updated_at = ? WHERE id = ? AND project_id = ? AND user_id = ? AND chat_session_id IS ? ${recoveryFence.sql}`
    )
      .bind(
        chatSessionId,
        now,
        workspaceId,
        state.projectId,
        state.userId,
        previousSessionId,
        ...recoveryFence.params
      )
      .run();
    if (!linked.meta.changes && !state.config.resumeSnapshotChatSessionId) {
      throw new Error('Workspace session changed concurrently; handoff refused');
    }
    if (state.config.resumeSnapshotChatSessionId && !linked.meta.changes) {
      throw await sessionRecoveryAuthorityRevoked(rc.env.DATABASE, {
        check: 'recovery_attempt_not_current',
        site: 'task_runner.session_linking',
        taskId: state.taskId,
        projectId: state.projectId,
        chatSessionId,
        recoveryAttemptId: state.config.recoveryAttemptId ?? null,
      });
    }

    const taskLink = await rc.env.DATABASE.prepare(
      `UPDATE tasks
       SET chat_session_id = ?, workspace_id = ?, updated_at = ?
       WHERE id = ?
         AND (chat_session_id IS NULL OR chat_session_id = ?)
         AND (workspace_id IS NULL OR workspace_id = ?) ${recoveryFence.sql}`
    )
      .bind(
        chatSessionId,
        workspaceId,
        now,
        state.taskId,
        chatSessionId,
        workspaceId,
        ...recoveryFence.params
      )
      .run();

    if (state.config.resumeSnapshotChatSessionId && !taskLink.meta.changes) {
      throw await sessionRecoveryAuthorityRevoked(rc.env.DATABASE, {
        check: 'recovery_attempt_not_current',
        site: 'task_runner.session_linking.task',
        taskId: state.taskId,
        projectId: state.projectId,
        chatSessionId,
        recoveryAttemptId: state.config.recoveryAttemptId ?? null,
      });
    }
    if (!taskLink.meta.changes) {
      const task = await rc.env.DATABASE.prepare(
        `SELECT chat_session_id, workspace_id FROM tasks WHERE id = ? LIMIT 1`
      )
        .bind(state.taskId)
        .first<{ chat_session_id: string | null; workspace_id: string | null }>();
      if (!task || task.chat_session_id !== chatSessionId || task.workspace_id !== workspaceId) {
        throw new Error(
          `Task ${state.taskId} has conflicting session/workspace linkage ` +
            `(task.chat_session_id=${task?.chat_session_id ?? 'missing'}, ` +
            `task.workspace_id=${task?.workspace_id ?? 'missing'})`
        );
      }
    }

    if (state.config.resumeSnapshotChatSessionId) {
      const { drizzle } = await import('drizzle-orm/d1');
      const schema = await import('../../db/schema');
      const { recordSessionSnapshotRecoveryWorkspace } =
        await import('../../services/session-snapshots');
      const snapshotLinked = await recordSessionSnapshotRecoveryWorkspace(
        drizzle(rc.env.DATABASE, { schema }),
        state.config.resumeSnapshotChatSessionId,
        state.taskId,
        workspaceId,
        state.config.recoveryAttemptId ?? null
      );
      if (!snapshotLinked) {
        throw await sessionRecoveryAuthorityRevoked(rc.env.DATABASE, {
          check: 'recovery_attempt_not_current',
          site: 'task_runner.session_linking.snapshot',
          taskId: state.taskId,
          projectId: state.projectId,
          chatSessionId,
          recoveryAttemptId: state.config.recoveryAttemptId ?? null,
        });
      }
    }

    log.info('task_runner_do.session_d1_linked', {
      taskId: state.taskId,
      sessionId: chatSessionId,
      workspaceId,
    });
  } catch (err) {
    if (err instanceof SessionRecoveryAuthorityRevokedError) throw err;
    log.error('task_runner_do.session_d1_link_failed', {
      taskId: state.taskId,
      sessionId: chatSessionId,
      workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    const permanentError = new Error(
      `Failed to link chatSessionId to workspace ${workspaceId} in D1: ${err instanceof Error ? err.message : String(err)}`
    );
    (permanentError as Error & { permanent: boolean }).permanent = true;
    throw permanentError;
  }

  try {
    const projectDataService = await import('../../services/project-data');
    if (state.config.resumeSnapshotChatSessionId) {
      await rc.assertRecoveryAuthority(state);
      await projectDataService.repairFailedSessionForSnapshotRecovery(
        rc.env,
        state.projectId,
        chatSessionId,
        workspaceId,
        state.taskId,
        state.config.recoveryAttemptId
      );
    }
    await projectDataService.linkSessionToWorkspace(
      rc.env,
      state.projectId,
      chatSessionId,
      workspaceId,
      projectDataGuardForReservedSubmission(state, workspaceId)
    );

    if (state.config.taskMode === 'task') {
      await projectDataService.scheduleIdleCleanup(
        rc.env,
        state.projectId,
        chatSessionId,
        workspaceId,
        state.taskId
      );
      log.info('task_runner_do.session_idle_cleanup_scheduled', {
        taskId: state.taskId,
        sessionId: chatSessionId,
        workspaceId,
      });
    }

    log.info('task_runner_do.session_linked_to_workspace', {
      taskId: state.taskId,
      sessionId: chatSessionId,
      workspaceId,
    });
  } catch (err) {
    log.error('task_runner_do.session_do_link_failed', {
      taskId: state.taskId,
      sessionId: chatSessionId,
      workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    if (
      state.config.resumeSnapshotChatSessionId ||
      state.config.startGuard?.kind === 'reserved_submission'
    ) {
      const guardedLinkError = new Error(
        `Failed to link reserved ProjectData session ${chatSessionId} to workspace ${workspaceId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      (guardedLinkError as Error & { permanent: boolean }).permanent =
        state.config.startGuard?.kind === 'reserved_submission' ||
        (err instanceof Error && err.message.includes('SESSION_LINK_STATUS_REFUSED'));
      throw guardedLinkError;
    }
  }
}
