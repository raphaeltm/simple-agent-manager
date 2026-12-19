/** Same-incarnation agent restart authority; never rotates runtime credentials. */
import * as v from 'valibot';

import type { Env } from '../env';
import { parseWithSchema } from '../lib/runtime-validation';
import {
  startupFailureSleepOwnershipSql,
  startupSleepFinalizationOwnerSql,
} from '../services/instant-startup-sleep-ownership';
import type { RuntimeRecoveryContext, RuntimeRecoveryTarget } from './vm-agent-container-recovery';

const authoritySchema = v.object({
  status: v.string(),
  stopped_at: v.nullable(v.string()),
  suspended_at: v.nullable(v.string()),
});
export type LiveAgentResumeAuthority = v.InferOutput<typeof authoritySchema>;

// Credential attribution and labels also write updated_at during startup; only
// the inactive episode fields prove a newer Stop or Suspend.
// Both the pre-effect read and final CAS use this exact authority. Sleep and
// recovery claim writers own the snapshot before D1 workspace status changes.
const LIVE_RUNTIME_PREDICATE = `w.id = agent_sessions.workspace_id AND w.id = ? AND w.node_id = ?
    AND w.user_id = ? AND w.project_id IS ? AND w.chat_session_id IS ?
    AND w.status IN ('running', 'recovery') AND w.runtime_deletion_confirmed_at IS NULL
    AND w.callback_generation IS ?
    AND n.user_id = ? AND n.runtime = 'cf-container' AND n.status IN ('running', 'recovery')
    AND (agent_sessions.status IN ('running', 'recovery', 'error') OR (w.status = 'running' AND n.status = 'running'))
    AND n.runtime_incarnation_id IS ? AND n.callback_generation IS ?
    -- Startup capture can own a sibling agent before any runtime mirror changes.
    AND NOT (${startupFailureSleepOwnershipSql('w')})
    AND NOT (${startupSleepFinalizationOwnerSql('w', 'n')})
    AND NOT EXISTS (SELECT 1 FROM session_snapshots s
      WHERE s.workspace_id = w.id AND s.node_id = n.id
        AND (s.sleep_claim_id IS NOT NULL OR s.sleeping_at IS NOT NULL
          OR s.sleep_status IN ('preparing', 'stopping') OR s.recovery_status = 'waking'))`;
const LIVE_RUNTIME_AUTHORITY = `EXISTS (
  SELECT 1 FROM workspaces w JOIN nodes n ON n.id = w.node_id
  WHERE ${LIVE_RUNTIME_PREDICATE}
)`;

function authorityBindings(target: RuntimeRecoveryTarget, context: RuntimeRecoveryContext) {
  return [
    target.workspaceId,
    target.nodeId,
    target.userId,
    target.projectId,
    target.chatSessionId,
    context.workspaceCallbackGeneration,
    target.userId,
    target.runtimeIncarnationId,
    context.nodeCallbackGeneration,
  ];
}

export async function loadLiveAgentResumeAuthority(
  env: Env,
  target: RuntimeRecoveryTarget,
  context: RuntimeRecoveryContext
): Promise<LiveAgentResumeAuthority | null> {
  // Bootstrap can mark a healthy host error after an uncertain completion.
  // Only a ready physical observation may heal it; inactive restore separately
  // requires stopped/suspended in reconcileObservedRuntimeAgent.
  const row = await env.DATABASE.prepare(
    `SELECT status, stopped_at, suspended_at FROM agent_sessions
    WHERE id = ? AND user_id = ? AND status IN ('running', 'recovery', 'error', 'stopped', 'suspended')
      AND ${LIVE_RUNTIME_AUTHORITY}`
  )
    .bind(target.agentSessionId, target.userId, ...authorityBindings(target, context))
    .first();
  return row ? parseWithSchema(authoritySchema, row, 'live_agent_resume.authority') : null;
}

export async function persistLiveAgentResumed(
  env: Env,
  target: RuntimeRecoveryTarget,
  context: RuntimeRecoveryContext,
  authority: LiveAgentResumeAuthority
): Promise<boolean> {
  const result = await env.DATABASE.prepare(
    `UPDATE agent_sessions
    SET status = 'running', stopped_at = NULL, suspended_at = NULL,
        error_message = NULL, updated_at = ?
    WHERE id = ? AND user_id = ? AND status = ? AND stopped_at IS ? AND suspended_at IS ?
      AND ${LIVE_RUNTIME_AUTHORITY}`
  )
    .bind(
      new Date().toISOString(),
      target.agentSessionId,
      target.userId,
      authority.status,
      authority.stopped_at,
      authority.suspended_at,
      ...authorityBindings(target, context)
    )
    .run();
  return result.meta.changes === 1;
}

/** The canonical recovery reconciler repeats this observation on all three writes. */
export function liveAgentResumeCommitFence(
  target: RuntimeRecoveryTarget,
  context: RuntimeRecoveryContext,
  authority: LiveAgentResumeAuthority
): { sql: string; bindings: (string | null)[] } {
  return {
    // A single joined scope keeps the canonical startup predicates below D1's
    // expression-depth limit when embedded in each recovery UPDATE.
    sql: `EXISTS (SELECT 1 FROM agent_sessions
      JOIN workspaces w ON w.id = agent_sessions.workspace_id
      JOIN nodes n ON n.id = w.node_id
    WHERE agent_sessions.id = ? AND agent_sessions.user_id = ? AND agent_sessions.status = ?
      AND agent_sessions.stopped_at IS ? AND agent_sessions.suspended_at IS ?
      AND ${LIVE_RUNTIME_PREDICATE})`,
    bindings: [
      target.agentSessionId,
      target.userId,
      authority.status,
      authority.stopped_at,
      authority.suspended_at,
      ...authorityBindings(target, context),
    ],
  };
}
