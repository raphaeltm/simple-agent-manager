/**
 * POST /api/workspaces/:id/mcp-token/renew — VM agent callback.
 *
 * The VM agent asks here, per agent session, whether the session's SAM MCP token is close
 * enough to its hard lifetime to renew, and receives the successor when it is
 * (packages/vm-agent/internal/server/workspace_mcp_token_renewal.go). Auth is callback
 * JWTs, never a session cookie (.claude/rules/34): the workspace's current token in
 * `Authorization`, and the hosting node's id and node token in the JSON body next to the
 * MCP token. See `services/mcp-token-renewal.ts`.
 *
 * `workspacesRoutes` applies no session middleware, so this callback route is safe to
 * mount there next to the other workspace callbacks.
 */
import { Hono } from 'hono';
import * as v from 'valibot';

import type { Env } from '../../env';
import { extractBearerToken } from '../../lib/auth-helpers';
import { errors } from '../../middleware/error';
import { RateLimitError } from '../../middleware/rate-limit';
import { renewWorkspaceMcpToken } from '../../services/mcp-token-renewal';

const MAX_NODE_ID_LENGTH = 128;
const MAX_NODE_TOKEN_LENGTH = 16 * 1024;
/** Generated MCP tokens are 43 characters; the bound only stops oversized bodies. */
const MAX_MCP_TOKEN_LENGTH = 1024;

const RenewalRequestSchema = v.object({
  mcpToken: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_MCP_TOKEN_LENGTH)),
  nodeId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(MAX_NODE_ID_LENGTH)),
  nodeToken: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_NODE_TOKEN_LENGTH)),
  /** Set by an own machine's broker that checked the workspace's protection (broker.go). */
  slotSecretShielded: v.optional(v.boolean()),
});

const mcpTokenRenewalRoutes = new Hono<{ Bindings: Env }>();

mcpTokenRenewalRoutes.post('/:id/mcp-token/renew', async (c) => {
  // A success response carries a credential; no intermediary may store any response.
  // Set first so error responses from the global handler carry it too.
  c.header('Cache-Control', 'no-store');
  const workspaceToken = extractBearerToken(c.req.header('Authorization'));

  // The body carries credentials, so validation failures must never echo it back.
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw errors.badRequest('Invalid MCP token renewal request');
  }
  const parsed = v.safeParse(RenewalRequestSchema, raw);
  if (!parsed.success) {
    throw errors.badRequest('Invalid MCP token renewal request');
  }

  try {
    return c.json(
      await renewWorkspaceMcpToken(c.env, {
        workspaceId: c.req.param('id'),
        workspaceToken,
        nodeId: parsed.output.nodeId,
        nodeToken: parsed.output.nodeToken,
        mcpToken: parsed.output.mcpToken,
        slotSecretShielded: parsed.output.slotSecretShielded === true,
      })
    );
  } catch (err) {
    if (err instanceof RateLimitError) {
      c.header('Retry-After', Math.max(1, err.retryAfter).toString());
    }
    throw err;
  }
});

export { mcpTokenRenewalRoutes };
