/**
 * Renew an agent session's SAM MCP token before its hard lifetime.
 *
 * A SAM MCP token slides its idle TTL on use but stops at a hard lifetime
 * (MCP_TOKEN_MAX_LIFETIME_SECONDS, 24 hours by default), so an agent session awake longer
 * than that lost its SAM tools. The VM agent now asks here, for each session, whether the
 * token is due, and installs the successor when the session is next idle
 * (packages/vm-agent/internal/server/workspace_mcp_token_renewal.go). A token is due
 * `operations.mcpTokenRenewalLeadSeconds` before its hard lifetime, but never before it is
 * `operations.mcpTokenRenewalMinAgeSeconds` old, so a lead set close to the lifetime cannot
 * make a session renew and restart every minute.
 *
 * Three proofs are required, the same dual-credential rule as callback-token renewal
 * (`workspace-callback-token-renewal.ts`) plus the token itself: the workspace's current
 * callback token (Authorization), the hosting node's id and node token, and the MCP token
 * (JSON body, which Workers Logs never records). The coding agent holds only the MCP
 * token, so it cannot renew its own access; only the VM agent, which also holds the
 * workspace and node credentials, can. An expired, superseded or unknown MCP token is never
 * renewed, a token whose user or membership no longer authorizes it is refused by the same
 * verdict every tool call applies (`readMcpTokenWorkspaceAuthority`) when that verdict is
 * permanent and held (not renewed, asked again later) when it is reversible, and a token of a
 * retired credential generation must go through the exchange (`mcp-token-rotation.ts`).
 *
 * The successor has the same context (task, project, user, workspace, session), the
 * credential generation the workspace token proved, and a fresh `createdAt`, so a fresh
 * hard lifetime. The renewed token's record is never rewritten: it keeps working until its
 * own hard lifetime, because the running agent holds it until the session is idle and a
 * failed install leaves it in place. A separate key names the successor
 * (`recordMcpTokenRenewal`), so a renewal repeated after a lost answer returns the same
 * successor, and the chain index (`recordMcpTokenSuccessor`) lets revoking any token of the
 * chain reach every successor (`revokeMcpToken`).
 *
 * Some runtimes do not renew and get the designed refusal MCP_TOKEN_RENEWAL_UNAVAILABLE,
 * decided from stored data (`renewalUnavailableReason`):
 * - Instant (cf-container): the standalone agent and the coding agent share one container,
 *   so a renew route usable from there would let the container extend its own SAM tool
 *   access without bound; the hard lifetime is the bound, and a wake mints a new token.
 *   Tracked by idea 01MAVHBM66HWR2MZ2EZGP0MKH1.
 * - Own machines other than Linux (`nodes.node_class = 'user-owned'` whose enrollment facts
 *   do not say linux), and own Linux machines whose broker did not vouch for the workspace's
 *   slot (`slotSecretShielded`). Own Linux machines renew through the machine's broker.
 *   Tracked by idea 01MAW0S18AH1DVTBHE8R17RNNT.
 * Those keep the behavior they had before renewal existed: SAM tools end at the hard
 * lifetime.
 *
 * Attempts are rate limited per workspace with one atomic D1 upsert
 * (`consumeWorkspaceRenewalQuota`), counted only after every proof passed.
 */
import {
  DEFAULT_MCP_TOKEN_RENEWAL_LEAD_SECONDS,
  DEFAULT_MCP_TOKEN_RENEWAL_LIMIT_PER_HOUR,
  DEFAULT_MCP_TOKEN_RENEWAL_MIN_AGE_SECONDS,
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
  isMcpTokenChainRevoked,
  type McpTokenData,
  mcpTokenFingerprint,
  mcpTokenHardExpiryMs,
  mcpTokenRecordExists,
  readMcpTokenRenewal,
  recordMcpTokenRenewal,
  recordMcpTokenSuccessor,
  revokeMcpToken,
  storeMcpToken,
} from './mcp-token';
import { readMcpTokenWorkspaceAuthority } from './mcp-token-lifecycle';
import {
  type RenewalUnavailableReason,
  renewalUnavailableReason,
} from './mcp-token-renewal-runtime-gate';
import {
  loadWorkspaceCallbackTokenBinding,
  workspaceBoundToNode,
  type WorkspaceCallbackTokenBinding,
} from './workspace-callback-token-binding';
import { verifyRenewalNodeCredential } from './workspace-callback-token-renewal';
import { consumeWorkspaceRenewalQuota } from './workspace-callback-token-renewal-rate-limit';

const RENEWAL_UNAVAILABLE_MESSAGES: Record<RenewalUnavailableReason, string> = {
  instant_runtime: 'Instant workspaces get a new SAM MCP token when they wake',
  own_machine_macos: 'SAM MCP tokens on an own Mac are not renewed',
  own_machine_os_unknown: 'SAM MCP tokens on this own machine are not renewed',
  own_machine_slot_unshielded: 'SAM MCP tokens are not renewed for this workspace on this machine',
};

