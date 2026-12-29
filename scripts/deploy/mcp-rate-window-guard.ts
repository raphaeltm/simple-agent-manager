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
  const effective = parsePositiveInt(
    workerVarText(vars?.[MCP_RATE_LIMIT_WINDOW_VAR]),
    ACTIVATION_WINDOW_SECONDS
  );
  if (effective === ACTIVATION_WINDOW_SECONDS) return;
  // A Worker already running this window also fails every call once migration 0288 writes the
  // record, until the new Worker is published: both deploy paths migrate before they publish
  // (installer-engine.ts `migrations` before `publish-application`; self-host deploy.ts). The
  // refusal therefore names the order that never exposes it.
  throw new Error(
    `${MCP_RATE_LIMIT_WINDOW_VAR}=${effective} differs from the ${ACTIVATION_WINDOW_SECONDS}-second ` +
      'window that migration 0288 writes into the reliability storage activation record, which ' +
      'cannot be changed afterwards. Every SAM tool call would fail. Remove the variable (or set ' +
      `it to ${ACTIVATION_WINDOW_SECONDS}). If the Worker running now uses ${effective} seconds, ` +
      'first redeploy the version you run now with that change, then deploy this update: a Worker ' +
      'still running another window refuses every SAM tool call from the moment the migration ' +
      'applies until the new Worker is published.'
  );
}

/**
 * The text a Worker plain-text binding would carry for a var value. Wrangler writes scalar
 * `[vars]` values as their text; a structured value is not a plain-text binding the Worker's
 * parser reads, so it is refused rather than turned into "[object Object]".
 */
function workerVarText(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint') {
    return String(raw);
  }
  throw new Error(
    `${MCP_RATE_LIMIT_WINDOW_VAR} must be a number of seconds, not a structured value. Remove the ` +
      'variable (the Worker then uses ' +
      `${ACTIVATION_WINDOW_SECONDS}) and deploy again.`
  );
}
