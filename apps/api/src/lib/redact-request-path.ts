/**
 * Request paths that carry a credential as a path segment. Anything that writes a request
 * path into a log line or an error record passes it through `redactRequestPath` first.
 *
 * - `/ai/proxy/:wstoken/...`: the workspace callback token is the route's first segment
 *   (`routes/ai-proxy-passthrough.ts`), because the agent harness can only be given a
 *   base URL, not a header.
 * - `/api/bootstrap/:token`: the one-time bootstrap token (`routes/bootstrap.ts`).
 *
 * The prefix and the segment after it are matched exactly, so every other path is returned
 * unchanged.
 */
const CREDENTIAL_PATH_PREFIXES = ['/ai/proxy/', '/api/bootstrap/'] as const;

export const REDACTED_PATH_SEGMENT = '[REDACTED]';

export function redactRequestPath(pathname: string): string {
  for (const prefix of CREDENTIAL_PATH_PREFIXES) {
    if (!pathname.startsWith(prefix)) continue;
    const rest = pathname.slice(prefix.length);
    if (rest.length === 0) return pathname;
    const slash = rest.indexOf('/');
    const tail = slash === -1 ? '' : rest.slice(slash);
    return `${prefix}${REDACTED_PATH_SEGMENT}${tail}`;
  }
  return pathname;
}