/** Designed refusal for a runtime that does not renew. Not a credential error. */
export const MCP_TOKEN_RENEWAL_UNAVAILABLE = 'MCP_TOKEN_RENEWAL_UNAVAILABLE';

/** Window of `operations.mcpTokenRenewalLimitPerHour`. */
const RENEWAL_LIMIT_WINDOW_SECONDS = 3600;

/**
 * Bounds on how long the agent waits before asking about a token again. The answer never
 * overshoots the due time; the upper bound only caps how long a change to the lead or
 * minimum-age setting takes to reach a session that is not yet due (an hour at most).
 */
const MIN_NEXT_CHECK_SECONDS = 60;
const MAX_NEXT_CHECK_SECONDS = 3600;

type RenewalSettingName =
  | 'operations.mcpTokenRenewalLeadSeconds'
  | 'operations.mcpTokenRenewalLimitPerHour'
  | 'operations.mcpTokenRenewalMinAgeSeconds';

export type McpTokenRenewalResult =
  | { renewed: false; expiresAt: string; nextCheckSeconds: number }
  | {
      renewed: true;
      token: string;
      expiresAt: string;
      previousExpiresAt: string;
      nextCheckSeconds: number;
    };

interface RenewalTiming {
  leadSeconds: number;
  minAgeSeconds: number;
}

