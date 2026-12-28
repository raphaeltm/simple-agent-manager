/** Exact queued ownership has its own durable retry/quarantine budget, not the cron age bound. */
export function startupSleepRetryOwnerSql(s: string): string {
  if (!/^[A-Za-z_]\w*$/.test(s)) throw new Error('Invalid startup sleep SQL alias');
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
  return startupOwnershipSql(w, snapshotAlias, false);
}

/** Join the workspace in the grant query to keep nested D1 UPDATEs below its expression limit. */
export function startupFailureSleepSnapshotOwnershipSql(snapshotAlias: string): string {
  return startupOwnershipSql('startup_owner', snapshotAlias, true);
}

function startupOwnershipSql(
  w: string,
  snapshotAlias: string | undefined,
  joinWorkspace: boolean
): string {
  for (const alias of [w, ...(snapshotAlias ? [snapshotAlias] : [])]) {
    if (!/^[A-Za-z_]\w*$/.test(alias)) throw new Error('Invalid startup sleep SQL alias');
  }
  const intent = 'startup_sleep.startup_failure_intent_json';
  const field = (name: string) => `json_extract(${intent}, '$.${name}')`;
  return `EXISTS (
    SELECT 1 FROM session_snapshots startup_sleep
    ${joinWorkspace ? `JOIN workspaces ${w} ON ${w}.id = startup_sleep.workspace_id` : ''}
    JOIN nodes startup_node ON startup_node.id = startup_sleep.node_id
    JOIN agent_sessions startup_agent ON startup_agent.id = startup_sleep.agent_session_id
    WHERE (startup_sleep.workspace_id = ${w}.id
      AND startup_sleep.node_id = ${w}.node_id
      AND startup_sleep.project_id = ${w}.project_id
      AND startup_sleep.user_id = ${w}.user_id
      AND startup_sleep.chat_session_id = ${w}.chat_session_id
      AND startup_sleep.runtime = 'cf-container')
      AND (
      startup_sleep.sleeping_at IS NULL
      AND ((startup_sleep.sleep_status IN ('scheduled', 'preparing', 'stopping', 'failed')
        AND (startup_sleep.sleep_after IS NOT NULL
          OR (startup_sleep.sleep_status = 'preparing' AND startup_sleep.sleep_claim_id IS NOT NULL
            AND startup_sleep.sleep_claim_id != '')
          -- The first stopping claim has no retry record or due time yet. Once
          -- a retry record exists, only its exact queued owner can retain it.
          OR (startup_sleep.sleep_status = 'stopping' AND startup_sleep.sleep_claim_id IS NOT NULL
            AND startup_sleep.sleep_claim_id != '' AND startup_sleep.snapshot_generation IS NOT NULL
            AND startup_sleep.snapshot_generation != ''
            AND CASE WHEN json_valid(${intent}) THEN json_type(${intent}, '$.sleepRetry') IS NULL ELSE 0 END)
          OR ${startupSleepRetryOwnerSql('startup_sleep')}))
        OR ${startupCaptureQuarantineSql('startup_sleep')}))
      ${snapshotAlias ? `AND startup_sleep.id = ${snapshotAlias}.id` : ''}
      AND (startup_node.runtime = 'cf-container' AND startup_node.user_id = ${w}.user_id
      AND startup_agent.workspace_id = ${w}.id AND startup_agent.user_id = ${w}.user_id
      AND startup_agent.status IN ('running', 'recovery', 'error', 'sleeping'))
      AND CASE WHEN json_valid(${intent}) THEN (
        (${field('version')} = 1
        AND ${field('workspaceId')} = ${w}.id AND ${field('nodeId')} = ${w}.node_id
        AND ${field('userId')} = ${w}.user_id AND ${field('projectId')} = ${w}.project_id)
        AND (${field('chatSessionId')} = ${w}.chat_session_id
        AND ${field('agentSessionId')} = startup_agent.id
        AND ${field('nodeRuntimeIncarnationId')} = startup_node.runtime_incarnation_id
        AND ${field('workspaceGeneration')} = COALESCE(${w}.eviction_generation, ''))
        AND EXISTS (SELECT 1 FROM tasks startup_task
          WHERE startup_task.id = ${field('taskId')} AND startup_task.status = 'failed'
            AND startup_task.workspace_id = ${w}.id AND startup_task.project_id = ${w}.project_id
            AND startup_task.chat_session_id = ${w}.chat_session_id)
      ) ELSE 0 END
  )`;
}

