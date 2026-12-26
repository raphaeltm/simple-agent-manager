import { DISK_PRESSURE_REASON, STALE_TELEMETRY_REASON } from '@simple-agent-manager/scheduler-core';

import { MACHINE_LOCATION } from '../../services/capacity-pool-machines';
import type { TaskRunnerState } from './types';

const POOL_LABELS = {
  user: 'your compute pool',
  project: "this project's compute pool",
  installation: "the installation's compute pool",
} as const;

/** What the person runs out of, by the word the scheduler's reason uses for it. */
const RESOURCES = [
  [/\bCPU\b/i, 'CPU'],
  [/\bmemory\b/i, 'memory'],
  [/\bdisk\b/i, 'disk space'],
] as const;

/** The resources that are short, or null when something else stands in the way too. */
function shortResources(reasons: string[]): string | null {
  const short = reasons.map((reason) => RESOURCES.find(([word]) => word.test(reason))?.[1]);
  return short.length > 0 && short.every(Boolean) ? [...new Set(short)].join(' and ') : null;
}

/**
 * Why a pool of registered machines could not take this run. Permanent on purpose: the pool has
 * no cloud VM to fall back to, so the run fails at once with something the person can act on.
 */
export function noAvailableMachineError(state: TaskRunnerState, unreachable: boolean): Error {
  const scope = state.config.capacityPoolSelection?.scope;
  const pool = scope ? POOL_LABELS[scope] : 'this pool';
  // The person's cloud VMs from other pools were looked at too, and say nothing about the machine.
  const hosts = (state.stepResults.placementDiagnostics?.hosts ?? []).filter(
    (host) => host.location === MACHINE_LOCATION
  );
  // What a machine that is off has free does not matter: it only counts as off.
  const reachable = hosts.filter((host) => !host.reasons?.includes(STALE_TELEMETRY_REASON));
  const reasons = [...new Set(reachable.flatMap((host) => host.reasons ?? []))];
  const offline = unreachable || (hosts.length > 0 && reachable.length === 0);
  const short = shortResources(reasons);
  let message = `No machine in ${pool} is online. Turn one on, or add another machine to the pool.`;
  if (offline) {
    message = `The machine in ${pool} did not answer. Check that it is on and connected, then try again.`;
  } else if (reasons.length > 0 && reasons.every((reason) => reason === DISK_PRESSURE_REASON)) {
    // The machine also makes room itself, within minutes, from what sleeping chats can spare (`keeping.go:tidy`).
    message = `The disk of the machine in ${pool} is nearly full. Delete files you no longer need there, or add another machine to the pool.`;
  } else if (short) {
    message = `No machine in ${pool} has enough free ${short} for this chat. Stop a chat that is open there, or add another machine to the pool.`;
  } else if (reasons.length > 0) {
    // The scheduler's own words are for us; they stay in the run's placement diagnostics.
    message = `No machine in ${pool} can take this run now. Open the machine to see its state, or add another machine to the pool.`;
  }
  return Object.assign(new Error(message), { permanent: true });
}
