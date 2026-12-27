/**
 * Move an agent session's SAM MCP token to its workspace's current runtime.
 *
 * A VM restart or rebuild rotates the workspace's credential generation, which retires
 * every MCP token issued to the previous runtime (`mcp-token-lifecycle.ts`). The VM agent
 * keeps each agent session's MCP server list across a restart, so after installing the new
 * runtime's callback token it exchanges each persisted SAM MCP token here.
 *
 * Two proofs are required: the current-generation workspace callback token (which only the
 * new runtime holds) and the retired MCP token. A copy of the old MCP token alone cannot be
 * exchanged. The replacement keeps the old token's context and `createdAt`, so it carries the
 * same tool permissions and the same hard lifetime.
 *
 * The exchange is safe to repeat. Instead of deleting the old token it overwrites the old
 * token's record with a superseded marker naming the replacement (`markMcpTokenSuperseded`),
 * one write to the same key, kept for an admin-set window
 * (`operations.mcpTokenExchangeReplayWindowSeconds`). An exchange repeated with the same old
 * token and the same two proofs, because the first answer was lost, returns the same
 * replacement. A marker grants nothing else: it authorizes no tool call, and the replay
 * requires the token's own workspace and the generation the replacement was issued for.
 *
 * KV is eventually consistent. A repeat served by a location that still sees the old record
 * runs a fresh exchange and mints a second replacement, which overwrites the marker; the
 * first replacement, which nobody received, is never used and idles out. There is no state in
 * which neither the old record nor its marker is visible, so a repeat never reads a 404 that
 * the first exchange caused. A location that sees the marker before the replacement answers
 * 503, which the VM agent retries.
 */
import { DEFAULT_MCP_TOKEN_EXCHANGE_REPLAY_WINDOW_SECONDS } from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { errors } from '../middleware/error';
import {
  assertWorkspaceCallbackIdentityCurrent,
  assertWorkspaceCallbackResourceById,
} from '../routes/workspaces/_helpers';
import { resolveAdminSetting } from './admin-settings-resolution';
import { verifyCallbackToken } from './jwt';
import {
  generateMcpToken,
  inspectMcpToken,
  isMcpTokenChainRevoked,
  markMcpTokenSuperseded,
  type McpTokenData,
  mcpTokenFingerprint,
  mcpTokenHardExpiryMs,
  recordMcpTokenSuccessor,
  revokeMcpToken,
  storeMcpToken,
} from './mcp-token';

/**
 * How many recorded replacements one exchange follows. A repeat for a newer generation than
 * the recorded replacement (a second restart before the repeat arrived) exchanges that
 * replacement in turn. Each hop still needs the current-generation workspace token.
 */
const MAX_SUCCESSOR_HOPS = 2;

type CallbackWorkspace = Awaited<ReturnType<typeof assertWorkspaceCallbackResourceById>>;

async function replayWindowSeconds(env: Env): Promise<number> {
  const value = Number(
    await resolveAdminSetting(env, 'operations.mcpTokenExchangeReplayWindowSeconds')
  );
  return Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_MCP_TOKEN_EXCHANGE_REPLAY_WINDOW_SECONDS;
}

function assertTokenBelongsToWorkspace(data: McpTokenData, workspace: CallbackWorkspace): void {
  if (
    data.workspaceId === workspace.workspaceId &&
    data.userId === workspace.userId &&
    data.projectId === workspace.projectId
  ) {
    return;
  }
  log.warn('mcp_token.rotation_rejected', {
    workspaceId: workspace.workspaceId,
    tokenWorkspaceId: data.workspaceId || null,
    tokenProjectId: data.projectId,
    workspaceProjectId: workspace.projectId,
    reason: 'identity_mismatch',
    action: 'rejected',
  });
  throw errors.forbidden('MCP token does not belong to this workspace');
}

async function refuseExchange(
  workspaceId: string,
  presented: string,
  reason: string,
  hops: number
): Promise<never> {
  log.info('mcp_token.rotation_refused', {
    workspaceId,
    tokenFingerprint: await mcpTokenFingerprint(presented),
    reason,
    hops,
    action: 'rejected',
  });
  throw errors.notFound('MCP token');
}

/**
 * A recorded replacement that this KV location cannot see yet. The replacement is written
 * before the marker, but KV replicates each key on its own, so a location can see the marker
 * first. Answer as retryable rather than final; if the replacement was really revoked, the
 * caller's bounded retries end the same way.
 */
async function deferMissingSuccessor(
  workspaceId: string,
  marked: string,
  hops: number
): Promise<never> {
  log.info('mcp_token.rotation_deferred', {
    workspaceId,
    tokenFingerprint: await mcpTokenFingerprint(marked),
    reason: 'successor_missing',
    hops,
  });
  throw errors.serviceUnavailable('MCP token replacement not yet visible; retry');
}

