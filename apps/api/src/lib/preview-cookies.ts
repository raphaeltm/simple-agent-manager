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
export function stripPreviewAuthCookies(headers: Headers): void {
  dropCookies(headers, (name) => isControlPlaneCookie(name) || isVmAgentSessionCookie(name));
}

/**
 * Requests to a workspace's VM agent keep the agent's own session cookie (`vm_session_*`, which
 * the agent issues and reads) and lose every control-plane cookie, which the agent never reads.
 */
export function stripControlPlaneCookies(headers: Headers): void {
  dropCookies(headers, isControlPlaneCookie);
}
