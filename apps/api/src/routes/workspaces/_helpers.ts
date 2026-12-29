import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type { Context } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { extractBearerToken } from '../../lib/auth-helpers';
import { log } from '../../lib/logger';
import { expectJsonRecord } from '../../lib/runtime-validation';
import { errors } from '../../middleware/error';
import { signCurrentWorkspaceCallbackToken, verifyCallbackToken } from '../../services/jwt';
import { createWorkspaceOnNode } from '../../services/node-agent';
import { nodeStatusTerminatesCallbacks } from '../../services/node-callback-auth';
import {
  sameWorkspaceCallbackIdentity,
  sameWorkspaceCallbackIdentityWhileStarting,
  WORKSPACE_CALLBACK_ACTIVE_STATUSES,
  type WorkspaceCallbackIdentitySnapshot,
} from '../../services/workspace-callback-identity';
import {
  signalWorkspaceDeletionUnconfirmedCallback,
  type WorkspaceDeletionCallbackKind,
} from '../../services/workspace-deletion-callback-signal';
import {
  resolveWorkspaceGitSource,
  type WorkspaceGitSourceProject,
} from '../../services/workspace-git-source';

export {
  sameWorkspaceCallbackIdentity,
  WORKSPACE_CALLBACK_ACTIVE_STATUSES,
  type WorkspaceCallbackIdentitySnapshot,
} from '../../services/workspace-callback-identity';

export const ACTIVE_WORKSPACE_STATUSES = new Set(['running', 'recovery'] as const);
export const WORKSPACE_CALLBACK_PROVISIONING_FAILURE_STATUSES: ReadonlySet<string> = new Set([
  'creating',
  'error',
]);

export function isActiveWorkspaceStatus(status: string): boolean {
  return ACTIVE_WORKSPACE_STATUSES.has(status as 'running' | 'recovery');
}

export async function assertWorkspaceAcceptsCallback<
  T extends { status: string; nodeId: string | null; nodeStatus: string | null },
>(
  env: Env,
  workspace: T | null | undefined,
  workspaceId: string,
  callback: WorkspaceDeletionCallbackKind,
  allowedStatuses: ReadonlySet<string> = WORKSPACE_CALLBACK_ACTIVE_STATUSES
): Promise<T> {
  if (!workspace || !allowedStatuses.has(workspace.status)) {
    const observedStatus = workspace?.status ?? 'missing';
    await signalWorkspaceDeletionUnconfirmedCallback(env, workspaceId, callback);
    log.info('workspace_callback.terminal_resource', {
      workspaceId,
      status: observedStatus,
      callback,
      action: 'terminal_gone',
    });
    throw errors.gone(`Workspace is ${observedStatus}; callback resource is gone`);
  }

  if (
    !workspace.nodeId ||
    !workspace.nodeStatus ||
    nodeStatusTerminatesCallbacks(workspace.nodeStatus)
  ) {
    const observedNodeStatus = workspace.nodeStatus ?? 'missing';
    log.info('workspace_callback.terminal_node', {
      workspaceId,
      nodeId: workspace.nodeId ?? null,
      nodeStatus: observedNodeStatus,
      workspaceStatus: workspace.status,
      callback,
      action: 'terminal_gone',
    });
    throw errors.gone(`Workspace node is ${observedNodeStatus}; callback resource is gone`);
  }
  return workspace;
}

/**
 * `callbackGeneration` is the generation of the request's own token. Pass it when the request's body
 * was read since the token was checked: the runtime can be replaced in between.
 */
export async function assertWorkspaceCallbackResourceById(
  env: Env,
  workspaceId: string,
  callback: WorkspaceDeletionCallbackKind,
  allowedStatuses: ReadonlySet<string> = WORKSPACE_CALLBACK_ACTIVE_STATUSES,
  callbackGeneration?: string | null
): Promise<WorkspaceCallbackIdentitySnapshot> {
  const workspace = await assertWorkspaceAcceptsCallback(
    env,
    await loadWorkspaceCallbackIdentity(env, workspaceId),
    workspaceId,
    callback,
    allowedStatuses
  );
  if (callbackGeneration !== undefined && workspace.callbackGeneration !== callbackGeneration) {
    log.info('workspace_callback.incarnation_changed', {
      workspaceId,
      nodeId: workspace.nodeId,
      expectedCallbackGeneration: callbackGeneration,
      currentCallbackGeneration: workspace.callbackGeneration,
      callback,
      action: 'terminal_gone',
    });
    throw errors.gone('Workspace callback identity changed; callback resource is gone');
  }
  return workspace;
}

