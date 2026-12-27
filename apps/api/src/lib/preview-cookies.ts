function cookieName(part: string): string {
  return part
    .slice(0, part.indexOf('='))
    .trim()
    .replace(/^__(?:Secure|Host)-/, '');
}

function isControlPlaneCookie(name: string): boolean {
  return name === 'sam_port_access' || name.startsWith('better-auth.');
}

function isVmAgentSessionCookie(name: string): boolean {
  return name === 'vm_session' || name.startsWith('vm_session_');
}

function dropCookies(headers: Headers, drop: (name: string) => boolean): void {
  const cookie = headers.get('cookie');
  if (!cookie) return;
  const retained = cookie
    .split(';')
    .filter((part) => !drop(cookieName(part)))
    .map((part) => part.trim())
    .filter(Boolean);
  if (retained.length) headers.set('cookie', retained.join('; '));
  else headers.delete('cookie');
}

/** Preview apps must never receive control-plane or VM-agent session cookies. */
function stripPreviewAuthCookies(headers: Headers): void {
  dropCookies(headers, (name) => isControlPlaneCookie(name) || isVmAgentSessionCookie(name));
}

/**
 * Requests to a workspace's VM agent keep the agent's own session cookie (`vm_session_*`, which
 * the agent issues and reads) and lose every control-plane cookie, which the agent never reads.
 */
function stripControlPlaneCookies(headers: Headers): void {
  dropCookies(headers, isControlPlaneCookie);
}

/**
 * Credentials a request to a workspace node keeps. Port requests go to the user's own app and keep
 * their `Authorization` header; preview auth cookies are dropped. Workspace (agent) requests keep
 * only the agent's own session cookie and lose `Authorization`: the Worker authenticates them by
 * session cookie or `?token=` and hands the node a token it minted, while the VM agent would read
 * a forwarded `Authorization: Bearer` before that token
 * (`packages/vm-agent/internal/server/workspace_request_auth.go`).
 */
export function stripNodeRequestCredentials(headers: Headers, targetPort: number | null): void {
  if (targetPort !== null) {
    stripPreviewAuthCookies(headers);
    return;
  }
  stripControlPlaneCookies(headers);
  headers.delete('authorization');
}
