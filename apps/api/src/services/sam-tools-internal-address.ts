/**
 * The token-less internal address the coding agent in a Cloudflare Instant (cf-container)
 * chat uses to reach SAM's own MCP tools.
 *
 * An Instant chat runs the standalone vm-agent and the coding agent as the SAME OS user in
 * one container, so — unlike a rented VM or an own Linux machine — there is no second
 * trusted process INSIDE the container that could hold the chat's SAM tools token. The
 * trusted side therefore lives OUTSIDE the container: the coding agent is given this
 * internal address with no token, and a `@cloudflare/containers` outbound-HTTP interception
 * handler (running in the Worker/Durable Object, outside the container) adds the token to
 * every request. See `durable-objects/vm-agent-container-sam-tools.ts`.
 *
 * `sam-tools.internal` is a reserved name that resolves nowhere in DNS: it only ever
 * reaches the control plane through the per-host outbound interception registered on
 * `VmAgentContainer`. If interception is not registered the name fails to resolve, so the
 * agent fails closed (it never reaches a real server with no token).
 *
 * The exact host string is shared with the vm-agent, which must allow plain `http://` for
 * THIS ONE EXACT host (not a pattern or suffix) and only when it advertises the matching
 * capability. Cross-reference (keep in sync):
 *   packages/vm-agent/internal/acp/session_host_sam_tools.go  (SamMcpEntry internal-host predicate)
 *   packages/vm-agent/internal/server/mcp_servers.go          (normalizeMcpServers host allow)
 */

/** The one exact host the Instant internal SAM tools address uses. Not a pattern or suffix. */
export const SAM_TOOLS_INTERNAL_HOST = 'sam-tools.internal';

/**
 * The non-secret placeholder token delivered in the Instant SAM tools entry. It reuses the
 * merged `sam-slot-stand-in.` prefix. The vm-agent recognises an Instant entry by BOTH its host and
 * this prefix, and only then strips the value before the coding agent sees the entry and never
 * presents it for renewal: do not change the prefix here alone. Cross-reference:
 *   packages/vm-agent/internal/acp/session_host_sam_tools.go (SamMcpEntryIsInternalHost).
 */
export const SAM_TOOLS_INTERNAL_STANDIN_TOKEN = 'sam-slot-stand-in.internal';

/**
 * The agent-capability flag name the vm-agent advertises when it can treat the internal
 * `http://sam-tools.internal` host as a local SAM tools entry. The control plane emits the
 * internal address only for a container whose agent advertises this. Cross-reference:
 *   packages/vm-agent/internal/server/agent_session_controls.go (agentCapabilities()).
 */
export const SAM_TOOLS_LOCAL_ADDRESS_CAPABILITY = 'samToolsLocalAddress';

/** `http://sam-tools.internal` — the origin the outbound interception is registered for. */
export const SAM_TOOLS_INTERNAL_ORIGIN = `http://${SAM_TOOLS_INTERNAL_HOST}`;

/**
 * The agent-facing MCP entry URL (and `SAM_MCP_URL`) for an Instant chat.
 *
 * The agent POSTs JSON-RPC to this URL, and builds webhook-claim redemptions as
 * `${url}/webhook-claims/<claimId>` (see `SamToolsURLEnvVar` in the vm-agent). The
 * `agentSessionId` segment is the CLIENT-SUPPLIED identity the outbound handler validates
 * against the sessions its own container owns before attaching a token.
 */
export function buildSamToolsInternalMcpUrl(agentSessionId: string): string {
  return `${SAM_TOOLS_INTERNAL_ORIGIN}/s/${encodeURIComponent(agentSessionId)}/mcp`;
}

export interface ParsedSamToolsInternalRequest {
  /** The client-supplied agent session id from the `/s/<id>/...` prefix. Must still be validated against the container's own sessions. */
  agentSessionId: string;
  /**
   * The path (with any query string) to forward to the real control-plane MCP surface,
   * i.e. everything after the `/s/<id>` prefix. For a JSON-RPC call this is `/mcp`; for a
   * webhook claim it is `/mcp/webhook-claims/<claimId>`. Always begins with `/mcp`.
   */
  upstreamPath: string;
}

const SAM_TOOLS_INTERNAL_PATH = /^\/s\/([^/]+)(\/mcp(?:\/.*)?)$/;

/**
 * Parses an intercepted request's URL into the agent session id and the upstream path to
 * forward. Returns `null` for any shape that is not a well-formed Instant SAM tools address
 * — the caller MUST treat `null` as a non-disclosing not-found, never as a pass-through.
 *
 * Only `/s/<id>/mcp` and `/s/<id>/mcp/...` are accepted, so a crafted request cannot reach
 * an arbitrary control-plane path through the interception.
 */
export function parseSamToolsInternalRequest(rawUrl: string): ParsedSamToolsInternalRequest | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.hostname !== SAM_TOOLS_INTERNAL_HOST) {
    return null;
  }
  const match = SAM_TOOLS_INTERNAL_PATH.exec(url.pathname);
  const rawSessionId = match?.[1];
  const matchedUpstreamPath = match?.[2];
  if (!rawSessionId || !matchedUpstreamPath) {
    return null;
  }
  let agentSessionId: string;
  try {
    agentSessionId = decodeURIComponent(rawSessionId).trim();
  } catch {
    return null;
  }
  if (!agentSessionId) {
    return null;
  }
  return { agentSessionId, upstreamPath: `${matchedUpstreamPath}${url.search}` };
}

/**
 * Whether a `holdsSamToolsAuth` call failed because the Durable Object's class has no such method:
 * it runs a Worker version from before the internal address. The runtime gives this error no code,
 * only text naming the method (`tests/workers/sam-tools-loopback-workerd.test.ts` holds it to the
 * real runtime's text).
 */
export function isMissingSamToolsRecordMethod(error: unknown): boolean {
  return error instanceof Error && /does not implement .*"holdsSamToolsAuth"/.test(error.message);
}
