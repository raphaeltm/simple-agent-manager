import type { Env } from '../env';
import { maybeJsonRecord } from '../lib/runtime-validation';
import { nodeAgentRequest } from './node-agent';

/** Drain/quarantine the old identity before changing its callback binding. Old
 * agents lack this endpoint and refuse the handoff; version-aware placement
 * prevents new work being scheduled on those agents (rule 54). */
export async function prepareMessageSessionHandoff(
  env: Env,
  workspaceId: string,
  projectId: string,
  userId: string,
  newSessionId: string
): Promise<string | null> {
  const row = await env.DATABASE.prepare(
    `SELECT chat_session_id, node_id FROM workspaces WHERE id = ? AND project_id = ? AND user_id = ?`
  )
    .bind(workspaceId, projectId, userId)
    .first<{ chat_session_id: string | null; node_id: string | null }>();
  if (!row) throw new Error('Workspace identity missing during message session handoff');
  const oldSessionId = row.chat_session_id;
  if (oldSessionId && oldSessionId !== newSessionId) {
    if (!row.node_id) throw new Error('Workspace has no node for message session handoff');
    const acknowledgement = await nodeAgentRequest(
      row.node_id,
      env,
      `/workspaces/${encodeURIComponent(workspaceId)}/message-session`,
      {
        method: 'POST',
        userId,
        workspaceId,
        body: JSON.stringify({ oldSessionId, newSessionId }),
      }
    );
    if (maybeJsonRecord(acknowledgement)?.sessionId !== newSessionId) {
      throw new Error('VM did not acknowledge the message session handoff');
    }
  }
  return oldSessionId;
}
