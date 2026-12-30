/**
 * CI entry point for the SonarCloud head gate (job `SonarCloud on PR head` in ci.yml).
 *
 * Reads SonarCloud's result on the PR head commit and passes, reports, or fails according
 * to `decide()` in `sonarcloud-head-gate.ts`, after checking any exception comment
 * (`sonarcloud-exception.ts`). A posted result (green, red, or any other conclusion) is
 * decided at once.
 *
 * Bounded verdict wait (rule 74, rule 81). The job runs after the rest of the suite (ci.yml
 * `needs`), but on a quiet queue a path-filtered PR's suite can finish before SonarCloud
 * does: on the 45 completed ready-PR runs of 2026-12-28 the job would have started a
 * median 26 minutes after its run was created (fastest quarter 14 minutes or less), and 3
 * of the 45 heads still had SonarCloud analysing at that moment. All three ended green, so
 * deciding at once would have blocked three good PRs on "not finished yet" rather than on
 * a red result. So while SonarCloud is still analysing, or has not posted yet, the job
 * re-reads every `SONARCLOUD_GATE_VERDICT_POLL_SECONDS` (never more often than every
 * 30 s) until a verdict or until `SONARCLOUD_GATE_VERDICT_WAIT_SECONDS` after this
 * workflow run was created, then decides as before. The clock is the run's creation time
 * from the API, never a commit date (a rebased or old commit would spend the wait at
 * once); a re-run keeps the original creation time, so its wait is already spent. The
 * wait is clamped to `MAX_VERDICT_WAIT_SECONDS` in code, so a bad setting cannot hold a
 * runner longer. Without a workflow run id (a manual run from a checkout) it does not wait.
 *
 * Default wait: over the last 100 merged PR heads (merged 2026-12-25..30), SonarCloud
 * analysed 93; its check run completed a median 535 s, p90 816 s and p99 1494 s (also the
 * maximum) after the head's first pull_request CI run was created. Rounded up: 25 minutes.
 * Cost: a job that starts later than that, or finds a result already posted, waits
 * nothing; one that starts at minute m with no result yet waits until the result or at
 * most (25 - m) minutes, on the runner it already holds. On 2026-12-28 that was 3 of 45
 * runs still being analysed, which would have waited 2, 3 and 6 minutes. A head SonarCloud
 * never analyses (7 of the last 100 merged heads; about a quarter of all pushes) waits the
 * full (25 - m) for a result that never comes, whenever the job starts before minute 25
 * (21 of those 45 runs did): between about 1 run in 30 and 1 in 8. A new run on an old skipped head (a body edit, marking ready)
 * waits again, because the clock is the run's creation. A fork without SonarCloud would
 * wait on every ready PR.
 *
 * The start window N (`SONARCLOUD_GATE_START_WAIT_SECONDS`) is a different thing: it only
 * words a missing result as "not started yet" or "skipped" and decides when a "never ran"
 * exception may count. Measured over 860 SonarCloud analyses of PR pushes,
 * 2026-12-20..29: the check run appeared a median 17 s after the push (p99 838 s, max
 * 878 s) and took a median 497 s to finish (p99 879 s, max 885 s). N = 20 minutes
 * exceeds the maximum of EACH leg on its own: SonarCloud gets N to start, measured from
 * the push, and N to finish, measured from its own start. Do not sum the legs or halve N;
 * neither matches what is measured.
 *
 * API cost: 1 call when green; a few more when not, plus one check-run read per poll
 * while waiting, plus at most 6 SonarCloud reads, made once per run, when a "finding
 * incorrect" comment is examined. Only the newest 100 PR comments are read for exceptions.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { GitHubReader, SonarCloudReader, type SonarIdentity } from './sonarcloud-clients';
import {
  evaluateException,
  type ExceptionEvaluation,
  LINE_BREAK,
  readSonarFindings,
  type SonarFindingsReport,
} from './sonarcloud-exception';
import {
  classifySonarRuns,
  decide,
  DEFAULT_SONARCLOUD_APP_ID,
  DEFAULT_SONARCLOUD_APP_SLUG,
  DEFAULT_SONARCLOUD_CHECK_NAME,
  type GateDecision,
  type GateMode,
  parseGateMode,
  type SonarState,
} from './sonarcloud-head-gate';

export const DEFAULT_START_WAIT_SECONDS = 20 * 60;
/** Measured default for the verdict wait; see the file header. */
export const DEFAULT_VERDICT_WAIT_SECONDS = 25 * 60;
/** Hard ceiling: no setting holds the runner longer than this after the run was created. */
export const MAX_VERDICT_WAIT_SECONDS = 30 * 60;
/** Floor and default for the poll interval while waiting for a verdict. */
export const MIN_VERDICT_POLL_SECONDS = 30;
export const DEFAULT_EXCEPTION_BOTS = 'simple-agent-manager';
export const DEFAULT_MIN_REASON_CHARS = 40;
export const DEFAULT_JOB_NAME = 'SonarCloud on PR head';
const DEFAULT_SONARCLOUD_API_URL = 'https://sonarcloud.io/api';
const DEFAULT_API_ATTEMPTS = 3;
const DEFAULT_API_RETRY_DELAY_MS = 5_000;
const DEFAULT_API_TIMEOUT_MS = 10_000;

