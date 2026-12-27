/**
 * The agent-key callback returns the model key for the agent type the caller names. This
 * check refuses the request when the workspace's own agent-session rows positively name a
 * different agent type. It runs before any credential is read or any task row is written.
 *
 * Who calls agent-key, and what each sends (all through `fetchAgentKey` in the VM agent,
 * `session_host_reporting.go`), which is why only a positive mismatch refuses:
 * - task, Instant and own-machine starts, snapshot wakes, resume and restart: the session's
 *   D1 id plus the type that session was started with (`agent-session-bootstrap.ts` writes
 *   `agent_sessions.agent_type` from the same runtime contract);
 * - a manual session with no profile and no requested type: its row has `agent_type` NULL,
 *   and the browser picks the agent on first connect. NULL is "not recorded", so any type
 *   passes, exactly as `persistAgentCredentialAttribution` already treats it;
 * - agents older than session-aware agent-key send no `agentSessionId`. Then the request
 *   passes when any running or recovering session of this workspace has a NULL or matching
 *   type, or when the workspace has no such session at all (nothing to compare against).
 *
 * The same session id with a different recorded type, a session id that is not this
 * workspace's, and an omitted id while every live session runs a different type are all
 * refused. `persistAgentCredentialAttribution` already refused the first two at the end of
 * the route; refusing here keeps the key from being decrypted and keeps
 * `tasks.agent_credential_source` from being written for a request that will be refused.
 */
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { errors } from '../../middleware/error';

type AgentTypeRow = { agentType: string | null };

export async function assertAgentKeyMatchesSessionAgentType(
  env: Env,
  input: {
    workspaceId: string;
    userId: string;
    agentType: string;
    agentSessionId?: string | null;
  }
): Promise<void> {
  if (input.agentSessionId) {
    const row = await env.DATABASE.prepare(
      `SELECT agent_type AS agentType
         FROM agent_sessions
        WHERE id = ? AND workspace_id = ? AND user_id = ?`
    )
      .bind(input.agentSessionId, input.workspaceId, input.userId)
      .first<AgentTypeRow>();
    if (!row) {
      log.warn('agent_key.session_not_in_workspace', {
        workspaceId: input.workspaceId,
        agentSessionId: input.agentSessionId,
        requestedAgentType: input.agentType,
        action: 'rejected',
      });
      throw errors.forbidden('Agent session does not match workspace callback identity');
    }
    if (row.agentType !== null && row.agentType !== input.agentType) {
      log.warn('agent_key.agent_type_mismatch', {
        workspaceId: input.workspaceId,
        agentSessionId: input.agentSessionId,
        sessionAgentType: row.agentType,
        requestedAgentType: input.agentType,
        action: 'rejected',
      });
      throw errors.forbidden('Requested agent type does not match the agent session');
    }
    return;
  }

  const { results } = await env.DATABASE.prepare(
    `SELECT agent_type AS agentType
       FROM agent_sessions
      WHERE workspace_id = ? AND user_id = ? AND status IN ('running', 'recovery')`
  )
    .bind(input.workspaceId, input.userId)
    .all<AgentTypeRow>();
  if (results.length === 0) return;
  if (results.some((row) => row.agentType === null || row.agentType === input.agentType)) return;
  log.warn('agent_key.agent_type_mismatch', {
    workspaceId: input.workspaceId,
    agentSessionId: null,
    sessionAgentTypes: [...new Set(results.map((row) => row.agentType))],
    requestedAgentType: input.agentType,
    action: 'rejected',
  });
  throw errors.forbidden('Requested agent type does not match any agent session');
}
