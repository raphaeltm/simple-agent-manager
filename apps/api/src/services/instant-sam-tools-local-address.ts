/**
 * Decides whether an Instant (cf-container) chat should receive SAM's own tools through the
 * token-less internal address instead of the direct token-bearing entry.
 *
 * Two independent conditions must both hold, and the resolver keys on each ACTUAL condition
 * rather than a proxy for it (rule 74):
 *
 *  1. The admin kill switch `chat.instantSamToolsLocalAddressEnabled` is on, which is the default.
 *     It is the way back if the path misbehaves (tracked for removal in
 *     tasks/backlog/2026-12-28-remove-instant-sam-tools-local-address-switch.md).
 *
 *  2. The vm-agent running in THIS container advertises the `samToolsLocalAddress` capability. The
 *     condition is "this agent understands a non-loopback `http://sam-tools.internal` SAM entry and
 *     will strip the stand-in token" — not "the current deploy should understand it". We ask the
 *     agent directly through `/workspaces/:id/agent-capabilities` rather than assuming the deployed
 *     image is capable, so a config/deploy skew (switch flipped on before the capable image is
 *     live, or an older container reused on wake) cannot hand the agent an address it rejects.
 *
 * The probe is one request to the container that was just started, and it runs only when the
 * switch is on.
 *
 * The token-bearing entry is delivered only on positive evidence: the switch reads off, or the
 * agent answered without the capability. When either cannot be checked the answer is the internal
 * address. A capable agent then works as usual; an older one refuses the address, so the start
 * fails or has no SAM tools, but a failure never puts a token in the container.
 */
import type { Env } from '../env';
import { log } from '../lib/logger';
import { maybeJsonRecord } from '../lib/runtime-validation';
import { resolveAdminSetting } from './admin-settings-resolution';
import { nodeAgentRequest } from './node-agent';
import {
  isMissingSamToolsRecordMethod,
  SAM_TOOLS_LOCAL_ADDRESS_CAPABILITY,
} from './sam-tools-internal-address';

export interface InstantSamToolsLocalAddressProbe {
  nodeId: string;
  workspaceId: string;
  userId: string;
  /**
   * For a session added to a running container: whether SAM already holds a token of that container
   * outside it. The coding agent runs by then, so SAM's own record decides before anything the
   * container answers.
   */
  containerHoldsAuth?: () => Promise<boolean>;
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
 * Whether the admin kill switch is on. During a settings outage `resolveAdminSetting` answers with
 * the default; should it throw instead, the switch counts as on, because only a switch that reads
 * off may put a token in the container.
 */
export async function isInstantSamToolsLocalAddressSwitchEnabled(env: Env): Promise<boolean> {
  try {
    return (await resolveAdminSetting(env, 'chat.instantSamToolsLocalAddressEnabled')) === true;
  } catch (error) {
    log.warn('instant_sam_tools.switch_read_failed', {
      error: error instanceof Error ? error.message : String(error),
      action: 'internal_address',
    });
    return true;
  }
}

/**
 * For minutes after a deploy a running container's Durable Object still runs the Worker version it
 * started with. One from before this feature cannot answer whether it holds a token, so its
 * container's agent answers instead. An agent that knows the internal address says so, and then
 * recording the token fails too: such a container never gets the token. Any other failure stays one.
 */
function olderObjectCannotAnswer(error: unknown): false {
  if (isMissingSamToolsRecordMethod(error)) return false;
  throw error;
}

/**
 * Returns false only when the kill switch is off, or the container's agent answered without the
 * `samToolsLocalAddress` capability and SAM holds no token of that container already. Never throws:
 * a failed probe resolves to true (see above).
 * Used by the paths that create a session from the Worker and must probe capabilities themselves;
 * the wake path uses the two helpers above against the capabilities response it already fetched.
 */
export async function resolveInstantSamToolsLocalAddress(
  env: Env,
  probe: InstantSamToolsLocalAddressProbe
): Promise<boolean> {
  if (!(await isInstantSamToolsLocalAddressSwitchEnabled(env))) {
    return false;
  }

  try {
    if (await probe.containerHoldsAuth?.().catch(olderObjectCannotAnswer)) return true;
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
      }
    );
    if (!maybeJsonRecord(capabilities)) throw new Error('capabilities response is not an object');
    return capabilityAdvertisesSamToolsLocalAddress(capabilities);
  } catch (error) {
    log.warn('instant_sam_tools.capability_probe_failed', {
      nodeId: probe.nodeId,
      workspaceId: probe.workspaceId,
      error: error instanceof Error ? error.message : String(error),
      action: 'internal_address',
    });
    return true;
  }
}
