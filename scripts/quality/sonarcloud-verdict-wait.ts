/**
 * The bounded verdict wait of the SonarCloud head gate (`check-sonarcloud-head.ts`, whose
 * file header gives the measurements behind every number here).
 *
 * While SonarCloud is still analysing the head, or has not posted, the gate re-reads its
 * state until a verdict or a deadline counted from the workflow run's creation. A posted
 * result is never waited on.
 */
import type { SonarState } from './sonarcloud-head-gate';

/** Measured default for the verdict wait: the p99 of SonarCloud's completion, rounded up. */
export const DEFAULT_VERDICT_WAIT_SECONDS = 25 * 60;
/** Hard ceiling: no setting holds the runner longer than this after the run was created. */
export const MAX_VERDICT_WAIT_SECONDS = 30 * 60;
/** Floor and default for the poll interval while waiting for a verdict. */
export const MIN_VERDICT_POLL_SECONDS = 30;

/** A positive integer setting, or the fallback when unset or invalid. */
export function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** A wait the setting asks for, clamped to [0, MAX_VERDICT_WAIT_SECONDS]; 0 is allowed. */
export function verdictWaitSeconds(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? '', 10);
  const asked = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_VERDICT_WAIT_SECONDS;
  return Math.min(asked, MAX_VERDICT_WAIT_SECONDS);
}

/** The poll interval the setting asks for, never under MIN_VERDICT_POLL_SECONDS. */
export function verdictPollSeconds(value: string | undefined): number {
  return Math.max(MIN_VERDICT_POLL_SECONDS, positiveInt(value, MIN_VERDICT_POLL_SECONDS));
}

/** No verdict yet: the only states the verdict wait applies to. */
export function noVerdictYet(state: SonarState): boolean {
  return state.kind === 'pending' || state.kind === 'missing';
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** When the verdict wait ends. A degraded clock must not silently turn it off (rule 74). */
export function verdictDeadline(runCreatedAt: string, waitMs: number): number {
  const deadline = Date.parse(runCreatedAt) + waitMs;
  if (Number.isNaN(deadline)) {
    throw new Error(`the workflow run's creation time "${runCreatedAt}" is not a date`);
  }
  return deadline;
}

export interface VerdictWait {
  readState: () => Promise<SonarState>;
  deadline: number;
  pollMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

/**
 * Re-read SonarCloud's state until it has a verdict or the deadline passes (see the file
 * header). A brief API outage mid-wait keeps waiting; only a read that fails at the
 * deadline decides (it fails closed), so a result posted during the outage is not missed.
 */
export async function waitForVerdict(initial: SonarState, wait: VerdictWait): Promise<SonarState> {
  let state = initial;
  while (noVerdictYet(state) && wait.now() < wait.deadline) {
    const pause = Math.min(wait.pollMs, wait.deadline - wait.now());
    const what =
      state.kind === 'pending'
        ? 'is still analysing this commit'
        : 'has not posted a result on this commit';
    wait.log(
      `SonarCloud ${what}; reading again in ${Math.ceil(pause / 1000)} s (waiting at most until ${new Date(wait.deadline).toISOString()}).`
    );
    await wait.sleep(pause);
    try {
      state = await wait.readState();
    } catch (error) {
      if (wait.now() >= wait.deadline) throw error;
      wait.log(`Reading SonarCloud's result failed (${errorText(error)}); still waiting.`);
    }
  }
  return state;
}
