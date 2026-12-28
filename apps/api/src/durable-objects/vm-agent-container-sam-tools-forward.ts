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
 * The forward goes through this Worker's own loopback binding (`ctx.exports.default`), never a
 * network `fetch('https://api.<BASE_DOMAIN>/mcp')`: SAM's API runs on Worker routes, and a route
 * cannot be the target of a same-zone fetch from a Worker (Cloudflare docs, "Routes > Background").
 * The loopback runs the real request pipeline (middleware, request-scoped D1, a real execution
 * context) without leaving the Worker.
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

/** Forwards one request into this Worker's own fetch handler. */
export type SamToolsLoopbackFetch = (request: Request) => Promise<Response>;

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
 * Why an intercepted call was forwarded or refused. Each refusal names one condition so the
 * Durable Object's log can be aggregated by cause (rule 74).
 */
export type SamToolsOutboundOutcome =
  'forwarded' | 'malformed_address' | 'no_auth_recorded' | 'foreign_session' | 'no_loopback';

export interface SamToolsOutboundResult {
  response: Response;
  outcome: SamToolsOutboundOutcome;
  /** The session id the address named, when it parsed. Not a secret. */
  requestedSessionId: string | null;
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
  loopback: SamToolsLoopbackFetch | null
): Promise<SamToolsOutboundResult> {
  const parsed = parseSamToolsInternalRequest(request.url);
  if (!parsed) {
    return { response: samToolsNotFound(), outcome: 'malformed_address', requestedSessionId: null };
  }
  const refuse = (outcome: SamToolsOutboundOutcome): SamToolsOutboundResult => ({
    response: samToolsNotFound(),
    outcome,
    requestedSessionId: parsed.agentSessionId,
  });

  const auth = await storage.get<SamToolsAuthEntry>(SAM_TOOLS_AUTH_KEY);
  if (!auth) {
    return refuse('no_auth_recorded');
  }
  if (auth.agentSessionId !== parsed.agentSessionId) {
    return refuse('foreign_session');
  }

  if (!loopback) {
    // No loopback binding: fail closed rather than forward anywhere without the real pipeline.
    return refuse('no_loopback');
  }

  // The URL's host routes the loopback request to the API surface; it is never fetched over the
  // network.
  const upstreamUrl = `https://api.${baseDomain}${parsed.upstreamPath}`;
  const headers = new Headers(request.headers);
  // Drop the intercepted host and any client-supplied credential or cookie; attach the real token.
  headers.delete('host');
  headers.delete('cookie');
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
  const forwarded = (response: Response): SamToolsOutboundResult => ({
    response,
    outcome: 'forwarded',
    requestedSessionId: parsed.agentSessionId,
  });
  const response = await loopback(upstream);
  // Never hand a cookie the API might set back into the container.
  if (!response.headers.has('set-cookie')) {
    return forwarded(response);
  }
  const responseHeaders = new Headers(response.headers);
  responseHeaders.delete('set-cookie');
  return forwarded(
    new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    })
  );
}

/**
 * The loopback forwarder for a Durable Object's `ctx.exports`, or null when the runtime gives none
 * (then every intercepted call is refused).
 *
 * `ctx.exports.default` is the loopback binding to this Worker's default `fetch` handler (compat
 * date >= 2025-11-17). The project declares no `Cloudflare.GlobalProps.mainModule`, so the
 * generated `Cloudflare.Exports` type is empty; the value is checked structurally here instead.
 */
export function samToolsLoopbackFrom(exports: unknown): SamToolsLoopbackFetch | null {
  if (typeof exports !== 'object' || exports === null || !('default' in exports)) {
    return null;
  }
  const self: unknown = exports.default;
  if (
    typeof self !== 'object' ||
    self === null ||
    !('fetch' in self) ||
    typeof self.fetch !== 'function'
  ) {
    return null;
  }
  const loopbackFetch = self.fetch as (request: Request) => Promise<Response>;
  return (request) => loopbackFetch.call(self, request);
}

export { SAM_TOOLS_INTERNAL_HOST };