/** Shared projection keeps every callback's lifecycle and incarnation fence identical. */
export const workspaceCallbackIdentityFields = {
  workspaceId: schema.workspaces.id,
  userId: schema.workspaces.userId,
  projectId: schema.workspaces.projectId,
  chatSessionId: schema.workspaces.chatSessionId,
  status: schema.workspaces.status,
  nodeId: schema.workspaces.nodeId,
  nodeStatus: schema.nodes.status,
  callbackGeneration: schema.workspaces.callbackGeneration,
};

export async function loadWorkspaceCallbackIdentity(
  env: Env,
  workspaceId: string
): Promise<WorkspaceCallbackIdentitySnapshot | null> {
  const db = drizzle(env.DATABASE, { schema });
  const rows = await db
    .select(workspaceCallbackIdentityFields)
    .from(schema.workspaces)
    .leftJoin(schema.nodes, eq(schema.nodes.id, schema.workspaces.nodeId))
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  return rows[0] ?? null;
}

interface WorkspaceCallbackTransitionValues {
  status: string;
  updatedAt: string;
  lastActivityAt?: string;
  errorMessage?: string | null;
  workspaceProfile?: 'full' | 'lightweight';
}

/** Exact D1 CAS for callback-driven workspace transitions. */
export async function transitionWorkspaceFromCallback(
  env: Env,
  expected: WorkspaceCallbackIdentitySnapshot,
  callback: WorkspaceDeletionCallbackKind,
  values: WorkspaceCallbackTransitionValues,
  allowedStatuses: ReadonlySet<string> = WORKSPACE_CALLBACK_ACTIVE_STATUSES
): Promise<WorkspaceCallbackIdentitySnapshot> {
  const assignments = ['status = ?', 'updated_at = ?'];
  const bindings: Array<string | null> = [values.status, values.updatedAt];
  if (values.lastActivityAt !== undefined) {
    assignments.push('last_activity_at = ?');
    bindings.push(values.lastActivityAt);
  }
  if (values.errorMessage !== undefined) {
    assignments.push('error_message = ?');
    bindings.push(values.errorMessage);
  }
  if (values.workspaceProfile !== undefined) {
    assignments.push('workspace_profile = ?');
    bindings.push(values.workspaceProfile);
  }

  const result = await env.DATABASE.prepare(
    `UPDATE workspaces
        SET ${assignments.join(', ')}
      WHERE id = ?
        AND user_id = ?
        AND project_id IS ?
        AND chat_session_id IS ?
        AND node_id IS ?
        AND status = ?
        AND callback_generation IS ?
        AND EXISTS (
          SELECT 1 FROM nodes
           WHERE nodes.id = workspaces.node_id
             AND nodes.status = ?
        )`
  )
    .bind(
      ...bindings,
      expected.workspaceId,
      expected.userId,
      expected.projectId,
      expected.chatSessionId,
      expected.nodeId,
      expected.status,
      expected.callbackGeneration,
      expected.nodeStatus
    )
    .run();
  if ((result.meta.changes ?? 0) !== 1) {
    await assertWorkspaceCallbackIdentityCurrent(env, expected, callback, allowedStatuses);
    throw errors.gone('Workspace callback state changed; callback resource is gone');
  }
  return { ...expected, status: values.status };
}

/**
 * Rule 49 callback fence: re-read the complete workspace incarnation at the
 * final side-effect/secret-delivery boundary. A callback authenticated before
 * deletion began must not act on a now-stopping (or reassigned) workspace.
 */
