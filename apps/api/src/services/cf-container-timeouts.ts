import { getTimeoutMs } from './fetch-timeout';

export const DEFAULT_CF_CONTAINER_SLEEP_AFTER = '1h';

/**
 * Default and bounds of `operations.instantUnloadDelayMs`, the time between destroying the container
 * of an ended Instant chat and unloading its object (`VmAgentContainer.unloadAfterDestroy`).
 * Shorter than the minimum could cut off the answer to the teardown, which travels in that time. On
 * staging the empty machine that the unload prevents came 13 s or more after the stop, of which the
 * teardown itself took up to 9 s. The maximum leaves a second of the rest for storing the end.
 */
export const DEFAULT_CF_CONTAINER_UNLOAD_DELAY_MS = 1_000;
export const CF_CONTAINER_UNLOAD_DELAY_MIN_MS = 500;
export const CF_CONTAINER_UNLOAD_DELAY_MAX_MS = 3_000;

// Standalone workspace creation clones synchronously, including on cold restore.
// Keep the existing configurable create budget independent of node transport.
const DEFAULT_CF_CONTAINER_CREATE_WORKSPACE_TIMEOUT_MS = 120_000;

export function getCfContainerCreateWorkspaceTimeoutMs(env: {
  CF_CONTAINER_CREATE_WORKSPACE_TIMEOUT_MS?: string;
}): number {
  return getTimeoutMs(
    env.CF_CONTAINER_CREATE_WORKSPACE_TIMEOUT_MS,
    DEFAULT_CF_CONTAINER_CREATE_WORKSPACE_TIMEOUT_MS
  );
}
