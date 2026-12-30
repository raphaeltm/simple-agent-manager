import * as v from 'valibot';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { readResponseJson } from '../lib/runtime-validation';
import { getCfContainerCreateWorkspaceTimeoutMs } from '../services/cf-container-timeouts';
import {
  ROTATE_INSTANT_NODE_GENERATION_SET,
  ROTATE_INSTANT_WORKSPACE_GENERATION_SET,
} from '../services/instant-sleep-credential-retirement';
import { signNodeManagementToken } from '../services/jwt';
import { finalizeWorkspaceLifecycleClosure } from '../services/workspace-lifecycle-finalizer';
import {
  RUNTIME_RECOVERING_MESSAGE,
  RUNTIME_RECOVERY_DEGRADED_MESSAGE,
  RUNTIME_REQUEST_INTERRUPTED_MESSAGE,
  RUNTIME_STOPPED_MESSAGE,
  type RuntimeRecoveryCode,
} from './vm-agent-container-recovery';

interface RuntimeRecoveryResponseResult {
  code?: RuntimeRecoveryCode;
  message?: string;
}

export interface RuntimeIdentity {
  nodeId: string;
  workspaceId: string;
}

export function isMutatingRuntimeRequest(request: Request): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase());
}

export function runtimeRecoveryResponse(
  code: RuntimeRecoveryCode,
  message: string,
  status: 409 | 410 | 503
): Response {
  return Response.json({ error: code, message }, { status });
}

export function runtimeResultResponse(result: RuntimeRecoveryResponseResult): Response {
  if (result.code === 'RUNTIME_STOPPED') {
    return runtimeRecoveryResponse(result.code, result.message ?? RUNTIME_STOPPED_MESSAGE, 410);
  }
  return runtimeRecoveryResponse(
    result.code ?? 'RUNTIME_RECOVERY_DEGRADED',
    result.message ?? RUNTIME_RECOVERY_DEGRADED_MESSAGE,
    result.code === 'RUNTIME_RECOVERING' ? 503 : 409
  );
}

export function interruptedRuntimeRequestResponse(request: Request): Response {
  if (isMutatingRuntimeRequest(request)) {
    return runtimeRecoveryResponse(
      'RUNTIME_REQUEST_INTERRUPTED',
      RUNTIME_REQUEST_INTERRUPTED_MESSAGE,
      409
    );
  }
  return runtimeRecoveryResponse('RUNTIME_RECOVERING', RUNTIME_RECOVERING_MESSAGE, 503);
}
export async function isMissingSessionHostResponse(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  const body = await response
    .clone()
    .text()
    .catch(() => '');
  return body.toLowerCase().includes('no active agent session found');
}

const LIVE_SESSION_HOST_STATUSES = new Set(['idle', 'starting', 'ready', 'prompting']);

const sessionsProbeResponseSchema = v.object({
  sessions: v.optional(
    v.array(
      v.object({
        id: v.optional(v.unknown()),
        hostStatus: v.optional(v.unknown()),
        status: v.optional(v.string()),
        workspaceId: v.optional(v.string()),
      })
    )
  ),
});

