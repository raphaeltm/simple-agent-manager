/**
 * Which runtimes renew SAM MCP tokens (`renewWorkspaceMcpToken`). Decided from stored data (rule
 * 51): the node row D1 binds the workspace to and, for an own machine, the operating system it
 * reported when it joined (`machine_enrollments.facts_json`). Only enrollment (`claimMachine`)
 * writes those facts, with the join code of the same install before the code expires, and a retry
 * by that install keeps the operating system; no credential a chat can reach (slot secret, node
 * token, workspace token) can change them. A route added later that updates a machine's facts
 * must keep its operating system too.
 *
 * An own machine also needs its broker's word that the workspace's slot secret has been shielded
 * since the slot was created (`slotSecretShielded`, set only by the broker, which alone holds the
 * node token this route also requires). A broker from before that check never sends it.
 *
 * Renewal needs three proofs that only the agent should hold. A runtime is refused where the
 * coding agent may be able to obtain them all, because it could then extend its own SAM tool
 * access without bound; the hard lifetime stays the bound there.
 */
import { isUserOwnedNodeClass } from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { readStoredFacts } from './machine-enrollment';
import {
  isInstantRuntimeBinding,
  type WorkspaceCallbackTokenBinding,
} from './workspace-callback-token-binding';

export type RenewalUnavailableReason =
  | 'instant_runtime'
  | 'own_machine_macos'
  | 'own_machine_os_unknown'
  | 'own_machine_slot_unshielded';

/** The OS an own machine reported when it joined, or null when it is missing or unreadable. */
async function ownMachineOs(env: Env, nodeId: string): Promise<string | null> {
  const row = await env.DATABASE.prepare(
    'SELECT facts_json AS factsJson FROM machine_enrollments WHERE node_id = ?'
  )
    .bind(nodeId)
    .first<{ factsJson: string | null }>();
  return readStoredFacts(row?.factsJson ?? null)?.os ?? null;
}

/** Why this workspace's runtime does not renew, or null when it does. */
export async function renewalUnavailableReason(
  env: Env,
  binding: WorkspaceCallbackTokenBinding | null,
  request: { slotSecretShielded: boolean }
): Promise<RenewalUnavailableReason | null> {
  if (!binding) return null;
  // Tracked placeholder (rule 42): idea 01MAVHBM66HWR2MZ2EZGP0MKH1. The standalone agent and the
  // coding agent share one container.
  if (isInstantRuntimeBinding(binding)) return 'instant_runtime';
  if (!isUserOwnedNodeClass(binding.nodeClass)) return null;
  // An own Linux machine runs each chat in a slot container whose first process and agent keep the
  // slot secret from the chat's processes. On macOS that protection is not in place yet. Tracked
  // placeholder (rule 42): idea 01MAW0S18AH1DVTBHE8R17RNNT and
  // tasks/backlog/2026-12-27-own-machine-mac-agent-start-up-protection.md.
  // Missing or unreadable facts fail closed rather than fall back to the node class.
  const os = binding.nodeId ? await ownMachineOs(env, binding.nodeId) : null;
  if (os !== 'linux') return os === 'darwin' ? 'own_machine_macos' : 'own_machine_os_unknown';
  return request.slotSecretShielded ? null : 'own_machine_slot_unshielded';
}
