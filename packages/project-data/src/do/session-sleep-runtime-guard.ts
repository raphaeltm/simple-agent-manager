/** Fence the final local chat transition to the sleep's captured runtime/claim. */
export interface SessionSleepRuntimeGuard {
  projectId: string;
  userId: string;
  workspaceId: string;
  nodeId: string;
  evictionGeneration: string | null;
  claimId: string;
  /** Trusted initial startup preservation; still validated against durable D1 intent. */
  allowFailedStartup?: boolean;
}

export async function sessionSleepRuntimeIsCurrent(
  database: D1Database,
  sessionId: string,
  guard: SessionSleepRuntimeGuard
): Promise<boolean> {
  return !!(await database
    .prepare(
      `SELECT w.id FROM workspaces w
    JOIN session_snapshots s ON s.workspace_id = w.id
    WHERE w.id = ? AND w.project_id = ? AND w.user_id = ? AND w.node_id = ?
      AND w.chat_session_id = ? AND w.eviction_generation IS ?
      AND w.status IN ('running', 'recovery', 'sleeping', 'stopped')
      AND s.project_id = ? AND s.user_id = ? AND s.chat_session_id = ?
      AND s.sleep_status = 'stopping' AND s.sleep_claim_id = ? AND s.sleeping_at IS NULL
      AND (? = 0 OR EXISTS (
        SELECT 1 FROM nodes n JOIN agent_sessions a ON a.id=s.agent_session_id
        JOIN tasks t ON t.id=CASE WHEN json_valid(s.startup_failure_intent_json)
          THEN json_extract(s.startup_failure_intent_json,'$.taskId') END
        WHERE CASE WHEN json_valid(s.startup_failure_intent_json) THEN
          json_extract(s.startup_failure_intent_json,'$.version')=1
          AND json_extract(s.startup_failure_intent_json,'$.workspaceId')=w.id
          AND json_extract(s.startup_failure_intent_json,'$.nodeId')=w.node_id
          AND json_extract(s.startup_failure_intent_json,'$.userId')=w.user_id
          AND json_extract(s.startup_failure_intent_json,'$.projectId')=w.project_id
          AND json_extract(s.startup_failure_intent_json,'$.chatSessionId')=s.chat_session_id
          AND json_extract(s.startup_failure_intent_json,'$.agentSessionId')=s.agent_session_id
          AND json_extract(s.startup_failure_intent_json,'$.workspaceGeneration')=COALESCE(w.eviction_generation,'')
          AND json_extract(s.startup_failure_intent_json,'$.nodeRuntimeIncarnationId')=n.runtime_incarnation_id
          ELSE 0 END
          AND n.id=w.node_id AND n.runtime='cf-container' AND n.user_id=w.user_id
          AND a.workspace_id=w.id AND a.user_id=w.user_id
          AND t.status='failed' AND t.workspace_id=w.id AND t.chat_session_id=s.chat_session_id
          AND t.project_id=w.project_id
          AND NOT EXISTS (SELECT 1 FROM agent_sessions sibling
            WHERE sibling.workspace_id=w.id AND sibling.id<>a.id
              AND sibling.status NOT IN ('stopped','completed'))
      ))
    LIMIT 1`
    )
    .bind(
      guard.workspaceId,
      guard.projectId,
      guard.userId,
      guard.nodeId,
      sessionId,
      guard.evictionGeneration,
      guard.projectId,
      guard.userId,
      sessionId,
      guard.claimId,
      guard.allowFailedStartup ? 1 : 0
    )
    .first());
}

/** Called under the DO concurrency gate; no await between local check and write. */
export async function guardedSessionSleep(
  database: D1Database,
  sql: SqlStorage,
  sessionId: string,
  guard: SessionSleepRuntimeGuard,
  sleep: () => boolean
): Promise<boolean> {
  if (!(await sessionSleepRuntimeIsCurrent(database, sessionId, guard))) return false;
  const chat = sql
    .exec(
      'SELECT status FROM chat_sessions WHERE id = ? AND workspace_id = ?',
      sessionId,
      guard.workspaceId
    )
    .toArray()[0];
  // A stopped conversation may still own leaked compute. Preserve its terminal
  // state while the exact guarded stopping claim releases only that runtime.
  if (chat?.status === 'sleeping' || chat?.status === 'stopped') return true;
  return (
    (chat?.status === 'active' ||
      (chat?.status === 'failed' && guard.allowFailedStartup === true)) &&
    sleep()
  );
}
