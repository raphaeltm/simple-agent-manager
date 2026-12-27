/**
 * Redirect guard for responses the workspace proxy receives from a VM agent or Instant container
 * (`routes/workspace-subdomain-proxy.ts`).
 */

/** Node control redirects fail; application redirects may pass without the injected SAM JWT.
 * This Worker check also protects requests to older, still-running VM/Instant agents.
 */
export function refuseNodeRedirect(
  response: Response,
  targetPort: number | null,
  upstream: URL
): Response | null {
  // Cache revalidation cannot trigger a follow and must preserve its response headers.
  if (response.status === 304 || response.status < 300 || response.status >= 400) return null;
  const location = response.headers.get('location') ?? '';
  const token = upstream.searchParams.get('token');
  if (targetPort !== null && !(token && location.includes(token))) return null;
  void response.body?.cancel().catch(() => undefined);
  return Response.json(
    { error: 'NODE_REDIRECT_REFUSED', message: 'Node returned a redirect' },
    { status: 502 }
  );
}
