/**
 * CI entry point for the SonarCloud head gate (job `SonarCloud on PR head` in ci.yml).
 *
 * Reads SonarCloud's result on the PR head commit ONCE and passes, reports, or fails
 * according to `decide()` in `sonarcloud-head-gate.ts`. It never sleeps on a runner: the
 * job runs after every other job of the suite (ci.yml `needs`), by which time SonarCloud
 * has normally finished, and "re-run failed jobs" is the retry when it has not.
 *
 * Timing (rule 81), measured over 860 SonarCloud analyses of PR pushes, 2026-12-20..29:
 * the check run appeared a median 17 s after the push (p99 838 s, max 878 s) and took a
 * median 497 s to finish (p99 879 s, max 885 s). A result that has not started 20 minutes
 * after the push is therefore reported as skipped, not as "not started yet". Cost: one
 * job of about a minute (checkout, cached install, three or four API calls) per ready-PR
 * run, with no waiting.
 */
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  classifySonarRuns,
  decide,
  DEFAULT_SONARCLOUD_APP_ID,
  DEFAULT_SONARCLOUD_APP_SLUG,
  DEFAULT_SONARCLOUD_CHECK_NAME,
  evaluateException,
  type ExceptionEvaluation,
  type GateDecision,
  type GateMode,
  GitHubReader,
  parseGateMode,
  type SonarIdentity,
  type SonarState,
} from './sonarcloud-head-gate';

export const DEFAULT_START_WAIT_SECONDS = 20 * 60;
const API_ATTEMPTS = 3;
const API_RETRY_DELAY_MS = 5_000;

export interface GateRuntime {
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Receives every output line (annotations included). Defaults to console.log. */
  log?: (line: string) => void;
}

