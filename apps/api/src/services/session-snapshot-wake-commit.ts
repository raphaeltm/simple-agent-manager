/** The VM task handoff, rather than file restore, ends a sleep/recovery episode. */
export function sessionSnapshotWakeCommitStatement(
  database: D1Database,
  input: {
    taskId: string;
    projectId: string;
    chatSessionId: string;
    workspaceId: string;
    recoveryAttemptId: string | null;
    startedAt: string;
  }
): D1PreparedStatement {
  // Runs after the guarded task UPDATE in the SAME D1 batch. A failed batch
  // keeps both the markers returnFailedWakeToSleep needs and the attempt spent.
  return database
    .prepare(
      `UPDATE session_snapshots SET
    sleep_status = NULL, sleep_after = NULL, sleep_attempts = 0, sleep_error = NULL,
    sleep_stopping_since = NULL, sleep_episode_started_at = NULL,
    sleep_episode_failures = 0, sleep_fallback_json = NULL, sleeping_at = NULL,
    startup_failure_intent_json = NULL, recovery_attempts = 0, recovery_failed_at = NULL,
    updated_at = ?
    WHERE chat_session_id = ? AND project_id = ? AND recovery_task_id = ?
      AND recovery_attempt_id IS ? AND recovery_workspace_id = ?
      AND recovery_status = 'restored'
      AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = session_snapshots.recovery_task_id
        AND t.project_id = session_snapshots.project_id AND t.user_id = session_snapshots.user_id
        AND t.chat_session_id = session_snapshots.chat_session_id
        AND t.workspace_id = session_snapshots.recovery_workspace_id
        AND t.status = 'in_progress' AND t.started_at = ?)`
    )
    .bind(
      input.startedAt,
      input.chatSessionId,
      input.projectId,
      input.taskId,
      input.recoveryAttemptId,
      input.workspaceId,
      input.startedAt
    );
}