/** A spent startup capture budget retains the unpreserved source for an operator. */
export function startupCaptureQuarantineSql(s: string): string {
  if (!/^[A-Za-z_]\w*$/.test(s)) throw new Error('Invalid startup sleep SQL alias');
  const j = `${s}.sleep_fallback_json`;
  return `(${s}.sleep_status = 'terminal_failed' AND ${s}.sleep_after IS NULL
    AND ${s}.sleep_claim_id IS NULL
    AND CASE WHEN json_valid(${j}) THEN (
      (json_extract(${j}, '$.version') = 1 AND json_extract(${j}, '$.outcome') = 'blocked'
       AND json_extract(${j}, '$.blockedReason') = 'retry_ceiling')
      AND (json_extract(${j}, '$.trigger') IN ('attempt_budget', 'elapsed_budget', 'retry_ceiling')
       AND json_type(${j}, '$.decidedAt') = 'text'
       AND json_type(${j}, '$.episodeStartedAt') IN ('text', 'null'))
      AND (json_type(${j}, '$.failedAttempts') IN ('integer', 'real')
       AND json_type(${j}, '$.lastError') IN ('text', 'null')
       AND json_type(${j}, '$.recoveryPoint') = 'null')
    ) ELSE 0 END)`;
}

export function startupCaptureQuarantineOwnershipSql(s: string): string {
  return `(${startupCaptureQuarantineSql(s)} AND ${startupFailureSleepSnapshotOwnershipSql(s)})`;
}

/** A pending or quarantined sleep of a failed start. Its owner alone settles the chat. */
export function startupSleepHeldByOwnerSql(s: string): string {
  return `(${s}.sleeping_at IS NULL
      AND (${startupSleepRetryOwnerSql(s)} OR ${startupCaptureQuarantineSql(s)})
      AND ${startupFailureSleepSnapshotOwnershipSql(s)})`;
}

/** The point-of-no-return claim owns release through the final D1 sleep commit.
 * Unlike delivery/cancellation ownership, this cannot depend on a retry deadline
 * or task status: claiming stopping clears the deadline, and task changes must
 * not reopen admission to a physically released but uncommitted runtime.
 */
export function startupSleepFinalizationOwnerSql(w: string, n: string): string {
  for (const alias of [w, n]) {
    if (!/^[A-Za-z_]\w*$/.test(alias)) throw new Error('Invalid startup sleep SQL alias');
  }
  const intent = 'finalizing_sleep.startup_failure_intent_json';
  const field = (name: string) => `json_extract(${intent}, '$.${name}')`;
  return `EXISTS (SELECT 1 FROM session_snapshots finalizing_sleep
    WHERE finalizing_sleep.workspace_id = ${w}.id
      AND finalizing_sleep.node_id = ${n}.id
      AND finalizing_sleep.user_id = ${w}.user_id
      AND finalizing_sleep.project_id = ${w}.project_id
      AND finalizing_sleep.chat_session_id = ${w}.chat_session_id
      AND finalizing_sleep.runtime = 'cf-container'
      AND finalizing_sleep.sleep_status = 'stopping'
      AND finalizing_sleep.sleep_claim_id IS NOT NULL AND finalizing_sleep.sleep_claim_id != ''
      AND finalizing_sleep.snapshot_generation IS NOT NULL
      AND CASE WHEN json_valid(${intent}) THEN (
        ${field('version')} = 1
        AND ${field('workspaceId')} = ${w}.id AND ${field('nodeId')} = ${n}.id
        AND ${field('userId')} = ${w}.user_id AND ${field('projectId')} = ${w}.project_id
        AND ${field('chatSessionId')} = ${w}.chat_session_id
        AND ${field('agentSessionId')} = finalizing_sleep.agent_session_id
        AND ${field('nodeRuntimeIncarnationId')} = ${n}.runtime_incarnation_id
        AND ${field('workspaceGeneration')} = COALESCE(${w}.eviction_generation, '')
      ) ELSE 0 END)`;
}