export interface GateOutcome {
  exitCode: 0 | 1;
  decision: GateDecision | null;
  state: SonarState | null;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set; the CI job must provide it (see ci.yml).`);
  return value;
}

function describeRun(state: SonarState): string {
  if (state.kind === 'missing') return 'none';
  const run = state.run;
  return `${run.name}: ${run.status}/${run.conclusion ?? 'none'}, started ${run.started_at ?? '?'}, completed ${run.completed_at ?? 'not yet'} (check run ${run.id}, ${run.html_url ?? run.details_url ?? 'no link'})`;
}

const UNSTICK_MISSING = [
  'SonarCloud sometimes skips a push without posting anything. To get a result:',
  '1. If SonarCloud posts a result later, re-run the failed jobs of this CI run (`gh run rerun <run-id> --failed`); this check reads the live result.',
  '2. Otherwise push a new commit that changes code SonarCloud analyses; the new head is analysed and checked again.',
  '3. If neither works, the repository owner can grant an exception (below).',
].join('\n');

const UNSTICK_NOT_STARTED =
  'SonarCloud has not started on this push yet. When its result appears on the PR, re-run the failed jobs of this CI run (`gh run rerun <run-id> --failed`).';

const UNSTICK_RUNNING =
  'SonarCloud is still analysing this commit. When it finishes, re-run the failed jobs of this CI run (`gh run rerun <run-id> --failed`).';

const HOW_TO_GRANT = [
  'Exception: the repository owner (admin permission) submits a review on this exact head commit',
  '(Approve or Comment) whose text contains `SonarCloud exception: <reason>`, then the failed jobs',
  'of this run are re-run. Reviews by apps or bots, by non-admins, on older commits, or whose',
  'text someone else edited do not count. Labels and PR-body text are never read.',
].join('\n');

export async function runSonarcloudGate(runtime: GateRuntime): Promise<GateOutcome> {
  const { env } = runtime;
  const now = runtime.now ?? Date.now;
  const sleep = runtime.sleep ?? ((ms: number) => delay(ms).then(() => undefined));
  const log = runtime.log ?? ((line: string) => console.log(line));
  const annotate = (level: 'error' | 'warning' | 'notice', title: string, message: string) =>
    log(`::${level} title=${title}::${message.replace(/\r?\n/g, ' ')}`);
  const modes: { onFailure: GateMode; onMissing: GateMode } = {
    onFailure: parseGateMode(env.SONARCLOUD_GATE_ON_FAILURE),
    onMissing: parseGateMode(env.SONARCLOUD_GATE_ON_MISSING),
  };

  try {
    return await evaluate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Fail closed: an API or parsing problem must never read as green. While both modes
    // are report-only nothing blocks, so it is reported like any other result.
    if (modes.onFailure === 'report' && modes.onMissing === 'report') {
      annotate('warning', 'SonarCloud gate could not decide (report-only)', message);
      return { exitCode: 0, decision: null, state: null };
    }
    annotate('error', 'SonarCloud gate could not decide', message);
    return { exitCode: 1, decision: null, state: null };
  }

  async function evaluate(): Promise<GateOutcome> {
    const headSha = required(env, 'SONARCLOUD_HEAD_SHA');
    if (!/^[0-9a-f]{40}$/.test(headSha)) {
      throw new Error(
        `SONARCLOUD_HEAD_SHA must be a full 40-character commit SHA, got "${headSha}".`
      );
    }
    const prNumber = positiveInt(required(env, 'SONARCLOUD_PR_NUMBER'), 0);
    if (prNumber === 0) throw new Error('SONARCLOUD_PR_NUMBER must be a positive integer.');

    const identity: SonarIdentity = {
      appId: positiveInt(env.SONARCLOUD_APP_ID, DEFAULT_SONARCLOUD_APP_ID),
      appSlug: env.SONARCLOUD_APP_SLUG?.trim() || DEFAULT_SONARCLOUD_APP_SLUG,
      checkName: env.SONARCLOUD_CHECK_NAME?.trim() || DEFAULT_SONARCLOUD_CHECK_NAME,
    };
    const startWaitMs =
      positiveInt(env.SONARCLOUD_GATE_START_WAIT_SECONDS, DEFAULT_START_WAIT_SECONDS) * 1000;

    const github = new GitHubReader({
      token: required(env, 'GITHUB_TOKEN'),
      repository: required(env, 'GITHUB_REPOSITORY'),
      apiUrl: env.GITHUB_API_URL,
      fetchImpl: runtime.fetchImpl,
    });

    log(
      `Checking SonarCloud on PR #${prNumber} head ${headSha} (on failure: ${modes.onFailure}, on missing result: ${modes.onMissing}).`
    );

    // A transient API error is retried briefly; a persistent one fails closed.
    const withRetry = async <T>(read: () => Promise<T>): Promise<T> => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await read();
        } catch (error) {
          if (attempt >= API_ATTEMPTS) throw error;
          log(
            `GitHub API error (attempt ${attempt}/${API_ATTEMPTS}): ${error instanceof Error ? error.message : String(error)}; retrying.`
          );
          await sleep(API_RETRY_DELAY_MS);
        }
      }
    };

    const pushedAtIso = await withRetry(() => github.sonarSuiteCreatedAt(headSha, identity));
    const state = classifySonarRuns(
      await withRetry(() => github.listCheckRuns(headSha, identity)),
      headSha,
      identity
    );
    const minutesSincePush = pushedAtIso
      ? Math.max(0, Math.round((now() - Date.parse(pushedAtIso)) / 60_000))
      : null;
    const skipped =
      state.kind === 'missing' &&
      (pushedAtIso === null || now() - Date.parse(pushedAtIso) >= startWaitMs);

    let exception: ExceptionEvaluation = { grant: null, ignored: [] };
    if (state.kind !== 'success') {
      const reviews = await withRetry(() => github.listReviews(prNumber));
      exception = await evaluateException(reviews, headSha, (login) =>
        withRetry(() => github.permissionOf(login))
      );
    }
    const decision = decide(state, exception.grant, modes, { minutesSincePush, skipped });

    const summary = [
      '## SonarCloud on PR head',
      '',
      `- Head commit: \`${headSha}\``,
      `- SonarCloud check run: ${describeRun(state)}`,
      `- Pushed (SonarCloud suite created): ${pushedAtIso ?? 'no SonarCloud suite on this commit'}`,
      `- Verdict: **${decision.verdict}**. ${decision.headline}`,
      ...(exception.grant
        ? [
            `- Exception: ${exception.grant.login} at ${exception.grant.submittedAt ?? '?'} (${exception.grant.url})`,
          ]
        : []),
      ...exception.ignored.map(
        (item) => `- Ignored exception from ${item.login}: ${item.why} (${item.url})`
      ),
      ...(decision.verdict === 'pass'
        ? []
        : [
            '',
            state.kind === 'missing'
              ? skipped
                ? UNSTICK_MISSING
                : UNSTICK_NOT_STARTED
              : state.kind === 'pending'
                ? UNSTICK_RUNNING
                : 'Fix the findings SonarCloud lists at the check run link and push.',
            '',
            HOW_TO_GRANT,
          ]),
    ].join('\n');
    log(summary);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);

    for (const item of exception.ignored) {
      annotate('warning', 'SonarCloud exception ignored', `${item.login}: ${item.why}`);
    }
    switch (decision.verdict) {
      case 'pass':
        return { exitCode: 0, decision, state };
      case 'pass-with-exception':
        annotate('notice', 'SonarCloud exception', decision.headline);
        return { exitCode: 0, decision, state };
      case 'report':
        annotate(
          'warning',
          'SonarCloud (report-only)',
          `${decision.headline} This check is report-only for now and does not block the merge.`
        );
        return { exitCode: 0, decision, state };
      case 'block':
        annotate('error', 'SonarCloud blocks this merge', decision.headline);
        return { exitCode: 1, decision, state };
    }
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  const outcome = await runSonarcloudGate({ env: process.env });
  process.exitCode = outcome.exitCode;
}
