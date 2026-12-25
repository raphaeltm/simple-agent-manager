import { STALE_TELEMETRY_REASON } from '@simple-agent-manager/scheduler-core';

import type { TaskRunnerState } from './types';

const POOL_LABELS = {
  user: 'your compute pool',
  project: "this project's compute pool",
  installation: "the installation's compute pool",
} as const;

/**
 * Why a pool of registered machines could not take this run. Permanent on purpose: the pool has
 * no cloud VM to fall back to, so the run fails at once with something the person can act on.
 */
export function noAvailableMachineError(state: TaskRunnerState, unreachable: boolean): Error {
  const scope = state.config.capacityPoolSelection?.scope;
  const pool = scope ? POOL_LABELS[scope] : 'this pool';
  const hosts = state.stepResults.placementDiagnostics?.hosts ?? [];
  const reasons = [...new Set(hosts.flatMap((host) => host.reasons ?? []))];
  const offline = unreachable || (reasons.length === 1 && reasons[0] === STALE_TELEMETRY_REASON);
  const message = offline
    ? `The machine in ${pool} did not answer. Check that it is on and connected, then try again.`
    : reasons.length > 0
      ? `No machine in ${pool} can take this run now: ${reasons.join('; ')}.`
      : `No machine in ${pool} is online. Turn one on, or add another machine to the pool.`;
  return Object.assign(new Error(message), { permanent: true });
}