export async function assertWorkspaceCallbackIdentityCurrent(
  env: Env,
  expected: WorkspaceCallbackIdentitySnapshot,
  callback: WorkspaceDeletionCallbackKind,
  allowedStatuses: ReadonlySet<string> = WORKSPACE_CALLBACK_ACTIVE_STATUSES
): Promise<WorkspaceCallbackIdentitySnapshot> {
  const current = await loadWorkspaceCallbackIdentity(env, expected.workspaceId);
  const active = await assertWorkspaceAcceptsCallback(
    env,
    current,
    expected.workspaceId,
    callback,
    allowedStatuses
  );
  // The clone at start asks for Git credentials while the node reports ready.
  const sameRuntime =
    callback === 'git_token'
      ? sameWorkspaceCallbackIdentityWhileStarting
      : sameWorkspaceCallbackIdentity;
  if (!sameRuntime(active, expected)) {
    log.info('workspace_callback.incarnation_changed', {
      workspaceId: expected.workspaceId,
      expectedUserId: expected.userId,
      currentUserId: active.userId,
      expectedProjectId: expected.projectId,
      currentProjectId: active.projectId,
      expectedChatSessionId: expected.chatSessionId,
      currentChatSessionId: active.chatSessionId,
      expectedNodeId: expected.nodeId,
      currentNodeId: active.nodeId,
      expectedWorkspaceStatus: expected.status,
      currentWorkspaceStatus: active.status,
      expectedNodeStatus: expected.nodeStatus,
      currentNodeStatus: active.nodeStatus,
      expectedCallbackGeneration: expected.callbackGeneration,
      currentCallbackGeneration: active.callbackGeneration,
      callback,
      action: 'terminal_gone',
    });
    throw errors.gone('Workspace callback identity changed; callback resource is gone');
  }
  return active;
}

/** Parse a JSON string into a plain object, returning null on failure or prototype pollution. */
export function safeParseJson(s: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(s);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    // Use Object.hasOwn to check only own properties, not the prototype chain.
    // The `in` operator checks the prototype chain, so `'constructor' in {}` is always true.
    if (
      Object.hasOwn(parsed, '__proto__') ||
      Object.hasOwn(parsed, 'constructor') ||
      Object.hasOwn(parsed, 'prototype')
    ) {
      return null;
    }
    return expectJsonRecord(parsed, 'workspace.json');
  } catch {
    return null;
  }
}

export function normalizeWorkspaceReadyStatus(status: unknown): 'running' | 'recovery' {
  if (typeof status !== 'string') return 'running';
  const normalized = status.trim().toLowerCase();
  if (!normalized || normalized === 'running') return 'running';
  if (normalized === 'recovery') return 'recovery';
  throw errors.badRequest('status must be "running" or "recovery"');
}

export async function getOwnedWorkspace(
  db: ReturnType<typeof drizzle<typeof schema>>,
  workspaceId: string,
  userId: string,
  options: { includeDeleted?: boolean } = {}
): Promise<schema.Workspace> {
  const rows = await db
    .select()
    .from(schema.workspaces)
    .where(and(eq(schema.workspaces.id, workspaceId), eq(schema.workspaces.userId, userId)))
    .limit(1);

  const workspace = rows[0];
  if (!workspace || (workspace.status === 'deleted' && !options.includeDeleted)) {
    throw errors.notFound('Workspace');
  }

  return workspace;
}

/** The caller's agent session on the given workspace, or a 404. */
export async function getOwnedAgentSession(
  db: ReturnType<typeof drizzle<typeof schema>>,
  workspaceId: string,
  sessionId: string,
  userId: string
): Promise<schema.AgentSession> {
  const [session] = await db
    .select()
    .from(schema.agentSessions)
    .where(
      and(
        eq(schema.agentSessions.id, sessionId),
        eq(schema.agentSessions.workspaceId, workspaceId),
        eq(schema.agentSessions.userId, userId)
      )
    )
    .limit(1);
  if (!session) {
    throw errors.notFound('Agent session');
  }
  return session;
}

/** The caller's workspace, which must be attached to a node, and their agent session on it. */
export async function getOwnedNodeAgentSession(
  db: ReturnType<typeof drizzle<typeof schema>>,
  workspaceId: string,
  sessionId: string,
  userId: string
): Promise<{ workspace: schema.Workspace & { nodeId: string }; session: schema.AgentSession }> {
  const workspace = await getOwnedWorkspace(db, workspaceId, userId);
  const { nodeId } = workspace;
  if (!nodeId) {
    throw errors.badRequest('Workspace is not attached to a node');
  }
  const session = await getOwnedAgentSession(db, workspace.id, sessionId, userId);
  return { workspace: { ...workspace, nodeId }, session };
}

export async function getOwnedNode(
  db: ReturnType<typeof drizzle<typeof schema>>,
  nodeId: string,
  userId: string
): Promise<schema.Node> {
  const rows = await db
    .select()
    .from(schema.nodes)
    .where(and(eq(schema.nodes.id, nodeId), eq(schema.nodes.userId, userId)))
    .limit(1);

  const node = rows[0];
  if (!node) {
    throw errors.notFound('Node');
  }

  return node;
}

