/**
 * Parse a query parameter as a positive integer, returning a fallback on failure.
 *
 * This module imports nothing, so code outside the Worker build (the deploy scripts'
 * `scripts/deploy/mcp-rate-window-guard.ts`) can use the Worker's own parser without the
 * built shared package. Keep it dependency-free.
 */
export function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}
