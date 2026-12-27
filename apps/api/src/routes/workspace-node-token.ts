/**
 * The token the Worker forwards to a workspace's VM agent (or Instant container) with a
 * browser request. Used by `workspace-subdomain-proxy.ts` for both runtimes.
 *
 * Delivery stays the `?token=` query parameter: deployed VM agents read a WebSocket's token
 * only from the query (`packages/vm-agent/internal/server/workspace_websocket_auth.go`), and
 * agents are never updated in place (rule 54).
 */
import type { Env } from '../env';
import { log, serializeError } from '../lib/logger';
import {
  signWorkspaceConnectionToken,
  signWorkspaceConnectionTokenForNode,
  verifyWorkspaceConnectionToken,
  type WorkspaceConnectionTokenPayload,
} from '../services/jwt';

const PORT_PROXY_SUBJECT = 'port-proxy';

/**
 * Replace the browser's `token` query parameter on `upstream` with the one the node gets.
 *
 * - Port requests (`ws-{id}--{port}`): `port_token` is removed and a `port-proxy` token is
 *   minted, because a preview browser holds no workspace token.
 * - Workspace requests: the browser's token is never passed through. A token the Worker
 *   verified for this workspace (or, when the browser signed in with a session, one that
 *   verifies for this workspace and that user) is re-signed without its control-plane
 *   session claim. Anything else is dropped; the agent would have refused it.
 *
 * Returns false when signing fails, so the caller can answer 500.
 */
export async function setNodeConnectionToken(
  env: Env,
  upstream: URL,
  input: {
    workspaceId: string;
    targetPort: number | null;
    userId: string;
    verifiedToken: WorkspaceConnectionTokenPayload | null;
  }
): Promise<boolean> {
  const browserToken = upstream.searchParams.get('token');
  upstream.searchParams.delete('token');
  try {
    if (input.targetPort !== null) {
      upstream.searchParams.delete('port_token');
      const { token } = await signWorkspaceConnectionToken(
        PORT_PROXY_SUBJECT,
        input.workspaceId,
        env
      );
      upstream.searchParams.set('token', token);
      return true;
    }
    const payload =
      input.verifiedToken ??
      (browserToken
        ? await sessionUserToken(env, browserToken, input.workspaceId, input.userId)
        : null);
    if (payload) {
      upstream.searchParams.set('token', await signWorkspaceConnectionTokenForNode(payload, env));
    }
    return true;
  } catch (err) {
    log.error('ws_proxy_node_token_error', {
      workspaceId: input.workspaceId,
      targetPort: input.targetPort,
      ...serializeError(err),
    });
    return false;
  }
}

/** A browser token sent alongside a session sign-in: forwarded only if it is that user's. */
async function sessionUserToken(
  env: Env,
  token: string,
  workspaceId: string,
  userId: string
): Promise<WorkspaceConnectionTokenPayload | null> {
  try {
    const payload = await verifyWorkspaceConnectionToken(token, env);
    if (payload.workspace !== workspaceId) return null;
    if (payload.subject === PORT_PROXY_SUBJECT || payload.subject !== userId) return null;
    return payload;
  } catch {
    return null;
  }
}
