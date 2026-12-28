/**
 * Decides whether an Instant (cf-container) chat should receive SAM's own tools through the
 * token-less internal address instead of the direct token-bearing entry.
 *
 * Two independent conditions must both hold, and the resolver keys on each ACTUAL condition
 * rather than a proxy for it (rule 74):
 *
 *  1. The admin kill switch `chat.instantSamToolsLocalAddressEnabled` is on. Default OFF for the
 *     first staging exercise; the merged default is ON. This is the way back if the path misbehaves
 *     (tracked for removal in tasks/backlog/2026-12-28-remove-instant-sam-tools-local-address-switch.md).
 *
 *  2. The vm-agent running in THIS container advertises the `samToolsLocalAddress` capability. The
 *     condition is "this agent understands a non-loopback `http://sam-tools.internal` SAM entry and
 *     will strip the stand-in token" — not "the current deploy should understand it". We ask the
 *     agent directly through `/workspaces/:id/agent-capabilities` rather than assuming the deployed
 *     image is capable, so a config/deploy skew (switch flipped on before the capable image is
 *     live, or an older container reused on wake) cannot hand the agent an address it rejects.
 *
 * The probe runs only when the switch is on, so the default-off configuration pays zero extra
 * I/O on the Instant cold-start path. It fails CLOSED: any probe error, a non-capable agent, or a
 * malformed response falls back to the token-bearing entry, which always works.
 */
import type { Env } from '../env';
import { log } from '../lib/logger';
import { maybeJsonRecord } from '../lib/runtime-validation';
import { resolveAdminSetting } from './admin-settings-resolution';
import { nodeAgentRequest } from './node-agent';
import { getSessionSnapshotRequestTimeoutMs } from './node-agent-session-snapshots';
import { SAM_TOOLS_LOCAL_ADDRESS_CAPABILITY } from './sam-tools-internal-address';

export interface InstantSamToolsLocalAddressProbe {
  nodeId: string;
  workspaceId: string;
  userId: string;
}

/**
 * Whether the container's agent-capabilities response advertises the `samToolsLocalAddress`
 * capability. Pure, so both the initial-create path (which probes capabilities itself) and the
 * wake path (which already holds a capabilities response) share one definition of the condition.
 * A malformed or non-object response is treated as not capable.
 */
export function capabilityAdvertisesSamToolsLocalAddress(capabilities: unknown): boolean {
  return maybeJsonRecord(capabilities)?.[SAM_TOOLS_LOCAL_ADDRESS_CAPABILITY] === true;
}

/**
 * Whether the admin kill switch is on. Fails closed (false) when the setting cannot be read, so a
 * settings outage never forces an Instant chat onto a path the agent may not support.
 */
export async function isInstantSamToolsLocalAddressSwitchEnabled(env: Env): Promise<boolean> {
  try {
    return (await resolveAdminSetting(env, 'chat.instantSamToolsLocalAddressEnabled')) === true;
  } catch (error) {
    log.warn('instant_sam_tools.switch_read_failed', {
      error: error instanceof Error ? error.message : String(error),
      action: 'fallback_token_bearing',
    });
    return false;
  }
}

/**
 * Returns true only when the kill switch is on AND the container's agent advertises the
 * `samToolsLocalAddress` capability. Never throws: a failed probe resolves to false so the caller
 * delivers the ordinary token-bearing SAM entry. Used by the Instant initial-create path, which
 * must probe capabilities itself; the wake path uses the two helpers above against the
 * capabilities response it has already fetched.
 */
export async function resolveInstantSamToolsLocalAddress(
  env: Env,
  probe: InstantSamToolsLocalAddressProbe
): Promise<boolean> {
  if (!(await isInstantSamToolsLocalAddressSwitchEnabled(env))) {
    return false;
  }

  try {
    const capabilities = await nodeAgentRequest(
      probe.nodeId,
      env,
      `/workspaces/${probe.workspaceId}/agent-capabilities`,
      {
        method: 'GET',
        userId: probe.userId,
        workspaceId: probe.workspaceId,
        // A just-launched local container agent answers in milliseconds; never wake or recover
        // a container just to probe a capability.
        recoverContainerOnTimeout: false,
        noWakeContainer: true,
        requestTimeoutMs: getSessionSnapshotRequestTimeoutMs(env),
      }
    );
    return capabilityAdvertisesSamToolsLocalAddress(capabilities);
  } catch (error) {
    log.warn('instant_sam_tools.capability_probe_failed', {
      nodeId: probe.nodeId,
      workspaceId: probe.workspaceId,
      error: error instanceof Error ? error.message : String(error),
      action: 'fallback_token_bearing',
    });
    return false;
  }
}
