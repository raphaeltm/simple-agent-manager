/**
 * Decides whether SonarCloud is green on the exact head commit of a pull request.
 *
 * Why this exists: on 2026-12-29 two PRs (#3328, #3341) merged with a red SonarCloud
 * result, and an agent reported "SonarCloud passed" for a commit SonarCloud never
 * analysed. The rule that SonarCloud must pass was written down but enforced only by
 * agents reading it. This module is the machine check: it classifies the commit's check
 * runs and returns a verdict CI can act on. Nothing an agent writes in the PR body
 * changes the verdict.
 *
 * Condition and signal (rule 74): the condition is "SonarCloud's quality gate passed for
 * this exact commit". The signal is the latest check run named SonarCloud Code Analysis,
 * created by the SonarCloud GitHub App, on the PR head SHA. They diverge when another
 * app creates a run with the same name (filtered out by app id and slug), when the run
 * is for an older head (we query the exact SHA), and when no run exists (reported as
 * missing, never as green).
 *
 * The way past a red or missing result is an agent-written exception comment, checked in
 * `sonarcloud-exception.ts`.
 */
import type { CheckRun, SonarIdentity } from './sonarcloud-clients';
import type { ExceptionGrant } from './sonarcloud-exception';

export const DEFAULT_SONARCLOUD_APP_ID = 12526;
export const DEFAULT_SONARCLOUD_APP_SLUG = 'sonarqubecloud';
export const DEFAULT_SONARCLOUD_CHECK_NAME = 'SonarCloud Code Analysis';

export type GateMode = 'block' | 'report';

/** Anything other than an explicit `report` blocks: a typo must not open the gate. */
export function parseGateMode(value: string | undefined): GateMode {
  return value?.trim().toLowerCase() === 'report' ? 'report' : 'block';
}

export type SonarState =
  | { kind: 'success'; run: CheckRun }
  | { kind: 'failure'; run: CheckRun }
  | { kind: 'not-green'; run: CheckRun }
  | { kind: 'pending'; run: CheckRun }
  | { kind: 'missing' };

/**
 * Classify the check runs on one commit. Only runs created by the SonarCloud app, with
 * the SonarCloud check name, on the exact head SHA count. The newest run decides, with
 * one exception: when the newest run that reached a verdict failed, a newer run without a
 * verdict (cancelled, still running) cannot hide that failure. A success never outranks a
 * newer run: a re-analysis still running, or one that ended without a verdict, is not green.
 */
export function classifySonarRuns(
  runs: readonly CheckRun[],
  headSha: string,
  identity: SonarIdentity
): SonarState {
  const genuine = runs.filter(
    (run) =>
      run.app?.id === identity.appId &&
      run.app.slug === identity.appSlug &&
      run.name === identity.checkName &&
      run.head_sha === headSha
  );
  // Newest first. A re-analysis of the same commit creates a new run with a higher id.
  const newestFirst = [...genuine].sort((a, b) => b.id - a.id);
  const verdict = newestFirst.find(
    (run) =>
      run.status === 'completed' && (run.conclusion === 'success' || run.conclusion === 'failure')
  );
  if (verdict?.conclusion === 'failure') return { kind: 'failure', run: verdict };
  const run = newestFirst[0];
  if (!run) return { kind: 'missing' };
  if (run.status !== 'completed') return { kind: 'pending', run };
  if (run.conclusion === 'success') return { kind: 'success', run };
  return { kind: 'not-green', run };
}

export type Verdict = 'pass' | 'pass-with-exception' | 'report' | 'block';

export interface GateDecision {
  verdict: Verdict;
  /** One plain sentence for the error/warning annotation. */
  headline: string;
}

export interface DecisionTiming {
  /** Minutes since SonarCloud's chance to run began; null if unknown. */
  minutesWaited: number | null;
  /** True when SonarCloud has had its full start window and posted nothing. */
  skipped: boolean;
}

/**
 * Combine the SonarCloud state, any exception, and the configured modes.
 *
 * `onFailure` governs every result SonarCloud produced or is producing that is not
 * green: a failed or other non-success conclusion, and an analysis still running.
 * `onMissing` governs only the case where SonarCloud has not started on the commit, the
 * case measured as noisy (about a quarter of pushes are never analysed).
 */
export function decide(
  state: SonarState,
  grant: ExceptionGrant | null,
  modes: { onFailure: GateMode; onMissing: GateMode },
  timing: DecisionTiming
): GateDecision {
  if (state.kind === 'success') {
    return { verdict: 'pass', headline: 'SonarCloud quality gate passed on this exact commit.' };
  }
  const since =
    timing.minutesWaited === null
      ? 'the job cannot tell when SonarCloud could start'
      : `${timing.minutesWaited} minutes after SonarCloud could start`;
  let headline: string;
  switch (state.kind) {
    case 'missing':
      headline = timing.skipped
        ? `SonarCloud has not analysed this commit: no SonarCloud result ${since}. SonarCloud skips some pushes; this is not a finding against your code.`
        : `SonarCloud has not started on this commit yet (${since}).`;
      break;
    case 'pending':
      headline = `SonarCloud is still analysing this commit (${since}); there is no result to check yet.`;
      break;
    case 'failure':
      headline = `SonarCloud quality gate failed on this commit (${state.run.output?.title ?? 'no title'}).`;
      break;
    case 'not-green':
      headline = `SonarCloud did not pass on this commit: its result is "${state.run.conclusion ?? 'unknown'}", not success.`;
      break;
  }
  if (grant) {
    return {
      verdict: 'pass-with-exception',
      headline: `${headline} Passing on a "${grant.exceptionCase}" exception written by ${grant.login}; its reasons are in the job summary.`,
    };
  }
  const mode = state.kind === 'missing' ? modes.onMissing : modes.onFailure;
  return { verdict: mode === 'block' ? 'block' : 'report', headline };
}