export function assertNodeOperational(node: schema.Node, action: string): void {
  if (node.status !== 'running') {
    throw errors.badRequest(`Cannot ${action}: node is ${node.status}`);
  }
  if (node.healthStatus === 'unhealthy') {
    throw errors.badRequest(`Cannot ${action}: node is unhealthy`);
  }
}

/** Returns the callback generation the verified token was issued for. */
export async function verifyWorkspaceCallbackAuth(
  c: Context<{ Bindings: Env }>,
  workspaceId: string
): Promise<string | null> {
  const token = extractBearerToken(c.req.header('Authorization'));
  const payload = await verifyCallbackToken(token, c.env);

  // Node-scoped tokens CANNOT access workspace-scoped endpoints.
  // This prevents cross-workspace secret access on multi-tenant nodes.
  if (payload.scope === 'node') {
    log.warn('workspace_auth.rejected_node_scoped_token', {
      tokenWorkspace: payload.workspace,
      requestedWorkspaceId: workspaceId,
      scope: payload.scope,
      action: 'rejected',
    });
    throw errors.forbidden('Insufficient token scope');
  }

  // Workspace-scoped tokens: direct workspace match required. verifyCallbackToken has
  // already rejected tokens without a scope claim.
  if (payload.workspace === workspaceId) {
    return payload.callbackGeneration ?? null;
  }
  throw errors.forbidden('Insufficient token scope');
}

export async function scheduleWorkspaceCreateOnNode(
  env: Env,
  workspaceId: string,
  nodeId: string,
  userId: string,
  repository: string,
  branch: string,
  project: WorkspaceGitSourceProject,
  gitUserName?: string | null,
  gitUserEmail?: string | null,
  options: { beforeExternalMutation?: () => Promise<void>; durableRetry?: boolean } = {}
): Promise<void> {
  const db = drizzle(env.DATABASE, { schema });
  const now = new Date().toISOString();

  const assertCurrent = async () => {
    await options.beforeExternalMutation?.();
  };

  try {
    await assertCurrent();
    const claimed = await env.DATABASE.prepare(
      `UPDATE workspaces
          SET status = 'creating', error_message = NULL, updated_at = ?
        WHERE id = ?
          AND user_id = ?
          AND node_id = ?
          AND status = 'creating'
          AND runtime_deletion_confirmed_at IS NULL`
    )
      .bind(now, workspaceId, userId, nodeId)
      .run();
    if ((claimed.meta?.changes ?? 0) !== 1) {
      throw errors.gone('Workspace changed before workspace creation dispatch');
    }

    const callbackToken = await signCurrentWorkspaceCallbackToken(workspaceId, env);
    const gitSource = await resolveWorkspaceGitSource(db, project);
    const acknowledgement = await createWorkspaceOnNode(
      nodeId,
      env,
      userId,
      {
        workspaceId,
        repository,
        branch,
        ...gitSource,
        callbackToken,
        gitUserName,
        gitUserEmail,
      },
      { beforeExternalMutation: assertCurrent }
    );
    if (
      options.durableRetry &&
      (!acknowledgement ||
        typeof acknowledgement !== 'object' ||
        !('workspaceId' in acknowledgement) ||
        acknowledgement.workspaceId !== workspaceId)
    ) {
      throw new Error('Node agent did not acknowledge the expected workspace identity');
    }
    await assertCurrent();
    await env.DATABASE.prepare(
      `UPDATE workspaces
          SET dispatched_at = ?, updated_at = ?
        WHERE id = ?
          AND user_id = ?
          AND node_id = ?
          AND status = 'creating'
          AND dispatched_at IS NULL
          AND runtime_deletion_confirmed_at IS NULL`
    )
      .bind(new Date().toISOString(), new Date().toISOString(), workspaceId, userId, nodeId)
      .run();
  } catch (err) {
    // A durable caller replays the same idempotent VM-agent workspace ID after a lost response.
    if (options.durableRetry) throw err;
    await env.DATABASE.prepare(
      `UPDATE workspaces
          SET status = 'error', error_message = ?, updated_at = ?
        WHERE id = ?
          AND user_id = ?
          AND node_id = ?
          AND status = 'creating'
          AND runtime_deletion_confirmed_at IS NULL`
    )
      .bind(
        err instanceof Error ? err.message : 'Failed to create workspace on node',
        new Date().toISOString(),
        workspaceId,
        userId,
        nodeId
      )
      .run();
  }
}