export async function inspectRuntimeAgentSession(
  input: {
    env: Env;
    userId: string;
    nodeId: string;
    workspaceId: string;
    agentSessionId: string;
    vmAgentPort: number;
    containerFetch: (request: Request, port: number) => Promise<Response>;
  },
  options: { requireReadyHost?: boolean } = {}
): Promise<'live' | 'inactive' | 'missing' | 'unready'> {
  const { token } = await signNodeManagementToken(
    input.userId,
    input.nodeId,
    input.workspaceId,
    input.env
  );
  const url = new URL(
    `http://localhost:${input.vmAgentPort}/workspaces/${input.workspaceId}/agent-sessions`
  );
  const response = await input.containerFetch(
    new Request(url.toString(), {
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-SAM-Node-Id': input.nodeId,
        'X-SAM-Workspace-Id': input.workspaceId,
      },
    }),
    input.vmAgentPort
  );
  if (!response.ok) {
    log.warn('vm_agent_container_runtime_session_probe_failed', {
      nodeId: input.nodeId,
      workspaceId: input.workspaceId,
      agentSessionId: input.agentSessionId,
      status: response.status,
    });
    throw new Error(`runtime_session_probe_http_${response.status}`);
  }
  const body = await readResponseJson(
    response,
    sessionsProbeResponseSchema,
    'vm_agent_container_runtime.session_probe'
  );
  const matches = body.sessions?.filter((session) => session.id === input.agentSessionId) ?? [];
  if (matches.length !== 1) return 'missing';
  const session = matches[0];
  if (!session) return 'missing';
  if (session.workspaceId !== undefined && session.workspaceId !== input.workspaceId)
    return 'missing';
  if (
    typeof session.hostStatus === 'string' &&
    LIVE_SESSION_HOST_STATUSES.has(session.hostStatus)
  ) {
    // Error-mirror reconciliation needs proof of a usable host. Existing live
    // probes also admit idle/starting for their broader liveness contract.
    if (
      options.requireReadyHost &&
      session.hostStatus !== 'ready' &&
      session.hostStatus !== 'prompting'
    )
      return 'unready';
    return 'live';
  }
  // Intent must come from the still-running runtime's manager, not D1: the stop
  // route can write stopped even when its remote stop failed. Require full identity.
  if (
    session.workspaceId === input.workspaceId &&
    (session.status === 'stopped' || session.status === 'suspended')
  )
    return 'inactive';
  return 'missing';
}

export async function probeLiveRuntimeSession(
  input: Parameters<typeof inspectRuntimeAgentSession>[0]
): Promise<boolean> {
  return (await inspectRuntimeAgentSession(input)) === 'live';
}

type RuntimeAgentInput = Parameters<typeof inspectRuntimeAgentSession>[0];

async function requestRuntimeAgentLifecycle(
  input: RuntimeAgentInput,
  operation: 'resume' | 'stop',
  body: { restoreAgent?: boolean; resumeAttemptId?: string; worktreePath?: string }
): Promise<Response> {
  const { token } = await signNodeManagementToken(
    input.userId,
    input.nodeId,
    input.workspaceId,
    input.env
  );
  return input.containerFetch(
    new Request(
      `http://localhost:${input.vmAgentPort}/workspaces/${input.workspaceId}/agent-sessions/${input.agentSessionId}/${operation}`,
      {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(getCfContainerCreateWorkspaceTimeoutMs(input.env)),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-SAM-Node-Id': input.nodeId,
          'X-SAM-Workspace-Id': input.workspaceId,
        },
        body: JSON.stringify(body),
      }
    ),
    input.vmAgentPort
  );
}

/** Resume a known inactive manager record, never replay a prompt or restore HOME/WIP. */
export async function resumeInactiveRuntimeAgent(
  input: RuntimeAgentInput,
  resumeAttemptId?: string,
  worktreePath?: string
): Promise<boolean> {
  const response = await requestRuntimeAgentLifecycle(input, 'resume', {
    restoreAgent: true,
    resumeAttemptId,
    worktreePath,
  });
  if (!response.ok) return false;
  const session = await readResponseJson(
    response,
    v.object({ id: v.string(), workspaceId: v.string(), status: v.literal('running') }),
    'vm_agent_container_runtime.agent_resume'
  );
  return session.id === input.agentSessionId && session.workspaceId === input.workspaceId;
}

/** Compensate only this acknowledged process, never stop a successor host/runtime. */
export async function stopResumedRuntimeAgent(
  input: RuntimeAgentInput,
  resumeAttemptId: string
): Promise<void> {
  const response = await requestRuntimeAgentLifecycle(input, 'stop', { resumeAttemptId });
  if (!response.ok) throw new Error('agent_resume_cleanup_failed');
}