export async function rotateWorkspaceMcpToken(
  env: Env,
  input: { workspaceId: string; workspaceToken: string; mcpToken: string }
): Promise<{ token: string }> {
  const { workspaceId } = input;
  const payload = await verifyCallbackToken(input.workspaceToken, env, {
    expectedScope: 'workspace',
  });
  if (payload.scope !== 'workspace' || payload.workspace !== workspaceId) {
    throw errors.forbidden('Callback token does not match workspace');
  }
  const workspace = await assertWorkspaceCallbackResourceById(
    env,
    workspaceId,
    'mcp_token_rotation'
  );
  // The verifier compared against an earlier read; a runtime replaced since then must not
  // receive a token for the newer generation.
  if (workspace.callbackGeneration !== payload.callbackGeneration) {
    throw errors.gone('Workspace callback identity changed; callback resource is gone');
  }
  const generation = workspace.callbackGeneration;

  let presented = input.mcpToken;
  for (let hops = 0; hops <= MAX_SUCCESSOR_HOPS; hops++) {
    const inspection = await inspectMcpToken(env.KV, presented, env);

    if (inspection.state === 'superseded') {
      assertTokenBelongsToWorkspace(inspection.data, workspace);
      const { successorToken, successorCallbackGeneration } = inspection.supersession;
      if (successorCallbackGeneration !== generation) {
        // Replaced for a generation that has itself been retired since: exchange the
        // replacement for the current one.
        presented = successorToken;
        continue;
      }
      const successor = await inspectMcpToken(env.KV, successorToken, env);
      if (successor.state === 'missing') {
        return deferMissingSuccessor(workspaceId, presented, hops);
      }
      if (successor.state !== 'active') {
        return refuseExchange(workspaceId, presented, `successor_${successor.state}`, hops);
      }
      assertTokenBelongsToWorkspace(successor.read.data, workspace);
      if ((successor.read.data.callbackGeneration ?? null) !== generation) {
        return refuseExchange(workspaceId, presented, 'successor_generation_mismatch', hops);
      }
      // Same re-check as a fresh exchange: a deletion or a newer runtime since the first read
      // must not receive the replacement.
      await assertWorkspaceCallbackIdentityCurrent(env, workspace, 'mcp_token_rotation');
      log.info('mcp_token.rotation_replayed', {
        workspaceId,
        projectId: successor.read.data.projectId,
        agentSessionId: successor.read.data.agentSessionId ?? null,
        generation,
        supersededAt: inspection.supersession.supersededAt,
        hops,
      });
      return { token: successorToken };
    }

    if (inspection.state === 'missing' && hops > 0) {
      // Reached through a recorded replacement, so it was issued: not yet visible here.
      return deferMissingSuccessor(workspaceId, presented, hops);
    }
    if (inspection.state !== 'active') {
      return refuseExchange(workspaceId, presented, inspection.state, hops);
    }

    const data = inspection.read.data;
    assertTokenBelongsToWorkspace(data, workspace);
    if ((data.callbackGeneration ?? null) === generation) {
      // Already current. Only the token the caller presented may be refreshed here; a token
      // reached through a recorded replacement is returned as it is.
      if (hops === 0) await inspection.read.refreshIfDue();
      return { token: presented };
    }

    // Resolved before minting, so a settings failure cannot leave an unreturned token behind.
    const windowSeconds = await replayWindowSeconds(env);
    const token = generateMcpToken();
    await storeMcpToken(
      env.KV,
      token,
      {
        ...data,
        callbackGeneration: generation,
        lastRefreshedAt: undefined,
        supersededBy: undefined,
        // A renewal recorded on the old token belongs to the old generation.
      },
      env
    );
    try {
      // Rule 49: a deletion or another replacement that won meanwhile suppresses the token.
      await assertWorkspaceCallbackIdentityCurrent(env, workspace, 'mcp_token_rotation');
    } catch (err) {
      await revokeMcpToken(env.KV, token, env).catch(() => {});
      throw err;
    }
    // Before the marker, so revoking the old token always reaches the replacement, even
    // after the marker's replay window. The replacement keeps the old token's lifetime.
    const root = await recordMcpTokenSuccessor(
      env.KV,
      presented,
      token,
      mcpTokenHardExpiryMs(data, env)
    );
    await markMcpTokenSuperseded(
      env.KV,
      presented,
      data,
      {
        successorToken: token,
        successorCallbackGeneration: generation,
        supersededAt: new Date().toISOString(),
      },
      windowSeconds
    );
    // A revocation that listed the chain before the link above could not see the
    // replacement; it marked the chain first (`revokeMcpToken`).
    if (await isMcpTokenChainRevoked(env.KV, root)) {
      await revokeMcpToken(env.KV, token, env).catch(() => {});
      return refuseExchange(workspaceId, presented, 'revoked_during_exchange', hops);
    }
    log.info('mcp_token.rotated', {
      workspaceId,
      projectId: data.projectId,
      agentSessionId: data.agentSessionId ?? null,
      fromGeneration: data.callbackGeneration ?? null,
      toGeneration: generation,
      hops,
    });
    return { token };
  }
  return refuseExchange(workspaceId, presented, 'too_many_successors', MAX_SUCCESSOR_HOPS);
}
