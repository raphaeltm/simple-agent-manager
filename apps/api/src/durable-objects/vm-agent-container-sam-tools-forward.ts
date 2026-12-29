/**
 * Instant (cf-container) SAM tools outbound forwarding — the trusted side that lives OUTSIDE
 * the container.
 *
 * The coding agent in an Instant chat is given a token-less internal address
 * (`http://sam-tools.internal/s/<agentSessionId>/mcp`, see `services/sam-tools-internal-address.ts`).
 * `@cloudflare/containers` outbound-HTTP interception routes that call to the originating
 * container's Durable Object, which calls `handleSamToolsOutboundForContainer`: it validates
 * the address's client-supplied session id against the sessions SAM recorded for THIS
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
import { log } from '../lib/logger';
import { parseSamToolsInternalRequest } from '../services/sam-tools-internal-address';

/** Durable Object storage key holding the auth of every session the current container runs. */
export const SAM_TOOLS_AUTH_KEY = 'samToolsAuth';

export interface SamToolsAuthEntry {
  /**
   * An agent session SAM started in this container. The outbound handler validates the
   * address's client-supplied session id against these values.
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

/** Storage that can also run a read-then-write as one unit. */
export interface SamToolsAuthTransactionalStorage {
  transaction<T>(closure: (txn: SamToolsAuthStorage) => Promise<T>): Promise<T>;
}

/**
 * The only request headers copied from the container. Everything else is dropped, because the
 * loopback skips Cloudflare's edge: nothing downstream would overwrite a client address,
 * forwarded host or credential the container made up. MCP needs exactly these.
 */
const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'content-type',
  'last-event-id',
  'mcp-protocol-version',
  'mcp-session-id',
] as const;

/**
 * Non-disclosing not-found. Returned identically for "no auth recorded for this container"
 * and "the address names a session this container does not own" (condition 2), so a caller
 * cannot distinguish the two.
 */
function samToolsNotFound(): Response {
  return new Response('Not found', { status: 404 });
}

/**
 * What the coding agent reads when SAM no longer accepts the chat's own token. Mostly that is its
 * hard lifetime: nothing renews an Instant chat's token while it is awake, and a wake issues a new
 * one. SAM refuses it too when the user lost access.
 */
export const SAM_TOOLS_SIGN_IN_ENDED =
  "SAM tools stopped working in this chat: SAM no longer accepts the chat's sign-in. It expires " +
  'when a chat stays awake for a long time, and nothing in the container can renew it. Tell the ' +
  'user to put this chat to sleep and wake it, which gives it a new sign-in. If that does not ' +
  'help, their access to this project may have ended.';

/**
 * Record one session's SAM tools auth beside those of the container's other sessions, replacing
 * an earlier entry for the same session. Called by the control plane before it creates a session.
 */
export async function recordSamToolsAuth(
  storage: SamToolsAuthTransactionalStorage,
  agentSessionId: string,
  token: string
): Promise<void> {
  await storage.transaction(async (txn) => {
    const recorded = (await txn.get<SamToolsAuthEntry[]>(SAM_TOOLS_AUTH_KEY)) ?? [];
    await txn.put(SAM_TOOLS_AUTH_KEY, [
      ...recorded.filter((entry) => entry.agentSessionId !== agentSessionId),
      { agentSessionId, token },
    ] satisfies SamToolsAuthEntry[]);
  });
}

/**
 * Replace everything recorded with the one session a wake restores (or nothing). The previous
 * container is gone and its tokens were retired, so none of its entries may answer again.
 */
export async function resetSamToolsAuth(
  storage: SamToolsAuthStorage,
  restored: SamToolsAuthEntry | null
): Promise<void> {
  await storage.put(SAM_TOOLS_AUTH_KEY, (restored ? [restored] : []) satisfies SamToolsAuthEntry[]);
}

/**
 * Whether SAM already holds a token for a session of the running container outside it. Launch and
 * destroy clear the record, so anything recorded belongs to a container whose agent took the
 * internal address.
 */
export async function hasSamToolsAuth(storage: SamToolsAuthStorage): Promise<boolean> {
  return ((await storage.get<SamToolsAuthEntry[]>(SAM_TOOLS_AUTH_KEY)) ?? []).length > 0;
}

/**
 * Why an intercepted call was forwarded or refused. Each refusal names one condition so the
 * Durable Object's log can be aggregated by cause (rule 74).
 */
export type SamToolsOutboundOutcome =
  | 'forwarded'
  | 'malformed_address'
  | 'no_auth_recorded'
  | 'foreign_session'
  | 'no_loopback'
  | 'forward_failed'
  | 'sign_in_refused';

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
 * Both bodies stream through, so neither a large call nor a large or long-held answer is held in
 * the Durable Object's memory. A forward that throws answers 502 and is never repeated here: the
 * API may already have acted on it.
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

  const recorded = await storage.get<SamToolsAuthEntry[]>(SAM_TOOLS_AUTH_KEY);
  if (!recorded?.length) {
    return refuse('no_auth_recorded');
  }
  const auth = recorded.find((entry) => entry.agentSessionId === parsed.agentSessionId);
  if (!auth) {
    return refuse('foreign_session');
  }

  if (!loopback) {
    // No loopback binding: fail closed rather than forward anywhere without the real pipeline.
    return refuse('no_loopback');
  }

  // The URL's host routes the loopback request to the API surface; it is never fetched over the
  // network.
  const upstreamUrl = `https://api.${baseDomain}${parsed.upstreamPath}`;
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set('authorization', `Bearer ${auth.token}`);

  const method = request.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';

  const upstream = new Request(upstreamUrl, {
    method: request.method,
    headers,
    // Node's fetch, which runs the unit tests, requires `duplex` with a streamed body.
    ...(hasBody && request.body ? { body: request.body, duplex: 'half' } : {}),
    redirect: 'manual',
  });
  const forwarded = (response: Response): SamToolsOutboundResult => ({
    response,
    outcome: 'forwarded',
    requestedSessionId: parsed.agentSessionId,
  });
  let response: Response;
  try {
    response = await loopback(upstream);
  } catch (error) {
    log.error('sam_tools.outbound_forward_failed', {
      requestedSessionId: parsed.agentSessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      response: new Response('SAM tools are unavailable', { status: 502 }),
      outcome: 'forward_failed',
      requestedSessionId: parsed.agentSessionId,
    };
  }
  if (response.status === 401) {
    // The container holds no credential, so a 401 would only send the MCP client looking for a
    // sign-in page, and the reason would never reach the agent. A 403 with the reason does.
    await response.body?.cancel().catch(() => undefined);
    return {
      response: new Response(SAM_TOOLS_SIGN_IN_ENDED, { status: 403 }),
      outcome: 'sign_in_refused',
      requestedSessionId: parsed.agentSessionId,
    };
  }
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
 * On workerd the binding is callable (`ctx.exports.default({ props })`), so its `typeof` is
 * `'function'`, not `'object'`. Only the capability used here is checked (a callable `fetch`),
 * never what kind of value the runtime hands out.
 */
export function samToolsLoopbackFrom(exports: unknown): SamToolsLoopbackFetch | null {
  const self = (exports as { default?: { fetch?: unknown } | null } | null | undefined)?.default;
  if (typeof self?.fetch !== 'function') {
    return null;
  }
  const loopbackFetch = self.fetch as (request: Request) => Promise<Response>;
  return (request) => loopbackFetch.call(self, request);
}
