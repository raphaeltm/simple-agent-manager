import { DISK_PRESSURE_REASON, STALE_TELEMETRY_REASON } from '@simple-agent-manager/scheduler-core';

import { MACHINE_LOCATION } from '../../services/capacity-pool-machines';
import { INCOMPATIBLE_AGENT_REASON, OUTSIDE_POOL_REASON } from './node-placement-candidate';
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

/** The machines of this pool that the last search looked at, with why each could not take the run. */
function machineHosts(state: TaskRunnerState) {
  return (state.stepResults.placementDiagnostics?.hosts ?? []).filter(
    (host) => host.location === MACHINE_LOCATION && !host.reasons?.includes(OUTSIDE_POOL_REASON)
  );
}

/** What a machine that is off has free does not matter: it only counts as off. */
const reachableHosts = (state: TaskRunnerState) =>
  machineHosts(state).filter((host) => !host.reasons?.includes(STALE_TELEMETRY_REASON));

/**
 * Whether it is worth looking again shortly: a machine that is on still updates itself, or this
 * run waits for that already and the machine is away for a moment, as it is when it restarts
 * with its new version and its tunnel is not up yet.
 */
export function isMachineComingBack(state: TaskRunnerState, unreachable: boolean): boolean {
  return (
    isMachineUpdating(state) ||
    (state.machineUpdateWaitStartedAt !== undefined &&
      (unreachable || reachableHosts(state).length === 0))
  );
}

/** Whether a machine that is on only has to update itself, which it does within minutes. */
export function isMachineUpdating(state: TaskRunnerState): boolean {
  return machineHosts(state).some((host) => host.reasons?.includes(INCOMPATIBLE_AGENT_REASON));
}

/**
 * Why a pool of registered machines could not take this run. Permanent on purpose: the pool has
 * no cloud VM to fall back to, so the run fails at once with something the person can act on.
 */
export function noAvailableMachineError(state: TaskRunnerState, unreachable: boolean): Error {
  const scope = state.config.capacityPoolSelection?.scope;
  const pool = scope ? POOL_LABELS[scope] : 'this pool';
  // The person's cloud VMs from other pools were looked at too, and say nothing about the machine.
  const hosts = machineHosts(state);
  const reachable = reachableHosts(state);
  const reasons = [...new Set(reachable.flatMap((host) => host.reasons ?? []))];
  const offline = unreachable || (hosts.length > 0 && reachable.length === 0);
  const short = shortResources(reasons);
  let message = `No machine in ${pool} is online. Turn one on, or add another machine to the pool.`;
  if (offline) {
    message = `The machine in ${pool} did not answer. Check that it is on and connected, then try again.`;
  } else if (reasons.length > 0 && reasons.every((reason) => reason === DISK_PRESSURE_REASON)) {
    // The machine also makes room itself, within minutes, from what sleeping chats can spare (`keeping.go:tidy`).
    message = `The disk of the machine in ${pool} is nearly full. Delete files you no longer need there, or add another machine to the pool.`;
  } else if (isMachineUpdating(state)) {
    message = `The machine in ${pool} is still updating itself to the latest version of SAM. Try again in a few minutes, or open the machine to see its state.`;
  } else if (short) {
    message = `No machine in ${pool} has enough free ${short} for this chat. Stop a chat that is open there, or add another machine to the pool.`;
  } else if (reasons.length > 0) {
    // The scheduler's own words are for us; they stay in the run's placement diagnostics.
    message = `No machine in ${pool} can take this run now. Open the machine to see its state, or add another machine to the pool.`;
  }
  return Object.assign(new Error(message), { permanent: true });
}
