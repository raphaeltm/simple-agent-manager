/**
 * Behavioral tests for the SonarCloud head gate without an exception: which SonarCloud
 * results pass, report or block, how a missing result is worded, and that the job fails
 * closed. Exceptions are in `sonarcloud-exception.test.ts`. Both drive the real entry
 * point against fake services (`sonarcloud-gate-test-helpers.ts`).
 */
import { describe, expect, it } from 'vitest';

import {
  AGENT_APP,
  comment,
  failedRun,
  type GitHubState,
  JOB_ID,
  MINUTE,
  neverRan,
  OLDER,
  REPORT,
  runGate,
  runningRun,
  SONAR_APP,
  sonarRun,
  T0,
} from './sonarcloud-gate-test-helpers';
import { parseGateMode } from './sonarcloud-head-gate';

describe('the 2026-12-29 incident: a red SonarCloud result on the head', () => {
  it('fails the gate when SonarCloud failed on the exact head commit', async () => {
    const result = await runGate({ runs: [failedRun()] });
    expect(result.exitCode).toBe(1);
    expect(result.decision?.verdict).toBe('block');
    expect(result.output).toContain('SonarCloud quality gate failed on this commit');
    expect(result.output).toContain('::error title=SonarCloud blocks this merge::');
  });

  it('control: passes when SonarCloud passed on the head, reading nothing else', async () => {
    const result = await runGate({ runs: [sonarRun()] });
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('pass');
    // Liveness: the summary names the run it judged.
    expect(result.output).toContain('check run 100');
    expect(result.output).toContain('completed 2026-12-29T10:08:40Z');
    expect(result.calls).toHaveLength(1);
  });

  it('report mode warns on the same red result instead of failing', async () => {
    const result = await runGate({ runs: [failedRun()] }, { SONARCLOUD_GATE_ON_FAILURE: 'report' });
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('report');
    expect(result.output).toContain('::warning title=SonarCloud (report-only)::');
  });

  it('treats a non-success, non-failure conclusion as not green', async () => {
    const result = await runGate({ runs: [sonarRun({ conclusion: 'neutral' })] });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('its result is "neutral", not success');
  });

  it('judges the newest SonarCloud run when the commit was analysed twice', async () => {
    const reanalysed = [failedRun({ id: 100 }), sonarRun({ id: 101 })];
    expect((await runGate({ runs: reanalysed })).exitCode).toBe(0);
    const regressed = [sonarRun({ id: 100 }), failedRun({ id: 101 })];
    expect((await runGate({ runs: regressed })).exitCode).toBe(1);
  });

  it('a newer run without a verdict (cancelled, running) cannot hide a completed failure', async () => {
    for (const newer of [sonarRun({ id: 101, conclusion: 'cancelled' }), runningRun({ id: 101 })]) {
      const result = await runGate({ runs: [failedRun({ id: 100 }), newer] });
      expect(result.state?.kind).toBe('failure');
      expect(result.exitCode).toBe(1);
    }
    // Control: with no verdict at all, the newest run decides.
    const noVerdict = [sonarRun({ id: 100, conclusion: 'cancelled' }), runningRun({ id: 101 })];
    expect((await runGate({ runs: noVerdict })).state?.kind).toBe('pending');
  });

  it('an older success does not outrank a newer run without a verdict', async () => {
    for (const [newer, kind] of [
      [runningRun({ id: 101 }), 'pending'],
      [sonarRun({ id: 101, conclusion: 'cancelled' }), 'not-green'],
    ] as const) {
      const result = await runGate({ runs: [sonarRun({ id: 100 }), newer] });
      expect(result.state?.kind).toBe(kind);
      expect(result.exitCode).toBe(1);
    }
    // Control: once the re-analysis succeeds, the head is green.
    expect((await runGate({ runs: [sonarRun({ id: 100 }), sonarRun({ id: 101 })] })).exitCode).toBe(
      0
    );
  });

  it('prints the exact command that re-runs this job', async () => {
    const result = await runGate({ runs: [failedRun()] });
    expect(result.output).toContain(`gh run rerun 42 --job ${JOB_ID}`);
  });

  it('falls back to instructions when the job id cannot be found', async () => {
    const result = await runGate({ runs: [failedRun()] }, { GITHUB_RUN_ID: undefined });
    expect(result.output).toContain('gh run view <run-id> --json jobs');
    expect(result.exitCode).toBe(1);
  });
});

