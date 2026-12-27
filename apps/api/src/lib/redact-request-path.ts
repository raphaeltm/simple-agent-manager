/**
 * Request paths that carry a credential as a path segment. Anything that writes a request
 * path into a log line or an error record passes it through `redactRequestPath` first.
 *
 * - `/ai/proxy/:wstoken/...`: the workspace callback token is the route's first segment
 *   (`routes/ai-proxy-passthrough.ts`), because the agent harness can only be given a
 *   base URL, not a header.
 * - `/api/bootstrap/:token`: the one-time bootstrap token (`routes/bootstrap.ts`).
 * - `/api/projects/invite-links/:token[/request]`: a project invite link's secret
 *   (`routes/projects/members.ts`), stored only as a hash.
 *
 * The prefix and the segment after it are matched exactly, so every other path is returned
 * unchanged.
 */
const CREDENTIAL_PATH_PREFIXES = [
  '/ai/proxy/',
  '/api/bootstrap/',
  '/api/projects/invite-links/',
] as const;

export const REDACTED_PATH_SEGMENT = '[REDACTED]';

/**
 * The path the router matches: Hono percent-decodes with `decodeURI` (which leaves `%2F`
 * encoded) before routing, and an empty segment such as `/api/bootstrap//x` must not hide the
 * credential segment from the prefix match.
 */
function routedPath(pathname: string): string {
  let decoded = pathname;
  try {
    decoded = decodeURI(pathname);
  } catch {
    // A malformed escape is not routed as decoded either; match the raw form.
  }
  return decoded.replace(/\/{2,}/g, '/');
}

export function redactRequestPath(pathname: string): string {
  const path = routedPath(pathname);
  for (const prefix of CREDENTIAL_PATH_PREFIXES) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    if (rest.length === 0) return path;
    const slash = rest.indexOf('/');
    const tail = slash === -1 ? '' : rest.slice(slash);
    return `${prefix}${REDACTED_PATH_SEGMENT}${tail}`;
  }
  return pathname;
}
