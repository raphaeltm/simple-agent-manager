/**
 * Renew an agent session's SAM MCP token before its hard lifetime.
 *
 * A SAM MCP token slides its idle TTL on use but stops at a hard lifetime
 * (MCP_TOKEN_MAX_LIFETIME_SECONDS, 24 hours by default), so an agent session awake longer
 * than that lost its SAM tools. The VM agent now asks here, for each session, whether the
 * token is within `operations.mcpTokenRenewalLeadSeconds` of that stop, and installs the
 * successor when the session is next idle
 * (packages/vm-agent/internal/server/workspace_mcp_token_renewal.go).
 *
 * Three proofs are required, the same dual-credential rule as callback-token renewal
 * (`workspace-callback-token-renewal.ts`) plus the token itself: the workspace's current
 * callback token (Authorization), the hosting node's id and node token, and the MCP token
 * (JSON body, which Workers Logs never records). The coding agent holds only the MCP
 * token, so it cannot renew its own access; only the VM agent, which also holds the
 * workspace and node credentials, can. An expired, superseded or unknown MCP token is never
 * renewed, and a token of a retired credential generation must go through the exchange
 * (`mcp-token-rotation.ts`) instead.
 *
 * The successor has the same context (task, project, user, workspace, session), the
 * credential generation the workspace token proved, and a fresh `createdAt`, so a fresh
 * hard lifetime. The renewed token keeps working until its own hard lifetime: the running
 * agent holds it until the session is idle, and a failed install leaves it in place. Its
 * record names the successor (`recordMcpTokenRenewal`), so a renewal repeated after a lost
 * answer returns the same successor, and revoking the original reaches the successor
 * (`revokeMcpToken`).
 *
 * Instant (cf-container) workspaces are refused with the designed code
 * MCP_TOKEN_RENEWAL_UNAVAILABLE, decided from the node row's stored runtime. Inside an
 * Instant container the standalone agent and the coding agent share one container, so a
 * renew route usable from there would let the container extend its own SAM tool access
 * without bound; the hard lifetime is the bound, and a wake mints a new token. Lifting
 * this is tracked by idea 01MAVHBM66HWR2MZ2EZGP0MKH1, which depends on PR #3304.
 *
 * Attempts are rate limited per workspace with one atomic D1 upsert
 * (`consumeWorkspaceRenewalQuota`), counted only after every proof passed.
 */
import {
  DEFAULT_MCP_TOKEN_RENEWAL_LEAD_SECONDS,
  DEFAULT_MCP_TOKEN_RENEWAL_LIMIT_PER_HOUR,
} from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { AppError, errors } from '../middleware/error';
import { RateLimitError } from '../middleware/rate-limit';
import {
  assertWorkspaceAcceptsCallback,
  assertWorkspaceCallbackIdentityCurrent,
} from '../routes/workspaces/_helpers';
import { resolveAdminSetting } from './admin-settings-resolution';
import { verifyCallbackToken } from './jwt';
import {
  generateMcpToken,
  getMcpTokenMaxLifetime,
  inspectMcpToken,
  type McpTokenData,
  mcpTokenFingerprint,
  mcpTokenHardExpiryMs,
  recordMcpTokenRenewal,
  recordMcpTokenSuccessor,
  revokeMcpToken,
  storeMcpToken,
} from './mcp-token';
import {
  isInstantRuntimeBinding,
  loadWorkspaceCallbackTokenBinding,
  workspaceBoundToNode,
} from './workspace-callback-token-binding';
import { verifyRenewalNodeCredential } from './workspace-callback-token-renewal';
import { consumeWorkspaceRenewalQuota } from './workspace-callback-token-renewal-rate-limit';

/** Designed refusal for a runtime that does not renew (Instant). Not a credential error. */
export const MCP_TOKEN_RENEWAL_UNAVAILABLE = 'MCP_TOKEN_RENEWAL_UNAVAILABLE';

/** Window of `operations.mcpTokenRenewalLimitPerHour`. */
const RENEWAL_LIMIT_WINDOW_SECONDS = 3600;

/** Bounds on how long the agent waits before asking about a token again. */
const MIN_NEXT_CHECK_SECONDS = 60;
const MAX_NEXT_CHECK_SECONDS = 3600;

export type McpTokenRenewalResult =
  | { renewed: false; expiresAt: string; nextCheckSeconds: number }
  | {
      renewed: true;
      token: string;
      expiresAt: string;
      previousExpiresAt: string;
      nextCheckSeconds: number;
    };

