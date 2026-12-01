/** Exact queued ownership has its own durable retry/quarantine budget, not the cron age bound. */
export function startupSleepRetryOwnerSql(s: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) throw new Error('Invalid startup sleep SQL alias');
  const intent = `${s}.startup_failure_intent_json`;
  return `CASE WHEN json_valid(${intent}) THEN (
    ${s}.sleep_status = 'stopping' AND ${s}.sleep_claim_id IS NOT NULL AND ${s}.sleep_claim_id != ''
    AND json_type(${intent}, '$.sleepRetry.sleepClaimId') = 'text'
    AND json_type(${intent}, '$.sleepRetry.snapshotGeneration') IN ('text', 'null')
    AND json_extract(${intent}, '$.sleepRetry.owner') IN ('handoff_pending', 'node_lifecycle', 'handoff_quarantined')
    AND json_extract(${intent}, '$.sleepRetry.sleepClaimId') = ${s}.sleep_claim_id
    AND json_extract(${intent}, '$.sleepRetry.snapshotGeneration') IS ${s}.snapshot_generation
  ) ELSE 0 END`;
}

/** Mirrors loadInstantStartupFailureAgent's durable exact runtime grant. An
 * error agent is claimable only for this queued preservation episode. */
export function startupFailureSleepOwnershipSql(w: string, snapshotAlias?: string): string {
  for (const alias of [w, ...(snapshotAlias ? [snapshotAlias] : [])]) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error('Invalid startup sleep SQL alias');
  }
  const intent = 'startup_sleep.startup_failure_intent_json';
  const field = (name: string) => `json_extract(${intent}, '$.${name}')`;
  return `EXISTS (
    SELECT 1 FROM session_snapshots startup_sleep
    JOIN nodes startup_node ON startup_node.id = startup_sleep.node_id
    JOIN agent_sessions startup_agent ON startup_agent.id = startup_sleep.agent_session_id
    WHERE startup_sleep.workspace_id = ${w}.id
      AND startup_sleep.node_id = ${w}.node_id
      AND startup_sleep.project_id = ${w}.project_id
      AND startup_sleep.user_id = ${w}.user_id
      AND startup_sleep.chat_session_id = ${w}.chat_session_id
      AND startup_sleep.runtime = 'cf-container'
      AND startup_sleep.sleeping_at IS NULL
      AND startup_sleep.sleep_status IN ('scheduled', 'preparing', 'stopping', 'failed')
      AND (startup_sleep.sleep_after IS NOT NULL OR ${startupSleepRetryOwnerSql('startup_sleep')})
      ${snapshotAlias ? `AND startup_sleep.id = ${snapshotAlias}.id` : ''}
      AND startup_node.runtime = 'cf-container' AND startup_node.user_id = ${w}.user_id
      AND startup_agent.workspace_id = ${w}.id AND startup_agent.user_id = ${w}.user_id
      AND startup_agent.status IN ('running', 'recovery', 'error', 'sleeping')
      AND CASE WHEN json_valid(${intent}) THEN (
        ${field('version')} = 1
        AND ${field('workspaceId')} = ${w}.id AND ${field('nodeId')} = ${w}.node_id
        AND ${field('userId')} = ${w}.user_id AND ${field('projectId')} = ${w}.project_id
        AND ${field('chatSessionId')} = ${w}.chat_session_id
        AND ${field('agentSessionId')} = startup_agent.id
        AND ${field('nodeRuntimeIncarnationId')} = startup_node.runtime_incarnation_id
        AND ${field('workspaceGeneration')} = COALESCE(${w}.eviction_generation, '')
        AND EXISTS (SELECT 1 FROM tasks startup_task
          WHERE startup_task.id = ${field('taskId')} AND startup_task.status = 'failed'
            AND startup_task.workspace_id = ${w}.id AND startup_task.project_id = ${w}.project_id
            AND startup_task.chat_session_id = ${w}.chat_session_id)
      ) ELSE 0 END
  )`;
}
