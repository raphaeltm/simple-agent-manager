/**
 * Keep only this login's signed cookie in process memory. Verification reuses the original
 * cookie, not the jar cleared by sign-out, so a deleted browser cookie cannot fake revocation.
 * `request` must refuse redirects, bound each request, and never print request/response data.
 */
export function sessionCleanup(apiUrl, setCookie, request) {
  const cookie = setCookie.match(
    /(?:^|[,\s])((?:__Secure-)?better-auth\.session_token=[^;\s,]+)/
  )?.[1];
  if (!cookie) throw new Error('Smoke login did not return a session cookie; cleanup unavailable');
  const api = new URL(apiUrl).origin;
  return async () => {
    const failures = [];
    try {
      const response = await request(`${api}/api/auth/sign-out`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: api, 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!response.ok) failures.push(`sign-out HTTP ${response.status}`);
    } catch {
      failures.push('sign-out request failed');
    }
    try {
      const response = await request(
        `${api}/api/auth/get-session?disableCookieCache=true&disableRefresh=true`,
        { headers: { Cookie: cookie } }
      );
      if (!response.ok) failures.push(`session verification HTTP ${response.status}`);
      else if ((await response.json()) !== null) failures.push('server session still present');
    } catch {
      failures.push('session verification failed');
    }
    if (failures.length) throw new Error(`Smoke session cleanup failed: ${failures.join('; ')}`);
  };
}