export interface GateRuntime {
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Receives every output line (annotations included). Defaults to console.log. */
  log?: (line: string) => void;
  /** Reads `sonar-project.properties`. Defaults to the file in the working directory. */
  readSonarProperties?: () => string;
}

export interface GateOutcome {
  exitCode: 0 | 1;
  decision: GateDecision | null;
  state: SonarState | null;
  exception: ExceptionEvaluation | null;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** A wait the setting asks for, clamped to [0, MAX_VERDICT_WAIT_SECONDS]; 0 is allowed. */
function verdictWaitSeconds(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? '', 10);
  const asked = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_VERDICT_WAIT_SECONDS;
  return Math.min(asked, MAX_VERDICT_WAIT_SECONDS);
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set; the CI job must provide it (see ci.yml).`);
  return value;
}

function latest(...isoTimes: Array<string | null | undefined>): string | null {
  const known = isoTimes.filter((t): t is string => !!t && !Number.isNaN(Date.parse(t)));
  return known.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
}

function describeRun(state: SonarState): string {
  if (state.kind === 'missing') return 'none';
  const run = state.run;
  return `${run.name}: ${run.status}/${run.conclusion ?? 'none'}, started ${run.started_at ?? '?'}, completed ${run.completed_at ?? 'not yet'} (check run ${run.id}, ${run.html_url ?? run.details_url ?? 'no link'})`;
}

/** Untrusted text, rendered so no line can start a workflow command or break the layout. */
function quoted(text: string): string[] {
  return text.split(LINE_BREAK).map((line) => `>     ${line}`);
}

function exceptionHelp(waitMinutes: number, minReasonChars: number, bots: string): string[] {
  return [
    'Exception: when SonarCloud never ran on this commit (after its window), or a finding is wrong,',
    'an agent or collaborator posts a PR conversation comment (not a PR-body edit, which restarts all',
    'of CI), then re-runs this job:',
    '',
    '    SonarCloud exception: never ran            (or: finding incorrect)',
    '    Commit: <the full 40-character head SHA>',
    '    Reason: <why SonarCloud failed to run>     ("never ran")',
    '    <metricKey or issue key[, issue key...]>: <why it is wrong>   ("finding incorrect")',
    '',
    'The marker must be the first line of the comment. "never ran" counts only when SonarCloud gave no',
    `verdict: no run ${waitMinutes} minutes after it could start, or a run without a result ${waitMinutes} minutes after`,
    'that run started; never when it completed with a result. "finding incorrect" needs a line for every',
    'failed condition and names every finding behind it once, by issue key (one cause may share a line). Each reason needs',
    `${minReasonChars}+ characters, no two alike. Writers: users with write or admin permission, and the app`,
    `account(s) ${bots} (shared by every agent). A comment edited by anyone but its author, or naming`,
    'another commit, does not count; a push needs a new comment. For "never ran", re-run this job right',
    'before merging and merge only on that run.',
  ];
}

function rerunHelp(runId: string | undefined, jobId: number | null, jobName: string): string {
  if (runId && jobId) {
    return `Re-run this job (the merge gate re-runs with it): \`gh run rerun ${runId} --job ${jobId}\`.`;
  }
  return `Re-run this job (the merge gate re-runs with it): find the id of "${jobName}" with \`gh run view <run-id> --json jobs\`, then \`gh run rerun <run-id> --job <id>\`.`;
}