export function parsePositiveRuntimeSetting(raw: string | undefined, fallback: number): number {
  const parsed = raw ? Number.parseInt(raw, 10) : fallback;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Two deployment revisions must leave one launch after the final Durable Object reset. */
export const MIN_CF_CONTAINER_RECOVERY_MAX_ATTEMPTS = 2;

export function resolveRuntimeSettings(
  env: Env,
  defaults: {
    portReadyTimeoutMs: number;
    activeWorkMaxMs: number;
    keepaliveRenewIntervalMs: number;
    recoveryMaxAttempts: number;
  }
) {
  return {
    portReadyTimeoutMs: parsePositiveRuntimeSetting(
      env.CF_CONTAINER_PORT_READY_TIMEOUT_MS || env.SANDBOX_EXEC_TIMEOUT_MS,
      defaults.portReadyTimeoutMs
    ),
    activeWorkMaxMs: parsePositiveRuntimeSetting(
      env.CF_CONTAINER_ACTIVE_WORK_MAX_MS,
      defaults.activeWorkMaxMs
    ),
    keepaliveRenewIntervalMs: parsePositiveRuntimeSetting(
      env.CF_CONTAINER_KEEPALIVE_RENEW_INTERVAL_MS,
      defaults.keepaliveRenewIntervalMs
    ),
    recoveryMaxAttempts: Math.max(
      MIN_CF_CONTAINER_RECOVERY_MAX_ATTEMPTS,
      parsePositiveRuntimeSetting(
        env.CF_CONTAINER_RECOVERY_MAX_ATTEMPTS,
        defaults.recoveryMaxAttempts
      )
    ),
  };
}

/**
 * Write the runtime rows as sleeping. `retireCredentials` is for a caller whose sleep
 * commit has already happened (the snapshot already reads `sleeping`): no grant runs on
 * that path, so this write retires the credentials instead, with the same runtime gate
 * (`instant-sleep-credential-retirement.ts`). A caller still heading for its grant leaves
 * it unset, because a sleep that has not committed may yet leave the container running.
 */
export async function persistRuntimeSleeping(
  env: Env,
  identity: RuntimeIdentity,
  options: { retireCredentials?: boolean } = {}
): Promise<void> {
  const now = new Date().toISOString();
  const generation = options.retireCredentials ? crypto.randomUUID() : null;
  const nodeRotation = generation ? `, ${ROTATE_INSTANT_NODE_GENERATION_SET}` : '';
  const workspaceRotation = generation ? `, ${ROTATE_INSTANT_WORKSPACE_GENERATION_SET}` : '';
  const rotationBinds = generation ? [generation] : [];
  await env.DATABASE.batch([
    env.DATABASE.prepare(
      `UPDATE nodes
       SET cleanup_blocked_since = NULL, cleanup_blocked_reason = NULL, cleanup_blocked_alerted_at = NULL, status = 'sleeping', health_status = 'unhealthy', error_message = NULL, updated_at = ?${nodeRotation}
       WHERE id = ?`
    ).bind(now, ...rotationBinds, identity.nodeId),
    env.DATABASE.prepare(
      `UPDATE workspaces SET status = 'sleeping', error_message = NULL, updated_at = ?${workspaceRotation} WHERE id = ?`
    ).bind(now, ...rotationBinds, identity.workspaceId),
    env.DATABASE.prepare(
      `UPDATE agent_sessions SET status = 'sleeping', error_message = NULL, updated_at = ? WHERE workspace_id = ?`
    ).bind(now, identity.workspaceId),
  ]);
  // Only the container DO calls this, so the rows are Instant ones (the CASE still gates it).
  if (generation) {
    log.info('instant_sleep.callback_credentials_retired', {
      nodeId: identity.nodeId,
      workspaceId: identity.workspaceId,
      path: 'already_committed_sleep',
    });
  }
}

/**
 * Compensate a guarded wake that lost its source authority without reviving a
 * runtime that another lifecycle owner already stopped or deleted. The wake already
 * minted the woken runtime's credentials, so this sleep retires them as well
 * (`instant-sleep-credential-retirement.ts`).
 */
export async function persistRuntimeSleepingAfterRevokedWake(
  env: Env,
  identity: RuntimeIdentity
): Promise<void> {
  const now = new Date().toISOString();
  const generation = crypto.randomUUID();
  const liveNode = `EXISTS (
    SELECT 1 FROM nodes live_node
     WHERE live_node.id = ?
       AND live_node.status NOT IN ('stopped', 'deleted', 'error')
  )`;
  const liveWorkspace = `EXISTS (
    SELECT 1 FROM workspaces live_workspace
     WHERE live_workspace.id = ?
       AND live_workspace.node_id = ?
       AND live_workspace.status NOT IN ('stopped', 'evicted', 'deleted', 'error')
  )`;
  try {
    await env.DATABASE.batch([
      env.DATABASE.prepare(
        `UPDATE nodes
            SET cleanup_blocked_since = NULL, cleanup_blocked_reason = NULL, cleanup_blocked_alerted_at = NULL, status = 'sleeping', health_status = 'unhealthy', error_message = NULL, updated_at = ?,
                ${ROTATE_INSTANT_NODE_GENERATION_SET}
          WHERE id = ?
            AND status NOT IN ('stopped', 'deleted', 'error')
            AND ${liveWorkspace}`
      ).bind(now, generation, identity.nodeId, identity.workspaceId, identity.nodeId),
      env.DATABASE.prepare(
        `UPDATE workspaces
            SET status = 'sleeping', error_message = NULL, updated_at = ?,
                ${ROTATE_INSTANT_WORKSPACE_GENERATION_SET}
          WHERE id = ?
            AND node_id = ?
            AND status NOT IN ('stopped', 'evicted', 'deleted', 'error')
            AND ${liveNode}`
      ).bind(now, generation, identity.workspaceId, identity.nodeId, identity.nodeId),
      env.DATABASE.prepare(
        `UPDATE agent_sessions
            SET status = 'sleeping', error_message = NULL, updated_at = ?
          WHERE workspace_id = ?
            AND status NOT IN ('stopped', 'deleted', 'error')
            AND ${liveWorkspace}
            AND ${liveNode}`
      ).bind(now, identity.workspaceId, identity.workspaceId, identity.nodeId, identity.nodeId),
    ]);
  } catch (error) {
    // The container is already stopped. A failed write leaves the woken generation current,
    // so record it rather than swallowing it.
    log.warn('vm_agent_container_revoked_wake_sleep_write_failed', {
      nodeId: identity.nodeId,
      workspaceId: identity.workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  log.info('instant_sleep.callback_credentials_retired', {
    nodeId: identity.nodeId,
    workspaceId: identity.workspaceId,
    path: 'revoked_wake',
  });
}

export async function persistRuntimeEnded(
  env: Env,
  identity: RuntimeIdentity,
  status: 'stopped' | 'error',
  message: string
): Promise<void> {
  const now = new Date().toISOString();
  const errorMessage = status === 'stopped' ? null : message;
  // A failed launch stores its error before it destroys the container. The end that follows keeps it.
  const results = await env.DATABASE.batch([
    env.DATABASE.prepare(
      `UPDATE nodes
       SET cleanup_blocked_since = NULL, cleanup_blocked_reason = NULL, cleanup_blocked_alerted_at = NULL, status = ?, health_status = 'unhealthy', error_message = ?, updated_at = ?
       WHERE id = ? AND status NOT IN ('destroying', 'stopped', 'deleted')
         AND NOT (? = 'stopped' AND status = 'error')`
    ).bind(status, errorMessage, now, identity.nodeId, status),
    env.DATABASE.prepare(
      `UPDATE workspaces SET status = ?, error_message = ?, updated_at = ?
       WHERE id = ? AND node_id = ?
         AND status NOT IN ('stopping', 'stopped', 'deleted')
         AND EXISTS (SELECT 1 FROM nodes WHERE id = ? AND status = ?)`
    ).bind(
      status,
      errorMessage,
      now,
      identity.workspaceId,
      identity.nodeId,
      identity.nodeId,
      status
    ),
  ]);

  // Explicit teardown owns finalization once it has claimed the rows.
  if ((results[1]?.meta.changes ?? 0) === 0) return;

  await finalizeWorkspaceLifecycleClosure(env, {
    workspaceIds: [identity.workspaceId],
    nodeId: identity.nodeId,
    agentSessionStatus: status,
    errorMessage,
    nowIso: now,
    reason: 'cf_container_runtime_ended',
  });
}
