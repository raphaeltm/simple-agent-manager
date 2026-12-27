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

const PERCENT_ESCAPE_RUN = /(?:%[0-9A-Fa-f]{2})+/g;

/**
 * The path the router matches. Hono decodes each run of percent escapes with `decodeURI`
 * (which leaves `%2F` encoded) and keeps a run it cannot decode as it is, so one malformed
 * escape does not stop the rest of the path from being decoded. An empty segment such as
 * `/api/bootstrap//x` must not hide the credential segment from the prefix match either.
 */
function routedPath(pathname: string): string {
  const decoded = pathname.replace(PERCENT_ESCAPE_RUN, (run) => {
    try {
      return decodeURI(run);
    } catch {
      return run;
    }
  });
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