interface SummaryInput {
  headSha: string;
  state: SonarState;
  waitStartedAt: string | null;
  decision: GateDecision;
  exception: ExceptionEvaluation;
  rerun: string;
  help: string[];
  readProblem: string | null;
}

function renderSummary(input: SummaryInput): string[] {
  const { state, decision, exception } = input;
  const lines = [
    '## SonarCloud on PR head',
    '',
    `- Head commit: \`${input.headSha}\``,
    `- SonarCloud check run: ${describeRun(state)}`,
    `- SonarCloud's chance to run began: ${input.waitStartedAt ?? 'unknown'}`,
    `- Verdict: **${decision.verdict}**. ${decision.headline}`,
  ];
  if (exception.grant) {
    const g = exception.grant;
    lines.push(
      `- Exception "${g.exceptionCase}" by ${g.login} at ${g.createdAt} (${g.url}):`,
      '',
      ...quoted(g.text),
      ''
    );
  }
  for (const item of exception.ignored) {
    lines.push(`- Ignored exception from ${item.login}: ${item.why} (${item.url})`);
  }
  if (input.readProblem) {
    lines.push(`- The exception comments could not be checked: ${input.readProblem}`);
  }
  if (decision.verdict === 'pass') return lines;
  if (decision.verdict === 'pass-with-exception') {
    lines.push('', 'A later SonarCloud result is read on the next run of this job.', input.rerun);
    return lines;
  }
  let next = 'Fix the findings SonarCloud lists at the check run link and push.';
  if (state.kind === 'missing' || state.kind === 'pending') {
    next = 'When SonarCloud posts its result on the PR, re-run this job; it reads the live result.';
  }
  lines.push('', next, input.rerun, '', ...input.help);
  return lines;
}