async function integerSetting(
  env: Env,
  name: 'operations.mcpTokenRenewalLeadSeconds' | 'operations.mcpTokenRenewalLimitPerHour',
  fallback: number
): Promise<number> {
  const value = Number(await resolveAdminSetting(env, name));
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** Seconds until a token with this hard expiry becomes due, clamped for the agent's clock. */
function nextCheckSeconds(hardExpiryMs: number, leadSeconds: number, nowMs: number): number {
  const dueInSeconds = Math.ceil((hardExpiryMs - leadSeconds * 1000 - nowMs) / 1000);
  return Math.min(MAX_NEXT_CHECK_SECONDS, Math.max(MIN_NEXT_CHECK_SECONDS, dueInSeconds));
}

async function refuseRenewal(
  workspaceId: string,
  presented: string,
  reason: string
): Promise<never> {
  log.info('mcp_token.renewal_refused', {
    workspaceId,
    tokenFingerprint: await mcpTokenFingerprint(presented),
    reason,
    action: 'rejected',
  });
  throw errors.notFound('MCP token');
}

function belongsToWorkspace(
  data: McpTokenData,
  workspace: { workspaceId: string; userId: string; projectId: string | null }
): boolean {
  return (
    data.workspaceId === workspace.workspaceId &&
    data.userId === workspace.userId &&
    data.projectId === workspace.projectId
  );
}

export async function renewWorkspaceMcpToken(
  env: Env,
  input: {
    workspaceId: string;
    workspaceToken: string;
    nodeId: string;
    nodeToken: string;
    mcpToken: string;
  },
  nowMs = Date.now()
): Promise<McpTokenRenewalResult> {
  const { workspaceId, nodeId, mcpToken } = input;

  // Every credential is verified before any read, so no single one can probe state.
  const payload = await verifyCallbackToken(input.workspaceToken, env, {
    expectedScope: 'workspace',
  });
  if (payload.workspace !== workspaceId) {
    throw errors.forbidden('Callback token does not match workspace');
  }
  await verifyRenewalNodeCredential(env, nodeId, input.nodeToken);

  const binding = await loadWorkspaceCallbackTokenBinding(env, workspaceId);
  if (binding && !workspaceBoundToNode(binding, nodeId)) {
    log.warn('mcp_token.renewal_rejected', {
      workspaceId,
      nodeId,
      boundNodeId: binding.nodeId,
      reason: 'not_bound_to_node',
      action: 'rejected',
    });
    throw errors.forbidden('Workspace is not hosted on this node');
  }
  const active = await assertWorkspaceAcceptsCallback(
    env,
    binding,
    workspaceId,
    'mcp_token_renewal'
  );
  // The verifier compared against an earlier read; a runtime replaced since must not get a
  // token for the newer generation.
  if (active.callbackGeneration !== payload.callbackGeneration) {
    throw errors.gone('Workspace callback identity changed; callback resource is gone');
  }
  const generation = active.callbackGeneration;

  const inspection = await inspectMcpToken(env.KV, mcpToken, env);
  if (inspection.state !== 'active') {
    return refuseRenewal(workspaceId, mcpToken, inspection.state);
  }
  const data = inspection.read.data;
  if (!belongsToWorkspace(data, active)) {
    log.warn('mcp_token.renewal_rejected', {
      workspaceId,
      tokenWorkspaceId: data.workspaceId || null,
      tokenProjectId: data.projectId,
      workspaceProjectId: active.projectId,
      reason: 'identity_mismatch',
      action: 'rejected',
    });
    throw errors.forbidden('MCP token does not belong to this workspace');
  }
  if ((data.callbackGeneration ?? null) !== generation) {
    // A retired generation's token is exchanged, not renewed.
    return refuseRenewal(workspaceId, mcpToken, 'generation_retired');
  }
  const hardExpiryMs = mcpTokenHardExpiryMs(data, env);
  if (hardExpiryMs === null) {
    return refuseRenewal(workspaceId, mcpToken, 'invalid_created_at');
  }
  const expiresAt = new Date(hardExpiryMs).toISOString();

  // Rule 51: decided from the node row D1 binds the workspace to, never from the caller.
  // Not counted against the quota: the agent stops asking about this token on this answer.
  if (binding && isInstantRuntimeBinding(binding)) {
    log.info('mcp_token.renewal_unavailable', {
      workspaceId,
      nodeId,
      agentSessionId: data.agentSessionId ?? null,
      reason: 'instant_runtime',
      expiresAt,
    });
    // Tracked placeholder (rule 42): idea 01MAVHBM66HWR2MZ2EZGP0MKH1, after PR #3304.
    throw new AppError(
      403,
      MCP_TOKEN_RENEWAL_UNAVAILABLE,
      'Instant workspaces get a new SAM MCP token when they wake',
      { expiresAt }
    );
  }

  // Counted only after every proof passed, so a party without the workspace's
  // credentials cannot use up its renewal attempts.
  const quota = await consumeWorkspaceRenewalQuota(
    env,
    'workspace_mcp_token_renewal_rate_limits',
    workspaceId,
    {
      limit: await integerSetting(
        env,
        'operations.mcpTokenRenewalLimitPerHour',
        DEFAULT_MCP_TOKEN_RENEWAL_LIMIT_PER_HOUR
      ),
      windowSeconds: RENEWAL_LIMIT_WINDOW_SECONDS,
    },
    nowMs
  );
  if (quota.outcome === 'workspace_missing') {
    throw errors.gone('Workspace is missing; callback resource is gone');
  }
  if (quota.outcome === 'limited') {
    log.warn('mcp_token.renewal_rate_limited', {
      workspaceId,
      nodeId,
      retryAfterSeconds: quota.retryAfterSeconds,
      action: 'rejected',
    });
    throw new RateLimitError(quota.retryAfterSeconds);
  }

  const leadSeconds = await integerSetting(
    env,
    'operations.mcpTokenRenewalLeadSeconds',
    DEFAULT_MCP_TOKEN_RENEWAL_LEAD_SECONDS
  );
  const successorLifetimeMs = getMcpTokenMaxLifetime(env) * 1000;

  if (data.renewedTo) {
    // Already renewed: a repeat after a lost answer gets the same successor.
    const successorToken = data.renewedTo.successorToken;
    const successor = await inspectMcpToken(env.KV, successorToken, env);
    if (successor.state === 'missing') {
      log.info('mcp_token.renewal_deferred', {
        workspaceId,
        tokenFingerprint: await mcpTokenFingerprint(mcpToken),
        reason: 'successor_missing',
      });
      throw errors.serviceUnavailable('MCP token successor not yet visible; retry');
    }
    if (
      successor.state !== 'active' ||
      !belongsToWorkspace(successor.read.data, active) ||
      (successor.read.data.callbackGeneration ?? null) !== generation
    ) {
      return refuseRenewal(workspaceId, mcpToken, `successor_${successor.state}`);
    }
    const successorExpiryMs = mcpTokenHardExpiryMs(successor.read.data, env);
    if (successorExpiryMs === null) {
      return refuseRenewal(workspaceId, mcpToken, 'successor_invalid_created_at');
    }
    await assertWorkspaceCallbackIdentityCurrent(env, active, 'mcp_token_renewal');
    log.info('mcp_token.renewal_replayed', {
      workspaceId,
      projectId: data.projectId,
      agentSessionId: data.agentSessionId ?? null,
      generation,
      renewedAt: data.renewedTo.renewedAt,
    });
    return {
      renewed: true,
      token: successorToken,
      expiresAt: new Date(successorExpiryMs).toISOString(),
      previousExpiresAt: expiresAt,
      nextCheckSeconds: nextCheckSeconds(successorExpiryMs, leadSeconds, nowMs),
    };
  }

  if (hardExpiryMs - nowMs > leadSeconds * 1000) {
    return {
      renewed: false,
      expiresAt,
      nextCheckSeconds: nextCheckSeconds(hardExpiryMs, leadSeconds, nowMs),
    };
  }

  const token = generateMcpToken();
  const createdAt = new Date(nowMs).toISOString();
  await storeMcpToken(
    env.KV,
    token,
    {
      ...data,
      // The generation the presented workspace token proved (rule 34), not a newer one.
      callbackGeneration: generation,
      createdAt,
      lastRefreshedAt: undefined,
      supersededBy: undefined,
      renewedTo: undefined,
    },
    env
  );
  try {
    // Rule 49: a deletion or a newer runtime that won meanwhile suppresses the token.
    await assertWorkspaceCallbackIdentityCurrent(env, active, 'mcp_token_renewal');
  } catch (err) {
    await revokeMcpToken(env.KV, token).catch(() => {});
    throw err;
  }
  const successorExpiryMs = nowMs + successorLifetimeMs;
  // Task-end cleanup revokes the token it recorded; this link lets that reach the successor
  // for as long as the successor lives.
  await recordMcpTokenSuccessor(env.KV, mcpToken, token, successorExpiryMs, nowMs);
  const linked = await recordMcpTokenRenewal(
    env.KV,
    mcpToken,
    data,
    { successorToken: token, renewedAt: createdAt },
    env,
    nowMs
  );
  log.info('mcp_token.renewed', {
    workspaceId,
    projectId: data.projectId,
    agentSessionId: data.agentSessionId ?? null,
    generation,
    tokenFingerprint: await mcpTokenFingerprint(mcpToken),
    previousExpiresAt: expiresAt,
    linked,
  });
  return {
    renewed: true,
    token,
    expiresAt: new Date(successorExpiryMs).toISOString(),
    previousExpiresAt: expiresAt,
    nextCheckSeconds: nextCheckSeconds(successorExpiryMs, leadSeconds, nowMs),
  };
}
