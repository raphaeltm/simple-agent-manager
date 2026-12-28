/**
 * Instant (cf-container) SAM tools outbound forwarding — the trusted side that lives OUTSIDE
 * the container.
 *
 * The coding agent in an Instant chat is given a token-less internal address
 * (`http://sam-tools.internal/s/<agentSessionId>/mcp`, see `services/sam-tools-internal-address.ts`).
 * `@cloudflare/containers` outbound-HTTP interception routes that call to the originating
 * container's Durable Object, which calls `handleSamToolsOutboundForContainer`: it validates
 * the address's client-supplied session id against the session SAM recorded for THIS
 * container, attaches the real SAM tools token (which never enters the container), and
 * forwards to the real control-plane MCP surface.
 *
 * This module is pure (no import of the Durable Object class) so the Durable Object can import
 * it without a cycle and it can be unit-tested with a fake storage and fetch.
 */
import {
  parseSamToolsInternalRequest,
  SAM_TOOLS_INTERNAL_HOST,
} from '../services/sam-tools-internal-address';

/** Durable Object storage key holding the current container's SAM tools auth. */
export const SAM_TOOLS_AUTH_KEY = 'samToolsAuth';

export interface SamToolsAuthEntry {
  /**
   * The agent session id SAM provisioned this container for. The outbound handler validates
   * the address's client-supplied session id against this value — the "props SAM set".
   */
  agentSessionId: string;
  /** The real SAM tools MCP bearer token. Held only here, outside the container. */
  token: string;
}

/** Narrow structural view of the subset of `DurableObjectStorage` this module uses. */
export interface SamToolsAuthStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}

/**
 * Non-disclosing not-found. Returned identically for "no auth recorded for this container"
 * and "the address names a session this container does not own" (condition 2), so a caller
 * cannot distinguish the two.
 */
function samToolsNotFound(): Response {
  return new Response('Not found', { status: 404 });
}

/**
 * Record (or replace) the SAM tools auth for this container. Called by the control plane at
 * initial create and by the Durable Object itself on wake, whenever a fresh token is minted.
 */
export async function recordSamToolsAuth(
  storage: SamToolsAuthStorage,
  agentSessionId: string,
  token: string
): Promise<void> {
  await storage.put(SAM_TOOLS_AUTH_KEY, { agentSessionId, token } satisfies SamToolsAuthEntry);
}

/**
 * Validate an intercepted SAM tools request and forward it to the real MCP surface with the
 * token attached. Returns a non-disclosing 404 when the address is malformed, no auth is
 * recorded, or the address names a session this container does not own — never a pass-through,
 * so the agent fails closed rather than ever reaching a server with no token.
 *
 * The request body (a small JSON-RPC envelope) is buffered; the response (which may be large
 * or long-held) streams straight back through `fetch`.
 */
export async function handleSamToolsOutboundForContainer(
  request: Request,
  storage: SamToolsAuthStorage,
  baseDomain: string,
  // eslint-disable-next-line sam/no-unguarded-outbound-fetch -- forwards to SAM's own control-plane MCP host (api.<BASE_DOMAIN>, code-fixed); the upstream path is validated to /mcp[...] by parseSamToolsInternalRequest
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const parsed = parseSamToolsInternalRequest(request.url);
  if (!parsed) {
    return samToolsNotFound();
  }

  const auth = await storage.get<SamToolsAuthEntry>(SAM_TOOLS_AUTH_KEY);
  if (!auth || auth.agentSessionId !== parsed.agentSessionId) {
    return samToolsNotFound();
  }

  const upstreamUrl = `https://api.${baseDomain}${parsed.upstreamPath}`;
  const headers = new Headers(request.headers);
  // Drop the intercepted host and any client-supplied credential; attach the real token.
  headers.delete('host');
  headers.set('authorization', `Bearer ${auth.token}`);

  const method = request.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const body = hasBody ? await request.arrayBuffer() : undefined;

  const upstream = new Request(upstreamUrl, {
    method: request.method,
    headers,
    body,
    redirect: 'manual',
  });
  return fetchImpl(upstream);
}

export { SAM_TOOLS_INTERNAL_HOST };
