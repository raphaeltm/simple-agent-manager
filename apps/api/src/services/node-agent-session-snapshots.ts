import type { Env } from '../env';
import { parsePositiveInt } from '../lib/route-helpers';
import { maybeJsonRecord } from '../lib/runtime-validation';
import {
  getNodeAgentBackgroundRequestTimeoutMs,
  type GuardedNodeAgentMutationOptions,
  NodeAgentHttpError,
  nodeAgentRequest,
} from './node-agent';
import {
  assertSessionRuntimeContractCapability,
  type SessionRuntimeContract,
} from './session-runtime-contract';
import { mintWorkspaceCallbackTokenForNodeDelivery } from './workspace-callback-token-binding';

export const DEFAULT_SESSION_SNAPSHOT_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

interface SessionSnapshotRequest {
  runtimeContract?: SessionRuntimeContract;
  chatSessionId: string;
  runtime: string;
  agentType?: string;
  background?: boolean;
  /**
   * What the capture is for. It labels the VM agent's step trace ("checkpoint" vs "sleep") so
   * operators can tell a failed sleep from a failed idle checkpoint. Agents older than
   * 2026-12-10 ignore it and label every capture "sleep".
   */
  purpose?: 'sleep' | 'checkpoint';
  /** Trusted startup-failure sleep intent: a missing ACP context is expected. */
  freshHarnessExpected?: boolean;
  /**
   * Fresh workspace-scoped callback token the agent stores before capturing (VM agents
   * accept it on hibernate since 2026-07-11). Without it, a workspace awake longer than
   * CALLBACK_TOKEN_EXPIRY_MS fails every snapshot callback with 401.
   */
  workspaceCallbackToken?: string;
}

export function getSessionSnapshotRequestTimeoutMs(env: Env): number {
  return parsePositiveInt(
    env.SESSION_SNAPSHOT_REQUEST_TIMEOUT_MS,
    DEFAULT_SESSION_SNAPSHOT_REQUEST_TIMEOUT_MS
  );
}

function requestSessionSnapshot(
  action: 'hibernate' | 'restore',
  nodeId: string,
  workspaceId: string,
  sessionId: string,
  env: Env,
  userId: string,
  input: SessionSnapshotRequest,
  options?: GuardedNodeAgentMutationOptions
): Promise<unknown> {
  return nodeAgentRequest(
    nodeId,
    env,
    `/workspaces/${workspaceId}/agent-sessions/${sessionId}/${action}`,
    {
      method: 'POST',
      userId,
      workspaceId,
      sourceTaskGuard: options?.sourceTaskGuard,
      beforeExternalMutation: options?.beforeExternalMutation,
      requestTimeoutMs: input.background
        ? getNodeAgentBackgroundRequestTimeoutMs(env)
        : getSessionSnapshotRequestTimeoutMs(env),
      // A save the machine never answered is reported by name; own-machine Stop turns it into
      // "could not reach your machine" (`own-machine-workspace-stop.ts`). Restore is unchanged.
      namesTransportFailure: action === 'hibernate',
      body: JSON.stringify(input),
    }
  );
}

/**
 * Lets repeats of one hibernate request, for one workspace and node, share the workspace
 * token minted for the first. The agent installs the token with the request it accepts (an
 * older agent also with one it does not), so a caller that repeats the request until the agent accepts
 * it passes the same object every time instead of signing a new token on every poll.
 */
export interface HibernateCallbackTokenDelivery {
  minted?: Promise<string | null>;
}

export async function hibernateAgentSessionOnNode(
  nodeId: string,
  workspaceId: string,
  sessionId: string,
  env: Env,
  userId: string,
  input: SessionSnapshotRequest,
  delivery: HibernateCallbackTokenDelivery = {}
): Promise<unknown> {
  // The capture's prepare/progress/complete/failure callbacks authenticate with the
  // workspace token the agent holds. Deliver a fresh one over this node-management
  // request, exactly as create/restore do, so a long-awake workspace can still sleep.
  delivery.minted ??= mintWorkspaceCallbackTokenForNodeDelivery(env, { workspaceId, nodeId });
  const workspaceCallbackToken = await delivery.minted;
  return requestSessionSnapshot('hibernate', nodeId, workspaceId, sessionId, env, userId, {
    ...input,
    ...(workspaceCallbackToken ? { workspaceCallbackToken } : {}),
  });
}

export async function restoreAgentSessionOnNode(
  nodeId: string,
  workspaceId: string,
  sessionId: string,
  env: Env,
  userId: string,
  input: SessionSnapshotRequest,
  options?: GuardedNodeAgentMutationOptions
): Promise<unknown> {
  if (input.runtimeContract) {
    const capabilities = await nodeAgentRequest(
      nodeId,
      env,
      `/workspaces/${workspaceId}/agent-capabilities`,
      {
        method: 'GET',
        userId,
        workspaceId,
        sourceTaskGuard: options?.sourceTaskGuard,
        recoverContainerOnTimeout: false,
        noWakeContainer: true,
        requestTimeoutMs: getSessionSnapshotRequestTimeoutMs(env),
      }
    );
    assertSessionRuntimeContractCapability(capabilities);
  }
  return requestSessionSnapshot(
    'restore',
    nodeId,
    workspaceId,
    sessionId,
    env,
    userId,
    input,
    options
  ).catch((error: unknown) => {
    if (error instanceof NodeAgentHttpError && error.statusCode === 503) {
      let response: Record<string, unknown> | null = null;
      try {
        response = maybeJsonRecord(JSON.parse(error.responseBody));
      } catch {
        /* not this contract */
      }
      if (
        response?.status === 'temporary_failure' &&
        response.reason === 'agent_credential_unavailable'
      ) {
        // The agent already exhausted its bounded retries and caches this result.
        // Retrying this same VM cannot improve it. End this wake attempt so failTask
        // re-sleeps its saved conversation; a later wake gets a fresh replacement.
        throw Object.assign(
          new Error(
            'Agent credential lookup is temporarily unavailable; wake retry budget exhausted'
          ),
          {
            name: 'SnapshotRestoreAttemptExhaustedError',
            permanent: true,
          }
        );
      }
    }
    throw error;
  });
}
