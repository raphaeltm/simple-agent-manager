import * as v from 'valibot';

import type { Env } from '../../env';
import { errors } from '../../middleware/error';
import type { McpTokenData } from '../mcp-token';
import { isNodeAgentVersionCompatible } from '../node-agent-compatibility';
import { getAcpSession, getSession } from '../project-data';

export const memberSchema = v.object({
  owner: v.string(),
  role: v.string(),
  status: v.string(),
  user_status: v.string(),
});
export async function membership(env: Env, project: string, user: string) {
  const row = await env.DATABASE.prepare(
    `SELECT p.user_id AS owner, m.role, m.status, u.status AS user_status
    FROM projects p JOIN project_members m ON m.project_id = p.id AND m.user_id = ? JOIN users u ON u.id = m.user_id WHERE p.id = ?`
  )
    .bind(user, project)
    .first();
  const parsed = v.safeParse(memberSchema, row);
  if (
    !parsed.success ||
    parsed.output.status !== 'active' ||
    parsed.output.user_status !== 'active'
  )
    throw errors.forbidden('Active project membership is required');
  return parsed.output;
}
export async function requireOwner(env: Env, project: string, user: string) {
  const m = await membership(env, project, user);
  if (m.owner !== user || m.role !== 'owner')
    throw errors.forbidden('Only the project owner may decide command revisions');
  return m;
}
const runtimeSchema = v.object({
  id: v.string(),
  user_id: v.string(),
  project_id: v.string(),
  chat_session_id: v.nullable(v.string()),
  callback_generation: v.nullable(v.string()),
  runtime: v.string(),
  status: v.string(),
  node_status: v.string(),
  agent_version: v.nullable(v.string()),
  agent_type: v.string(),
  agent_profile_id: v.nullable(v.string()),
  profile_name: v.nullable(v.string()),
  skill_id: v.nullable(v.string()),
});
export interface CommandCaller {
  projectId: string;
  sessionId: string;
  userId: string;
  workspaceId: string;
  agentSessionId: string;
  generation: string | null;
  identity: string;
  agent: string;
  taskId: string;
  agentVersion: string | null;
}
export function commandVersionIssue(env: Env, version: string | null) {
  return isNodeAgentVersionCompatible(version, env.VM_AGENT_REQUIRED_VERSION)
    ? null
    : 'This workspace needs the current VM agent. Sleep the chat and wake it on an updated VM.';
}
export async function verifiedCaller(env: Env, token: McpTokenData): Promise<CommandCaller> {
  if (!token.chatSessionId || !token.agentSessionId)
    throw errors.forbidden('A linked chat and active agent are required');
  const m = await membership(env, token.projectId, token.userId);
  if (!['owner', 'admin', 'maintainer'].includes(m.role))
    throw errors.forbidden('Task write authority is required');
  const [chat, acp] = await Promise.all([
    getSession(env, token.projectId, token.chatSessionId),
    getAcpSession(env, token.projectId, token.agentSessionId),
  ]);
  if (
    !chat ||
    chat.workspaceId !== token.workspaceId ||
    chat.createdByUserId !== token.userId ||
    !acp ||
    acp.workspaceId !== token.workspaceId ||
    acp.chatSessionId !== token.chatSessionId ||
    acp.status !== 'running'
  )
    throw errors.forbidden('Execution identity does not match the chat');
  if (!token.taskId) throw errors.forbidden('A linked task is required');
  const task = await env.DATABASE.prepare(
    'SELECT id FROM tasks WHERE id = ? AND project_id = ? AND user_id = ? AND workspace_id = ? AND chat_session_id = ?'
  )
    .bind(token.taskId, token.projectId, token.userId, token.workspaceId, token.chatSessionId)
    .first();
  if (!task || chat.taskId !== token.taskId)
    throw errors.forbidden('Task identity does not match the chat');
  const row = await env.DATABASE.prepare(
    `SELECT w.id, w.user_id, w.project_id, w.chat_session_id, w.callback_generation, n.runtime, w.status,
    n.status AS node_status, n.agent_version, a.agent_type, a.agent_profile_id, a.skill_id, profile.name AS profile_name FROM workspaces w JOIN nodes n ON n.id = w.node_id
    JOIN agent_sessions a ON a.workspace_id = w.id AND a.user_id = w.user_id AND a.id = ? AND a.status = 'running'
    LEFT JOIN agent_profiles profile ON profile.id = a.agent_profile_id AND
      (profile.project_id = w.project_id OR (profile.project_id IS NULL AND profile.user_id = w.user_id))
    WHERE w.id = ? AND w.project_id = ? AND w.user_id = ?`
  )
    .bind(token.agentSessionId, token.workspaceId, token.projectId, token.userId)
    .first();
  const parsed = v.safeParse(runtimeSchema, row);
  if (!parsed.success) throw errors.forbidden('No verified command runtime');
  const r = parsed.output;
  if (!r.callback_generation)
    throw errors.conflict(
      'Approved commands require a current workspace generation; restart this workspace'
    );
  if (r.runtime !== 'vm')
    throw errors.conflict('Approved commands are unavailable on this runtime; use a VM workspace');
  if (
    !['running', 'recovery'].includes(r.status) ||
    r.node_status !== 'running' ||
    r.callback_generation !== (token.callbackGeneration ?? null)
  )
    throw errors.gone('The command runtime is no longer live');
  if (r.chat_session_id !== null && r.chat_session_id !== token.chatSessionId)
    throw errors.forbidden('Workspace belongs to another chat');
  return {
    projectId: token.projectId,
    sessionId: token.chatSessionId,
    userId: token.userId,
    workspaceId: token.workspaceId,
    agentSessionId: token.agentSessionId,
    generation: r.callback_generation,
    taskId: token.taskId,
    agentVersion: r.agent_version,
    identity: JSON.stringify([r.agent_type, r.agent_profile_id, r.skill_id]),
    agent: r.profile_name ?? r.agent_type,
  };
}