export async function runSonarcloudGate(runtime: GateRuntime): Promise<GateOutcome> {
  const { env } = runtime;
  const now = runtime.now ?? Date.now;
  const sleep = runtime.sleep ?? ((ms: number) => delay(ms).then(() => undefined));
  const log = runtime.log ?? ((line: string) => console.log(line));
  const annotate = (level: 'error' | 'warning' | 'notice', title: string, message: string) =>
    log(`::${level} title=${title}::${message.replace(/[\r\n]+/g, ' ')}`);
  const modes: { onFailure: GateMode; onMissing: GateMode } = {
    onFailure: parseGateMode(env.SONARCLOUD_GATE_ON_FAILURE),
    onMissing: parseGateMode(env.SONARCLOUD_GATE_ON_MISSING),
  };

  try {
    return await evaluate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Fail closed: an API or parsing problem must never read as green. While both modes
    // are report-only nothing blocks, so it is reported plainly.
    if (modes.onFailure === 'report' && modes.onMissing === 'report') {
      annotate(
        'warning',
        'SonarCloud gate could not decide (report-only)',
        `${message}. SonarCloud's result on this commit is unknown; read the SonarCloud check yourself.`
      );
      return { exitCode: 0, decision: null, state: null, exception: null };
    }
    annotate('error', 'SonarCloud gate could not decide', message);
    return { exitCode: 1, decision: null, state: null, exception: null };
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
    const waitMs =
      positiveInt(env.SONARCLOUD_GATE_START_WAIT_SECONDS, DEFAULT_START_WAIT_SECONDS) * 1000;
    const minReasonChars = positiveInt(
      env.SONARCLOUD_EXCEPTION_MIN_REASON_CHARS,
      DEFAULT_MIN_REASON_CHARS
    );
    const botList = env.SONARCLOUD_EXCEPTION_BOTS?.trim() || DEFAULT_EXCEPTION_BOTS;
    const allowedBots = new Set(
      botList
        .split(',')
        .map((login) => login.trim())
        .filter(Boolean)
    );
    const jobName = DEFAULT_JOB_NAME;
    const attempts = positiveInt(env.SONARCLOUD_API_ATTEMPTS, DEFAULT_API_ATTEMPTS);
    const retryDelayMs = positiveInt(env.SONARCLOUD_API_RETRY_DELAY_MS, DEFAULT_API_RETRY_DELAY_MS);
    const timeoutMs = positiveInt(env.SONARCLOUD_API_TIMEOUT_MS, DEFAULT_API_TIMEOUT_MS);
    const runId = env.GITHUB_RUN_ID?.trim() || undefined;
    const verdictWaitMs = verdictWaitSeconds(env.SONARCLOUD_GATE_VERDICT_WAIT_SECONDS) * 1000;
    const pollMs =
      Math.max(
        MIN_VERDICT_POLL_SECONDS,
        positiveInt(env.SONARCLOUD_GATE_VERDICT_POLL_SECONDS, MIN_VERDICT_POLL_SECONDS)
      ) * 1000;

    const github = new GitHubReader({
      token: required(env, 'GITHUB_TOKEN'),
      repository: required(env, 'GITHUB_REPOSITORY'),
      apiUrl: env.GITHUB_API_URL,
      timeoutMs,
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
          if (attempt >= attempts) throw error;
          log(
            `API error (attempt ${attempt}/${attempts}): ${error instanceof Error ? error.message : String(error)}; retrying.`
          );
          await sleep(retryDelayMs);
        }
      }
    };

    const readState = async () =>
      classifySonarRuns(
        await withRetry(() => github.listCheckRuns(headSha, identity)),
        headSha,
        identity
      );
    const noVerdictYet = (s: SonarState) => s.kind === 'pending' || s.kind === 'missing';
    let state = await readState();
    // This workflow run's creation: the verdict wait's clock, and the start window's
    // fallback when SonarCloud has no suite. Read at most once.
    let runCreated: Promise<string> | null = null;
    const runCreatedAt = (id: string) => {
      runCreated ??= withRetry(() => github.workflowRunCreatedAt(id));
      return runCreated;
    };
    if (noVerdictYet(state) && runId) {
      const created = await runCreatedAt(runId);
      const deadline = Date.parse(created) + verdictWaitMs;
      // A degraded clock must not silently turn the wait off (rule 74): fail closed.
      if (Number.isNaN(deadline)) {
        throw new Error(`the workflow run's creation time "${created}" is not a date`);
      }
      while (noVerdictYet(state) && now() < deadline) {
        const pause = Math.min(pollMs, deadline - now());
        log(
          `SonarCloud ${state.kind === 'pending' ? 'is still analysing this commit' : 'has not posted a result on this commit'}; reading again in ${Math.ceil(pause / 1000)} s (waiting at most until ${new Date(deadline).toISOString()}).`
        );
        await sleep(pause);
        try {
          state = await readState();
        } catch (error) {
          // A brief API outage mid-wait keeps waiting; only a read that fails at the deadline
          // decides (it fails closed), so a result posted during the outage is not missed.
          if (now() >= deadline) throw error;
          log(
            `Reading SonarCloud's result failed (${error instanceof Error ? error.message : String(error)}); still waiting.`
          );
        }
      }
    }
    // When SonarCloud's chance to run began: the later of the push and the PR's creation
    // (a head pushed long before its PR was opened is analysed when the PR opens). The
    // push is when GitHub created SonarCloud's suite; with no suite at all, this workflow
    // run's creation, which a re-run does not reset.
    let waitStartedAt: string | null = null;
    let exception: ExceptionEvaluation = { grant: null, ignored: [] };
    let readProblem: string | null = null;
    if (state.kind !== 'success') {
      const suiteCreated = await withRetry(() => github.sonarSuiteCreatedAt(headSha, identity));
      const pushed = suiteCreated ?? (runId ? await runCreatedAt(runId) : null);
      waitStartedAt = pushed ? latest(pushed, env.SONARCLOUD_PR_CREATED_AT) : null;

      // Read once per run, and only if a "finding incorrect" comment is examined.
      let findings: Promise<SonarFindingsReport> | null = null;
      const sonarFindings = () => {
        findings ??= withRetry(() =>
          readSonarFindings(
            new SonarCloudReader({
              apiUrl: env.SONARCLOUD_API_URL?.trim() || DEFAULT_SONARCLOUD_API_URL,
              projectKey: sonarProjectKey(env, runtime),
              timeoutMs,
              fetchImpl: runtime.fetchImpl,
            }),
            prNumber
          )
        );
        return findings;
      };
      // A failed read of the comments loses only the exception, never the known result:
      // the verdict is then decided on SonarCloud's state alone, which is not green.
      try {
        const comments = await withRetry(() => github.listComments(prNumber));
        exception = await evaluateException(comments, {
          headSha,
          state,
          waitStartedAt,
          now: now(),
          waitMs,
          minReasonChars,
          allowedBots,
          permissionOf: (login) => withRetry(() => github.permissionOf(login)),
          sonarFindings,
        });
      } catch (error) {
        readProblem = error instanceof Error ? error.message : String(error);
        exception = { grant: null, ignored: [] };
      }
    }
    const waited = waitStartedAt === null ? null : now() - Date.parse(waitStartedAt);
    const decision = decide(state, exception.grant, modes, {
      minutesWaited: waited === null ? null : Math.max(0, Math.floor(waited / 60_000)),
      skipped: state.kind === 'missing' && waited !== null && waited >= waitMs,
    });

    let jobId: number | null = null;
    if (decision.verdict !== 'pass' && runId) {
      jobId = await github.jobIdByName(runId, jobName).catch(() => null);
    }
    const summary = renderSummary({
      headSha,
      state,
      waitStartedAt,
      decision,
      exception,
      rerun: rerunHelp(runId, jobId, jobName),
      help: exceptionHelp(Math.round(waitMs / 60_000), minReasonChars, botList),
      readProblem,
    }).join('\n');
    // The summary quotes comment text; stop workflow-command parsing while it is printed.
    const stopToken = randomUUID();
    log(`::stop-commands::${stopToken}`);
    log(summary);
    log(`::${stopToken}::`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);

    for (const item of exception.ignored) {
      annotate('warning', 'SonarCloud exception ignored', `${item.login}: ${item.why}`);
    }
    if (readProblem) {
      annotate('warning', 'SonarCloud exception comments could not be read', readProblem);
    }
    const outcome = (exitCode: 0 | 1): GateOutcome => ({ exitCode, decision, state, exception });
    switch (decision.verdict) {
      case 'pass':
        return outcome(0);
      case 'pass-with-exception':
        annotate('notice', 'SonarCloud exception', decision.headline);
        return outcome(0);
      case 'report':
        annotate(
          'warning',
          'SonarCloud (report-only)',
          `${decision.headline} This job only warns for now, so CI will not stop the merge, but SonarCloud is not green on this commit: do not merge without fixing it or an accepted "SonarCloud exception:" comment.`
        );
        return outcome(0);
      case 'block':
        annotate('error', 'SonarCloud blocks this merge', decision.headline);
        return outcome(1);
    }
  }
}

function sonarProjectKey(env: NodeJS.ProcessEnv, runtime: GateRuntime): string {
  const fromEnv = env.SONARCLOUD_PROJECT_KEY?.trim();
  if (fromEnv) return fromEnv;
  const read =
    runtime.readSonarProperties ?? (() => readFileSync('sonar-project.properties', 'utf8'));
  const key = /^sonar\.projectKey=(.+)$/m.exec(read())?.[1]?.trim();
  if (!key) {
    throw new Error(
      'no SonarCloud project key (SONARCLOUD_PROJECT_KEY or sonar-project.properties)'
    );
  }
  return key;
}

const isDirectExecution =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  const outcome = await runSonarcloudGate({ env: process.env });
  process.exitCode = outcome.exitCode;
}
