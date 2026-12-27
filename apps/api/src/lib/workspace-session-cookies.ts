/**
 * Cookie handling for responses the workspace proxy returns from a VM agent or Instant
 * container (`routes/workspace-subdomain-proxy.ts`).
 *
 * The agent's browser session cookies (`vm_session`, `vm_session_<workspaceId>`) belong
 * to the one workspace host that set them. Agents built before this change set them with
 * `Domain=.<BASE_DOMAIN>`, and running servers keep that agent until they are replaced
 * (`.claude/rules/54`). So the Worker rewrites those cookies to host-only on the way out,
 * and expires any copy of the same name a browser still holds for the whole domain.
 */

const COOKIE_PREFIX = /^__(?:Secure|Host)-/;
const EXPIRED = 'Thu, 01 Jan 1970 00:00:00 GMT';

/**
 * True for the VM agent's session cookie names, with or without a `__Secure-`/`__Host-` prefix.
 * Matches the agent's default `COOKIE_NAME` (`vm_session`, see
 * `packages/vm-agent/internal/config/config_load.go`); no deployment overrides it.
 */
export function isVmSessionCookieName(name: string): boolean {
  const bare = name.trim().replace(COOKIE_PREFIX, '');
  return bare === 'vm_session' || bare.startsWith('vm_session_');
}

function cookieName(cookie: string): string {
  const eq = cookie.indexOf('=');
  return (eq === -1 ? cookie : cookie.slice(0, eq)).trim();
}

/** The cookie without its Domain attribute (host-only), and with SameSite=Strict. */
function hostOnly(setCookie: string): string {
  const [pair = '', ...attributes] = setCookie.split(';');
  const kept = attributes
    .map((attribute) => attribute.trim())
    .filter((attribute) => {
      const key = cookieName(attribute).toLowerCase();
      return attribute && key !== 'domain' && key !== 'samesite';
    });
  return [pair.trim(), ...kept, 'SameSite=Strict'].join('; ');
}

/** Expires a domain-wide copy of `name`. `__Host-` cookies can never carry a Domain. */
function domainClear(name: string, baseDomain: string): string | null {
  if (!baseDomain || name.startsWith('__Host-')) return null;
  return `${name}=; Domain=${baseDomain}; Path=/; Expires=${EXPIRED}; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

/**
 * Scope the agent's session cookies on a workspace-host response (not a port host).
 *
 * - Every session `Set-Cookie` from the agent becomes host-only and SameSite=Strict.
 * - For each session cookie name the agent set or the browser sent, a clear for the
 *   domain-wide copy is appended. A browser holding only the host-only cookie ignores it.
 * - Other `Set-Cookie` headers pass through untouched.
 *
 * A response with nothing to change is returned as is. Otherwise status, headers and the
 * accepted WebSocket of a 101 upgrade are carried over.
 */
export function scopeWorkspaceSessionCookies(
  response: Response,
  requestHeaders: Headers,
  baseDomain: string
): Response {
  const setCookies = response.headers.getSetCookie();
  const names = new Set<string>();
  for (const cookie of setCookies) {
    const name = cookieName(cookie);
    if (isVmSessionCookieName(name)) names.add(name);
  }
  for (const part of (requestHeaders.get('cookie') ?? '').split(';')) {
    const name = cookieName(part);
    if (name && isVmSessionCookieName(name)) names.add(name);
  }
  if (names.size === 0) return response;

  const headers = new Headers(response.headers);
  headers.delete('set-cookie');
  for (const cookie of setCookies) {
    headers.append(
      'set-cookie',
      isVmSessionCookieName(cookieName(cookie)) ? hostOnly(cookie) : cookie
    );
  }
  for (const name of names) {
    const clear = domainClear(name, baseDomain);
    if (clear) headers.append('set-cookie', clear);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
    webSocket: response.webSocket,
  });
}

/**
 * Final cookie policy for every proxied workspace response.
 *
 * Port hosts serve the user's own app: every `Set-Cookie` is dropped so an app cannot
 * overwrite `sam_port_access` or plant agent session cookies. Workspace hosts keep the
 * agent's cookies, scoped by `scopeWorkspaceSessionCookies`.
 */
export function applyWorkspaceResponseCookiePolicy(
  response: Response,
  targetPort: number | null,
  requestHeaders: Headers,
  baseDomain: string
): Response {
  if (targetPort === null) {
    return scopeWorkspaceSessionCookies(response, requestHeaders, baseDomain);
  }
  const headers = new Headers(response.headers);
  headers.delete('set-cookie');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
    // Preserve preview WebSockets (including dev-server HMR) through cookie filtering.
    webSocket: response.webSocket,
  });
}