async function integerSetting(
  env: Env,
  name: RenewalSettingName,
  fallback: number
): Promise<number> {
  const value = Number(await resolveAdminSetting(env, name));
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

async function renewalTiming(env: Env): Promise<RenewalTiming> {
  return {
    leadSeconds: await integerSetting(
      env,
      'operations.mcpTokenRenewalLeadSeconds',
      DEFAULT_MCP_TOKEN_RENEWAL_LEAD_SECONDS
    ),
    minAgeSeconds: await integerSetting(
      env,
      'operations.mcpTokenRenewalMinAgeSeconds',
      DEFAULT_MCP_TOKEN_RENEWAL_MIN_AGE_SECONDS
    ),
  };
}

/**
 * When a token created at `createdAtMs` with hard expiry `hardExpiryMs` becomes due: the
 * lead before its hard lifetime, but not before the minimum age, and in any case a minute
 * before the hard lifetime so a lifetime shorter than the minimum age still renews.
 */
function dueAtMs(createdAtMs: number, hardExpiryMs: number, timing: RenewalTiming): number {
  const due = Math.max(
    createdAtMs + timing.minAgeSeconds * 1000,
    hardExpiryMs - timing.leadSeconds * 1000
  );
  return Math.min(due, hardExpiryMs - MIN_NEXT_CHECK_SECONDS * 1000);
}

/** Seconds until `dueMs`, clamped for the agent's clock. */
function nextCheckSeconds(dueMs: number, nowMs: number): number {
  const dueInSeconds = Math.ceil((dueMs - nowMs) / 1000);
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
    /** An own machine's broker says the workspace's slot secret is shielded. */
    slotSecretShielded?: boolean;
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
  // The same user, membership and workspace verdict every tool call applies. A permanent
  // verdict ends renewal for this token. A recoverable one (a suspended user or membership,
  // a workspace or node that is not running) only holds it: the agent keeps the token and
  // asks again, so restoring access restores renewal before the hard lifetime, provided the
  // token has not idled out (MCP_TOKEN_TTL_SECONDS) meanwhile.
  const authority = await readMcpTokenWorkspaceAuthority(env, data);
  if (authority.verdict?.revoke) {
    return refuseRenewal(workspaceId, mcpToken, authority.verdict.reason);
  }
  const hardExpiryMs = mcpTokenHardExpiryMs(data, env);
  if (hardExpiryMs === null) {
    return refuseRenewal(workspaceId, mcpToken, 'invalid_created_at');
  }
  const expiresAt = new Date(hardExpiryMs).toISOString();

  // Not counted against the quota: the agent stops asking about this token on this answer.
  const unavailable = await renewalUnavailableReason(env, binding, {
    slotSecretShielded: input.slotSecretShielded === true,
  });
  if (unavailable) {
    log.info('mcp_token.renewal_unavailable', {
      workspaceId,
      nodeId,
      agentSessionId: data.agentSessionId ?? null,
      reason: unavailable,
      expiresAt,
    });
    throw new AppError(
      403,
      MCP_TOKEN_RENEWAL_UNAVAILABLE,
      RENEWAL_UNAVAILABLE_MESSAGES[unavailable],
      { expiresAt }
    );
  }

  // Before the quota, so a long suspension cannot use up the workspace's renewal attempts.
  if (authority.verdict) {
    const timing = await renewalTiming(env);
    log.info('mcp_token.renewal_deferred', {
      workspaceId,
      tokenFingerprint: await mcpTokenFingerprint(mcpToken),
      reason: authority.verdict.reason,
      expiresAt,
    });
    return {
      renewed: false,
      expiresAt,
      nextCheckSeconds: nextCheckSeconds(
        dueAtMs(Date.parse(data.createdAt), hardExpiryMs, timing),
        nowMs
      ),
    };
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

  const timing = await renewalTiming(env);

  const replayed = await readMcpTokenRenewal(env.KV, mcpToken);
  if (replayed) {
    return replayRenewal(
      env,
      { workspaceId, mcpToken, replayed, data, active, generation },
      {
        expiresAt,
        timing,
        nowMs,
      }
    );
  }

  const due = dueAtMs(Date.parse(data.createdAt), hardExpiryMs, timing);
  if (nowMs < due) {
    return { renewed: false, expiresAt, nextCheckSeconds: nextCheckSeconds(due, nowMs) };
  }

  const token = generateMcpToken();
  await storeMcpToken(
    env.KV,
    token,
    {
      ...data,
      // The generation the presented workspace token proved (rule 34), not a newer one.
      callbackGeneration: generation,
      createdAt: new Date(nowMs).toISOString(),
      lastRefreshedAt: undefined,
      supersededBy: undefined,
    },
    env,
    // Unused until the session is next idle, which can be after the idle TTL; it lives
    // its whole lifetime until first use (then slides the idle TTL like any token).
    { ttlSeconds: getMcpTokenMaxLifetime(env) }
  );
  try {
    // Rule 49: a deletion or a newer runtime that won meanwhile suppresses the token.
    await assertWorkspaceCallbackIdentityCurrent(env, active, 'mcp_token_renewal');
  } catch (err) {
    await revokeMcpToken(env.KV, token, env).catch(() => {});
    throw err;
  }
  const successorExpiryMs = nowMs + getMcpTokenMaxLifetime(env) * 1000;
  const root = await recordMcpTokenSuccessor(env.KV, mcpToken, token, successorExpiryMs, nowMs);
  await recordMcpTokenRenewal(env.KV, mcpToken, token, successorExpiryMs, nowMs);
  // A revocation that ran between the inspection above and the links just written could
  // not see the successor; it marked the chain first, and it deleted the renewed token.
  if (
    (await isMcpTokenChainRevoked(env.KV, root)) ||
    !(await mcpTokenRecordExists(env.KV, mcpToken))
  ) {
    await revokeMcpToken(env.KV, token, env).catch(() => {});
    return refuseRenewal(workspaceId, mcpToken, 'revoked_during_renewal');
  }
  log.info('mcp_token.renewed', {
    workspaceId,
    projectId: data.projectId,
    agentSessionId: data.agentSessionId ?? null,
    generation,
    tokenFingerprint: await mcpTokenFingerprint(mcpToken),
    previousExpiresAt: expiresAt,
  });
  return {
    renewed: true,
    token,
    expiresAt: new Date(successorExpiryMs).toISOString(),
    previousExpiresAt: expiresAt,
    nextCheckSeconds: nextCheckSeconds(dueAtMs(nowMs, successorExpiryMs, timing), nowMs),
  };
}

/** A repeat after a lost answer gets the successor the first renewal issued. */
async function replayRenewal(
  env: Env,
  request: {
    workspaceId: string;
    mcpToken: string;
    replayed: string;
    data: McpTokenData;
    active: WorkspaceCallbackTokenBinding;
    generation: WorkspaceCallbackTokenBinding['callbackGeneration'];
  },
  context: { expiresAt: string; timing: RenewalTiming; nowMs: number }
): Promise<McpTokenRenewalResult> {
  const { workspaceId, mcpToken, replayed, data, active, generation } = request;
  const successor = await inspectMcpToken(env.KV, replayed, env);
  if (successor.state === 'missing') {
    log.info('mcp_token.renewal_deferred', {
      workspaceId,
      tokenFingerprint: await mcpTokenFingerprint(mcpToken),
      reason: 'successor_missing',
    });
    throw errors.serviceUnavailable('MCP token successor not yet visible; retry');
  }
  if (successor.state !== 'active') {
    return refuseRenewal(workspaceId, mcpToken, `successor_${successor.state}`);
  }
  const successorData = successor.read.data;
  if (!belongsToWorkspace(successorData, active)) {
    return refuseRenewal(workspaceId, mcpToken, 'successor_identity_mismatch');
  }
  if ((successorData.callbackGeneration ?? null) !== generation) {
    return refuseRenewal(workspaceId, mcpToken, 'successor_generation_mismatch');
  }
  const successorExpiryMs = mcpTokenHardExpiryMs(successorData, env);
  if (successorExpiryMs === null) {
    return refuseRenewal(workspaceId, mcpToken, 'successor_invalid_created_at');
  }
  await assertWorkspaceCallbackIdentityCurrent(env, active, 'mcp_token_renewal');
  log.info('mcp_token.renewal_replayed', {
    workspaceId,
    projectId: data.projectId,
    agentSessionId: data.agentSessionId ?? null,
    generation,
  });
  return {
    renewed: true,
    token: replayed,
    expiresAt: new Date(successorExpiryMs).toISOString(),
    previousExpiresAt: context.expiresAt,
    nextCheckSeconds: nextCheckSeconds(
      dueAtMs(Date.parse(successorData.createdAt), successorExpiryMs, context.timing),
      context.nowMs
    ),
  };
}