// These are the canonical offboarding and transfer writers' own durable markers.
// A remove/re-add or ownership round-trip must never resurrect the old approval.
const ownershipEpoch = `(SELECT id FROM project_ownership_transfers WHERE project_id = p.id ORDER BY completed_at DESC, id DESC LIMIT 1)`;
// A revision with a key also records that its owner approved returned output. Approvals from
// when SAM discarded that output lack the mark, whenever an old Worker wrote them, and are
// never current.
const authoritySnapshot = (owner: string, member: string, grant: string) => `(CASE
 WHEN EXISTS (SELECT 1 FROM json_each(${grant}.commands_json) command WHERE json_extract(command.value, '$.secretName') IS NOT NULL)
 THEN json_array(${owner}.removed_at, ${member}.removed_at, ${ownershipEpoch}, 'keyed_output_returned')
 ELSE json_array(${owner}.removed_at, ${member}.removed_at, ${ownershipEpoch}) END)`;
export const GRANT_AUTHORITY_SNAPSHOT_SQL = `SELECT ${authoritySnapshot('o', 'm', 'approved_command_revisions')}
 FROM projects p JOIN project_members o ON o.project_id = p.id AND o.user_id = p.user_id AND o.role = 'owner' AND o.status = 'active'
 JOIN users owner_user ON owner_user.id = o.user_id AND owner_user.status = 'active'
 JOIN project_members m ON m.project_id = p.id AND m.user_id = approved_command_revisions.proposer_user_id AND m.status = 'active' AND m.role IN ('owner','admin','maintainer')
 JOIN users member_user ON member_user.id = m.user_id AND member_user.status = 'active'
 WHERE p.id = approved_command_revisions.project_id`;
export async function grantAuthorityCurrent(env: Env, id: string): Promise<boolean> {
  return Boolean(
    await env.DATABASE.prepare(
      `SELECT id FROM approved_command_revisions WHERE id = ? AND status = 'approved'
    AND approved_by_user_id = (SELECT user_id FROM projects WHERE id = approved_command_revisions.project_id)
    AND authority_json = (${GRANT_AUTHORITY_SNAPSHOT_SQL})`
    )
      .bind(id)
      .first()
  );
}

// Final-write predicates repeat authority and incarnation checks after every awaited boundary.
// Revision reviewer must STILL own the project; membership/ownership removal stops secret release.
export const RUN_AUTHORITY_SQL = `EXISTS (
 SELECT 1 FROM approved_command_chains c JOIN approved_command_revisions g ON g.id = c.active_revision_id
 JOIN projects p ON p.id = g.project_id JOIN project_members owner ON owner.project_id = p.id AND owner.user_id = p.user_id
 JOIN users reviewer ON reviewer.id = owner.user_id
 JOIN project_members member ON member.project_id = p.id AND member.user_id = approved_command_runs.user_id
 JOIN users actor ON actor.id = member.user_id
 JOIN workspaces w ON w.id = approved_command_runs.workspace_id
 JOIN nodes n ON n.id = w.node_id
 JOIN agent_sessions a ON a.id = approved_command_runs.agent_session_id
 WHERE c.project_id = approved_command_runs.project_id AND c.session_id = approved_command_runs.session_id
 AND g.proposer_user_id = approved_command_runs.user_id AND g.id = approved_command_runs.revision_id AND g.status = 'approved' AND g.identity = approved_command_runs.identity
 AND g.approved_by_user_id = p.user_id AND g.authority_json = ${authoritySnapshot('owner', 'member', 'g')} AND owner.role = 'owner' AND owner.status = 'active' AND reviewer.status = 'active'
 AND member.status = 'active' AND member.role IN ('owner','admin','maintainer') AND actor.status = 'active'
 AND w.project_id = c.project_id AND w.user_id = member.user_id AND w.status IN ('running','recovery') AND n.runtime = 'vm'
 AND approved_command_runs.generation IS NOT NULL AND w.callback_generation IS approved_command_runs.generation AND n.status = 'running'
 AND (w.chat_session_id IS NULL OR w.chat_session_id = c.session_id)
 AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = approved_command_runs.task_id AND t.project_id = c.project_id AND t.user_id = w.user_id AND t.workspace_id = w.id AND t.chat_session_id = c.session_id)
 AND a.workspace_id = w.id AND a.user_id = w.user_id AND a.status = 'running'
 AND json_array(a.agent_type, a.agent_profile_id, a.skill_id) = g.identity
)`;
