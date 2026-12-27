/**
 * Which runtimes renew SAM MCP tokens (`renewWorkspaceMcpToken`). Decided from stored data only
 * (rule 51): the node row D1 binds the workspace to and, for an own machine, the facts it
 * reported when it joined (`machine_enrollments.facts_json`). Only `enrollMachine` writes those,
 * with the single-use join code from the same install before the code expires; no credential a
 * chat can reach (slot secret, node token, workspace token) can change them.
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
  'instant_runtime' | 'own_machine_macos' | 'own_machine_os_unknown';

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
  binding: WorkspaceCallbackTokenBinding | null
): Promise<RenewalUnavailableReason | null> {
  if (!binding) return null;
  // Tracked placeholder (rule 42): idea 01MAVHBM66HWR2MZ2EZGP0MKH1. The standalone agent and the
  // coding agent share one container.
  if (isInstantRuntimeBinding(binding)) return 'instant_runtime';
  if (!isUserOwnedNodeClass(binding.nodeClass)) return null;
  // An own Linux machine runs each chat in a slot container whose first process and agent keep the
  // slot secret from the chat's processes, and the machine's broker refuses slots started without
  // that protection. On macOS the agent's start-up environment is readable by the chat's
  // processes. Tracked placeholder (rule 42): idea 01MAW0S18AH1DVTBHE8R17RNNT and
  // tasks/backlog/2026-12-27-own-machine-mac-agent-start-up-protection.md.
  // Missing or unreadable facts fail closed rather than fall back to the node class.
  const os = binding.nodeId ? await ownMachineOs(env, binding.nodeId) : null;
  if (os === 'linux') return null;
  return os === 'darwin' ? 'own_machine_macos' : 'own_machine_os_unknown';
}
