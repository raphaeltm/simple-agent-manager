import { type SQL, sql } from 'drizzle-orm';

/**
 * Mirror reactivateSleepingTask's binding-release UPDATE in the snapshot claim
 * itself. The snapshot's content workspace need not be the latest runtime owner:
 * a watchdog can fail a replacement without running recovery-failure-cleanup.
 * Never claim (and spend a wake attempt) while that owner's binding cannot move.
 * The UNIQUE chat_session_id index bounds this lookup to one workspace.
 * Instant wakes reuse their workspace and never transfer this binding.
 */
export function sessionRecoveryWorkspaceBindingAvailable(): SQL {
  return sql`(session_snapshots.runtime != 'vm' OR NOT EXISTS (
    SELECT 1 FROM workspaces binding
     WHERE binding.chat_session_id = session_snapshots.chat_session_id
       AND NOT (
         binding.project_id IS session_snapshots.project_id
         AND binding.user_id = session_snapshots.user_id
         AND (
           binding.id = session_snapshots.workspace_id
           OR (binding.status = 'deleted' AND (
             binding.runtime_deletion_confirmed_at IS NOT NULL
             OR EXISTS (SELECT 1 FROM nodes node WHERE node.id = binding.node_id
               AND node.runtime_termination_confirmed_at IS NOT NULL)
           ))
         )
       )
  ))`;
}

/** Final-write fence shared by replacement allocation and linkage replay. */
export function recoveryWorkspaceWriteFence(input?: {
  taskId: string;
  projectId: string;
  userId: string;
  chatSessionId: string | null;
  recoveryAttemptId: string | null;
}): { sql: string; params: Array<string | null> } {
  if (!input) return { sql: '', params: [] };
  return {
    sql: `AND EXISTS (
      SELECT 1 FROM session_snapshots snapshot JOIN tasks owner
        ON owner.id = snapshot.recovery_task_id
       AND owner.project_id = snapshot.project_id AND owner.user_id = snapshot.user_id
       AND owner.chat_session_id = snapshot.chat_session_id
       AND owner.status NOT IN ('completed', 'failed', 'cancelled')
       WHERE owner.id = ? AND snapshot.project_id = ? AND snapshot.user_id = ?
         AND snapshot.chat_session_id = ? AND snapshot.recovery_attempt_id IS ?
         AND snapshot.recovery_status IN ('waking', 'restored')
    )`,
    params: [
      input.taskId,
      input.projectId,
      input.userId,
      input.chatSessionId,
      input.recoveryAttemptId,
    ],
  };
}
