/**
 * Refuses a deploy whose Worker would run a SAM tools request window other than the one the
 * shared reliability storage activation record holds.
 *
 * Migration 0288 publishes that record with `windowSeconds: 60` on every installation, and
 * migration 0197 makes it immutable. `checkMcpRateLimit` (apps/api/src/routes/mcp/_helpers.ts)
 * throws on every SAM tool call when the Worker's window differs from the record's, so a
 * deployment that sets `MCP_RATE_LIMIT_WINDOW_SECONDS` to anything else would answer every
 * call with a 500 from the moment the record exists, and no deploy could change the record.
 * Both deploy paths build the Worker's vars before they apply migrations (the installer
 * engine's `configure-services` phase via `generateApiWorkerEnv`, and self-host's
 * `buildCelldConfig`), so refusing here stops the deploy before the record is written.
 *
 * The effective value is computed with the Worker's own parser, so a value the Worker would
 * ignore (empty, non-numeric, zero) is accepted just as the Worker falls back to its default.
 * It is imported from its dependency-free module: route-helpers pulls in the shared package,
 * which the deploy-script type checks do not build.
 */
import { parsePositiveInt } from '../../packages/worker-core/src/positive-int.js';

export const MCP_RATE_LIMIT_WINDOW_VAR = 'MCP_RATE_LIMIT_WINDOW_SECONDS';

/** The window migration 0288 writes into the activation record. Pinned to the migration's SQL by a test. */
export const ACTIVATION_WINDOW_SECONDS = 60;

export function assertMcpRateWindowMatchesActivation(
  vars: Readonly<Record<string, unknown>> | undefined
): void {
  const raw = vars?.[MCP_RATE_LIMIT_WINDOW_VAR];
  const effective = parsePositiveInt(
    raw === undefined || raw === null ? undefined : String(raw),
    ACTIVATION_WINDOW_SECONDS
  );
  if (effective === ACTIVATION_WINDOW_SECONDS) return;
  throw new Error(
    `${MCP_RATE_LIMIT_WINDOW_VAR}=${effective} differs from the ${ACTIVATION_WINDOW_SECONDS}-second ` +
      'window in the reliability storage activation record (migration 0288), which cannot be ' +
      'changed. Every SAM tool call would fail. Remove the variable (or set it to ' +
      `${ACTIVATION_WINDOW_SECONDS}) and deploy again.`
  );
}