describe('a check run that only looks like SonarCloud', () => {
  it('ignores a green run with the SonarCloud name created by another app', async () => {
    const forged = sonarRun({ id: 200, app: AGENT_APP });
    const result = await runGate({ runs: [failedRun({ id: 100 }), forged] });
    expect(result.exitCode).toBe(1);
    expect(result.decision?.verdict).toBe('block');
  });

  it('reports missing when the only green run comes from another app', async () => {
    const result = await runGate({ runs: [sonarRun({ app: AGENT_APP })] });
    expect(result.exitCode).toBe(1);
    expect(result.state?.kind).toBe('missing');
  });

  it('ignores a green run from the SonarCloud app under a different check name', async () => {
    const result = await runGate({
      runs: [failedRun({ id: 100 }), sonarRun({ id: 201, name: 'Other check' })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.state?.kind).toBe('failure');
  });

  it.each([
    ['the SonarCloud app id with another slug', { id: SONAR_APP.id, slug: 'look-alike' }],
    ['the SonarCloud slug with another app id', { id: 4242, slug: SONAR_APP.slug }],
  ])('requires both app id and slug: ignores a green run with %s', async (_, app) => {
    const result = await runGate({ runs: [failedRun({ id: 100 }), sonarRun({ id: 202, app })] });
    expect(result.exitCode).toBe(1);
    expect(result.state?.kind).toBe('failure');
  });

  it('ignores a SonarCloud run for a different commit', async () => {
    const result = await runGate({ runs: [sonarRun({ head_sha: OLDER })] });
    expect(result.state?.kind).toBe('missing');
    expect(result.exitCode).toBe(1);
  });
});

describe('no SonarCloud result on the head', () => {
  it('fails with a plainly worded skipped-result message 20+ minutes after the push', async () => {
    const result = await runGate({ runs: [] }, {}, T0 + 120 * MINUTE);
    expect(result.exitCode).toBe(1);
    expect(result.state?.kind).toBe('missing');
    expect(result.output).toContain(
      'SonarCloud has not analysed this commit: no SonarCloud result 120 minutes after SonarCloud could start'
    );
    expect(result.output).toContain('this is not a finding against your code');
    expect(result.output).toContain('SonarCloud exception: never ran');
  });

  it('says "not started yet" inside the start window, and decides without waiting', async () => {
    const result = await runGate({ runs: [] }, {}, T0 + 5 * MINUTE);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(
      'SonarCloud has not started on this commit yet (5 minutes after SonarCloud could start)'
    );
    expect(result.output).toContain('re-run this job');
    expect(result.sleeps).toEqual([]);
  });

  it('never sleeps on the runner: one read of the check runs decides', async () => {
    const result = await runGate({ runs: [runningRun()] });
    expect(result.sleeps).toEqual([]);
    expect(result.calls.filter((call) => call.includes('/check-runs'))).toHaveLength(1);
  });

  it('a run still in progress is not green, and falls under the failure switch', async () => {
    const running = { runs: [runningRun()] };
    const blocked = await runGate(running, { SONARCLOUD_GATE_ON_MISSING: 'report' });
    expect(blocked.exitCode).toBe(1);
    expect(blocked.state?.kind).toBe('pending');
    expect(blocked.output).toContain('SonarCloud is still analysing this commit');
    const reported = await runGate(running, { SONARCLOUD_GATE_ON_FAILURE: 'report' });
    expect(reported.exitCode).toBe(0);
  });

  it('with no SonarCloud suite, measures from the workflow run creation', async () => {
    const result = await runGate(
      { runs: [], suiteCreatedAt: null, workflowRunCreatedAt: '2026-12-29T10:30:00Z' },
      {},
      T0 + 60 * MINUTE
    );
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('no SonarCloud result 30 minutes after SonarCloud could start');
    expect(result.output).toContain('chance to run began: 2026-12-29T10:30:00Z');
  });

  it('says it cannot tell when SonarCloud could start if no clock is available', async () => {
    const result = await runGate(
      { runs: [], suiteCreatedAt: null },
      { GITHUB_RUN_ID: undefined },
      T0 + 60 * MINUTE
    );
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('the job cannot tell when SonarCloud could start');
  });

  it('report mode warns on a missing result instead of failing', async () => {
    const result = await runGate(
      { runs: [] },
      { SONARCLOUD_GATE_ON_MISSING: 'report' },
      T0 + 120 * MINUTE
    );
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('report');
    expect(result.output).toContain('::warning title=SonarCloud (report-only)::');
  });

  it('keeps the two switches independent', async () => {
    const env = { SONARCLOUD_GATE_ON_FAILURE: 'block', SONARCLOUD_GATE_ON_MISSING: 'report' };
    expect((await runGate({ runs: [] }, env, T0 + 120 * MINUTE)).exitCode).toBe(0);
    expect((await runGate({ runs: [failedRun()] }, env)).exitCode).toBe(1);
  });
});

describe('report-only is inert', () => {
  const FORGED = comment({ login: 'coderabbitai', type: 'Bot', body: neverRan() });

  it.each([
    ['green', { runs: [sonarRun()] }],
    ['red', { runs: [failedRun()] }],
    ['neutral', { runs: [sonarRun({ conclusion: 'neutral' })] }],
    ['still running', { runs: [runningRun()] }],
    ['skipped', { runs: [] }],
    ['no suite', { runs: [], suiteCreatedAt: null }],
    ['red with a forged exception', { runs: [failedRun()], comments: [FORGED] }],
    ['GitHub API down', { runs: [], failingRunCalls: 10 }],
    ['GitHub rate-limited', { runs: [failedRun()], commentsFailure: { status: 429 } }],
  ] as Array<[string, GitHubState]>)('exits 0 when the head is %s', async (name, state) => {
    const result = await runGate(state, REPORT, T0 + 120 * MINUTE);
    expect(result.exitCode).toBe(0);
    expect(result.output).not.toContain('::error');
    // Liveness: report mode still says plainly what it saw.
    if (name !== 'green') expect(result.output).toContain('::warning');
  });

  it('control: a green head gives no warning', async () => {
    const result = await runGate({ runs: [sonarRun()] }, REPORT);
    expect(result.output).not.toContain('::warning');
    expect(result.decision?.verdict).toBe('pass');
  });

  it('exits 0 on a malformed head SHA too', async () => {
    const result = await runGate({ runs: [] }, { ...REPORT, SONARCLOUD_HEAD_SHA: 'nope' });
    expect(result.exitCode).toBe(0);
  });
});

describe('fails closed', () => {
  it('blocks when the GitHub API keeps failing, and says it could not decide', async () => {
    const result = await runGate({ runs: [], failingRunCalls: 10 });
    expect(result.exitCode).toBe(1);
    expect(result.decision).toBeNull();
    expect(result.output).toContain('::error title=SonarCloud gate could not decide::');
    expect(result.output).toContain('HTTP 502');
  });

  it('retries a transient API error briefly', async () => {
    const result = await runGate({ runs: [sonarRun()], failingRunCalls: 2 });
    expect(result.exitCode).toBe(0);
    expect(result.sleeps).toEqual([5000, 5000]);
  });

  it('names a GitHub rate limit; a failed read of the comments keeps the known red result', async () => {
    const limited = { status: 403, headers: { 'x-ratelimit-remaining': '0' } };
    const blocked = await runGate({ runs: [failedRun()], commentsFailure: limited });
    expect(blocked.exitCode).toBe(1);
    expect(blocked.state?.kind).toBe('failure');
    expect(blocked.output).toContain('HTTP 403 (rate limit reached)');
    expect(blocked.output).toContain('The exception comments could not be checked');
    const reported = await runGate({ runs: [failedRun()], commentsFailure: limited }, REPORT);
    expect(reported.exitCode).toBe(0);
    // Report mode names the red result it knows, not "unknown".
    expect(reported.output).toContain('SonarCloud quality gate failed on this commit');
    expect(reported.output).toContain('::warning title=SonarCloud (report-only)::');
  });

  it("names GitHub GraphQL's rate limit (HTTP 200 with a RATE_LIMITED error)", async () => {
    const result = await runGate({ runs: [failedRun()], commentsGraphqlError: 'RATE_LIMITED' });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('returned errors (rate limit reached)');
  });

  it('blocks on an API failure when only one switch is block (report needs both)', async () => {
    for (const env of [
      { SONARCLOUD_GATE_ON_FAILURE: 'block', SONARCLOUD_GATE_ON_MISSING: 'report' },
      { SONARCLOUD_GATE_ON_FAILURE: 'report', SONARCLOUD_GATE_ON_MISSING: 'block' },
    ]) {
      const result = await runGate({ runs: [], failingRunCalls: 10 }, env);
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain('::error title=SonarCloud gate could not decide::');
    }
  });

  it('still prints a re-run command when the job id cannot be looked up', async () => {
    const result = await runGate({ runs: [failedRun()], jobsDown: true });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('gh run view <run-id> --json jobs');
  });

  it('rejects an abbreviated head SHA', async () => {
    const result = await runGate({ runs: [sonarRun()] }, { SONARCLOUD_HEAD_SHA: 'aaaaaaa' });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('full 40-character commit SHA');
  });

  it.each([
    ['report', 'report'],
    [' Report ', 'report'],
    ['block', 'block'],
    ['', 'block'],
    [undefined, 'block'],
    ['reprot', 'block'],
  ])('reads switch value %j as %s', (value, mode) => {
    expect(parseGateMode(value)).toBe(mode);
  });
});
