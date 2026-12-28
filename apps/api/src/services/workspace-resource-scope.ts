import type { Env } from '../env';
import { errors } from '../middleware/error';
import type { WorkspaceResourceUploadBody } from './workspace-resource-codec';
import { R2_PREFIX } from './workspace-resource-retention';

export function normalizeNullable(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed || null;
}

export function resourceScopeKey(input: {
  sessionId?: string | null;
  taskId?: string | null;
}): string {
  const sessionId = normalizeNullable(input.sessionId);
  if (sessionId) return `session/${encodeURIComponent(sessionId)}`;

  const taskId = normalizeNullable(input.taskId);
  if (taskId) return `task/${encodeURIComponent(taskId)}`;

  return 'workspace';
}

export function buildR2Key(input: {
  projectId: string;
  workspaceId: string;
  scopeKey: string;
  sourceVersion: number;
  chunkSequence: number;
}): string {
  return `${R2_PREFIX}/projects/${input.projectId}/workspaces/${input.workspaceId}/${input.scopeKey}/v${input.sourceVersion}/${input.chunkSequence}.json.gz`;
}

export function summaryIdFor(input: {
  projectId: string;
  workspaceId: string;
  sessionId?: string | null;
  taskId?: string | null;
}): string {
  const sessionId = normalizeNullable(input.sessionId);
  if (sessionId) return `workspace:${input.projectId}:${input.workspaceId}:session:${sessionId}`;

  const taskId = normalizeNullable(input.taskId);
  if (taskId) return `workspace:${input.projectId}:${input.workspaceId}:task:${taskId}`;

  return `workspace:${input.projectId}:${input.workspaceId}:workspace`;
}

interface WorkspaceUploadRow {
  id: string;
  project_id: string | null;
  node_id: string | null;
  chat_session_id: string | null;
  resolved_task_id: string | null;
  agent_profile_id: string | null;
  skill_id: string | null;
  agent_type: string | null;
}

export const WORKSPACE_UPLOAD_CONTEXT_QUERY = `WITH target_workspace AS (
  SELECT id, project_id, user_id, node_id, chat_session_id, agent_profile_hint
    FROM workspaces
   WHERE id = ? AND project_id = ?
   LIMIT 1
),
resolved_task AS (
  SELECT t.id, t.agent_profile_hint, t.skill_id
    FROM target_workspace w
    -- SQLite keeps CROSS JOIN order: seek tasks from the single scoped workspace.
    CROSS JOIN tasks t
      ON t.project_id = w.project_id
     AND t.workspace_id = w.id
   WHERE (
     (? IS NOT NULL AND t.id = ?)
     OR (? IS NULL AND t.chat_session_id = COALESCE(?, w.chat_session_id))
   )
     AND (
       COALESCE(?, w.chat_session_id) IS NULL
       OR t.chat_session_id IS NULL
       OR t.chat_session_id = COALESCE(?, w.chat_session_id)
     )
   ORDER BY CASE WHEN t.id = ? THEN 0 ELSE 1 END,
            t.started_at DESC,
            t.id DESC
   LIMIT 1
)
SELECT w.id,
       w.project_id,
       w.node_id,
       w.chat_session_id,
       t.id AS resolved_task_id,
       COALESCE(task_profile.id, session_profile.id, workspace_profile.id) AS agent_profile_id,
       COALESCE(task_skill.id, session_skill.id) AS skill_id,
       COALESCE(
         task_profile.agent_type,
         task_skill.agent_type,
         NULLIF(a.agent_type, ''),
         session_profile.agent_type,
         session_skill.agent_type,
         workspace_profile.agent_type
       ) AS agent_type
  FROM target_workspace w
  LEFT JOIN resolved_task t ON 1 = 1
  LEFT JOIN agent_sessions a
    ON a.id = (
      SELECT candidate.id
        FROM agent_sessions candidate
       WHERE candidate.workspace_id = w.id
       ORDER BY CASE WHEN candidate.status = 'running' THEN 0 ELSE 1 END,
                candidate.updated_at DESC,
                candidate.created_at DESC,
                candidate.id DESC
       LIMIT 1
    )
  LEFT JOIN agent_profiles task_profile
    ON task_profile.id = NULLIF(t.agent_profile_hint, '')
   AND (task_profile.project_id = w.project_id
        OR (task_profile.project_id IS NULL AND task_profile.user_id = w.user_id))
  LEFT JOIN skills task_skill
    ON task_skill.id = NULLIF(t.skill_id, '')
   AND (task_skill.project_id = w.project_id
        OR (task_skill.project_id IS NULL AND task_skill.user_id = w.user_id))
  LEFT JOIN agent_profiles session_profile
    ON session_profile.id = NULLIF(a.agent_profile_id, '')
   AND (session_profile.project_id = w.project_id
        OR (session_profile.project_id IS NULL AND session_profile.user_id = w.user_id))
  LEFT JOIN skills session_skill
    ON session_skill.id = NULLIF(a.skill_id, '')
   AND (session_skill.project_id = w.project_id
        OR (session_skill.project_id IS NULL AND session_skill.user_id = w.user_id))
  LEFT JOIN agent_profiles workspace_profile
    ON workspace_profile.id = NULLIF(w.agent_profile_hint, '')
   AND (workspace_profile.project_id = w.project_id
        OR (workspace_profile.project_id IS NULL AND workspace_profile.user_id = w.user_id))
 LIMIT 1`;

export async function loadWorkspaceForUpload(
  env: Env,
  projectId: string,
  workspaceId: string,
  sessionId: string | null,
  taskId: string | null
): Promise<WorkspaceUploadRow> {
  const row = await env.DATABASE.prepare(WORKSPACE_UPLOAD_CONTEXT_QUERY)
    .bind(workspaceId, projectId, taskId, taskId, taskId, sessionId, sessionId, sessionId, taskId)
    .first<WorkspaceUploadRow>();
  if (!row) {
    throw errors.notFound('Workspace');
  }
  if (row.id !== workspaceId || row.project_id !== projectId) {
    throw errors.notFound('Workspace');
  }
  if (taskId && row.resolved_task_id !== taskId) {
    throw errors.forbidden('Task identity does not match workspace session');
  }
  return row;
}

export function validateWorkspaceUploadIdentity(
  workspace: WorkspaceUploadRow,
  body: WorkspaceResourceUploadBody,
  uploadedByNodeId: string | null
): string | null {
  const requestedNodeId = normalizeNullable(body.nodeId);
  const nodeId = requestedNodeId ?? workspace.node_id;
  if (requestedNodeId && requestedNodeId !== workspace.node_id) {
    throw errors.forbidden('Node identity does not match workspace');
  }
  if (uploadedByNodeId && nodeId && uploadedByNodeId !== nodeId) {
    throw errors.forbidden('Callback token is not authorized for this workspace node');
  }

  const requestedSessionId = normalizeNullable(body.sessionId);
  if (
    requestedSessionId &&
    workspace.chat_session_id &&
    requestedSessionId !== workspace.chat_session_id
  ) {
    throw errors.forbidden('Session identity does not match workspace');
  }

  return nodeId;
}
