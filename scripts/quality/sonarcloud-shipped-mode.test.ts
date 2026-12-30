/**
 * The SonarCloud head gate as ci.yml actually configures it. The other gate tests pass the
 * switches in explicitly, so they cannot see which mode ships; these read
 * SONARCLOUD_GATE_ON_FAILURE and SONARCLOUD_GATE_ON_MISSING from the real workflow step and
 * drive the real entry point with exactly those values.
 *
 * Shipped decision (2026-12-29): a red result blocks the merge unless an exception is
 * accepted; a missing result only warns, because SonarCloud skips about a quarter of pushes
 * (scripts/quality/README.md, "Measurements").
 *
 * Issue keys here are synthetic. Never paste a real SonarCloud key: the secret scan reads
 * one as a generic API key.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { loadWorkflow } from './ci-job-simulator';
import {
  comment,
  failedRun,
  findingIncorrect,
  type GitHubState,
  MINUTE,
  runGate,
  runningRun,
  sonarRun,
  T0,
} from './sonarcloud-gate-test-helpers';
import { MAX_VERDICT_WAIT_SECONDS } from './sonarcloud-verdict-wait';

function shippedSwitches(): Record<string, string> {
  const step = loadWorkflow().jobs.sonarcloud!.steps!.find(
    (s) => s.run === 'pnpm quality:sonarcloud-head'
  );
  if (!step?.env) throw new Error('ci.yml has no SonarCloud gate step with env');
  return {
    SONARCLOUD_GATE_ON_FAILURE: String(step.env.SONARCLOUD_GATE_ON_FAILURE),
    SONARCLOUD_GATE_ON_MISSING: String(step.env.SONARCLOUD_GATE_ON_MISSING),
  };
}

const LINES = [
  'new_security_rating: fails only because of the finding below, answered on its own line',
  'ISSUE-SHIP: the flagged call reads a path already confined to the working tree above it',
];

function redWithException(author: { login: string; type: string }): GitHubState {
  return {
    runs: [failedRun()],
    comments: [comment({ ...author, body: findingIncorrect(LINES) })],
    permissions: { outsider: 'read' },
    sonar: {
      conditions: [{ metricKey: 'new_security_rating' }],
      issues: { VULNERABILITY: [{ key: 'ISSUE-SHIP', rule: 'gosecurity:S2083' }] },
    },
  };
}

describe('the gate as ci.yml ships it', () => {
  it('blocks on a red result and warns on a missing one', () => {
    expect(shippedSwitches()).toEqual({
      SONARCLOUD_GATE_ON_FAILURE: 'block',
      SONARCLOUD_GATE_ON_MISSING: 'report',
    });
  });

  it('fails the job on a red head with no exception (the 2026-12-29 incident)', async () => {
    const result = await runGate({ runs: [failedRun()] }, shippedSwitches());
    expect(result.exitCode).toBe(1);
    expect(result.decision?.verdict).toBe('block');
    expect(result.output).toContain('SonarCloud blocks this merge');
    expect(result.output).toContain('quality gate failed');
  });

  it('passes a red head whose "finding incorrect" exception is accepted', async () => {
    const result = await runGate(
      redWithException({ login: 'simple-agent-manager', type: 'Bot' }),
      shippedSwitches()
    );
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('pass-with-exception');
    expect(result.output).toContain(
      '"finding incorrect" exception written by simple-agent-manager'
    );
  });

  it.each([
    [
      'an app account not on the allowed list',
      { login: 'coderabbitai', type: 'Bot' },
      'is an app account that is not allowed',
    ],
    [
      'a user with read permission only',
      { login: 'outsider', type: 'User' },
      'has read permission',
    ],
  ])('still fails when the same exception is written by %s', async (_name, author, why) => {
    const result = await runGate(redWithException(author), shippedSwitches());
    expect(result.exitCode).toBe(1);
    expect(result.decision?.verdict).toBe('block');
    // The job read the comment and refused it for this reason, not another.
    expect(result.exception?.ignored[0]?.login).toBe(author.login);
    expect(result.exception?.ignored[0]?.why).toContain(why);
  });

  // Fail closed: under `block`, a head without a verdict yet, or one SonarCloud ended without
  // a verdict, is not passed. An analysis still running may still end red (the 2026-12-29
  // incident was a merge on a result nobody had seen). Each clears by re-running the job.
  it.each([
    ['still being analysed', runningRun(), 'still analysing'],
    ['ended without a verdict (cancelled)', sonarRun({ conclusion: 'cancelled' }), 'not success'],
  ])('fails the job on a head %s', async (_name, run, text) => {
    const result = await runGate({ runs: [run] }, shippedSwitches());
    expect(result.exitCode).toBe(1);
    expect(result.decision?.verdict).toBe('block');
    expect(result.output).toContain(text);
    expect(result.output).toContain('gh run rerun 42 --job 4242');
  });

  it('fails the job when GitHub cannot say what SonarCloud reported', async () => {
    const result = await runGate({ runs: [sonarRun()], failingRunCalls: 99 }, shippedSwitches());
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('::error title=SonarCloud gate could not decide::');
  });

  it('clears a red head with no push: post the exception, then re-run the same job', async () => {
    // The gate reads the PR's comments when it runs, so the re-run of the same CI run on the
    // same head sees a comment posted after the first attempt failed.
    const state: GitHubState = {
      runs: [failedRun()],
      comments: [],
      sonar: redWithException({ login: 'simple-agent-manager', type: 'Bot' }).sonar,
    };
    const first = await runGate(state, shippedSwitches(), T0 + MINUTE);
    expect(first.exitCode).toBe(1);
    expect(first.decision?.verdict).toBe('block');
    expect(first.output).toContain('gh run rerun 42 --job 4242');

    state.comments = [
      comment({
        login: 'simple-agent-manager',
        type: 'Bot',
        body: findingIncorrect(LINES),
        createdAt: '2026-12-29T10:30:00Z',
      }),
    ];
    const rerun = await runGate(state, shippedSwitches(), T0 + 31 * MINUTE);
    expect(rerun.exitCode).toBe(0);
    expect(rerun.decision?.verdict).toBe('pass-with-exception');
  });

  it('only warns when SonarCloud posted no result at all, and says so differently', async () => {
    const result = await runGate({ runs: [] }, shippedSwitches(), T0 + 120 * MINUTE);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('::warning title=SonarCloud (report-only)::');
    // "Never analysed" must not read like "analysed and failed".
    expect(result.output).toContain('SonarCloud has not analysed this commit');
    expect(result.output).not.toContain('quality gate failed');
  });

  it('control: a green head passes', async () => {
    const result = await runGate({ runs: [sonarRun()] }, shippedSwitches());
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('pass');
  });

  it('has nothing in ci.yml or package.json that turns the block back into a warning', () => {
    const job = loadWorkflow().jobs.sonarcloud!;
    expect(job).not.toHaveProperty('continue-on-error');
    const steps = job.steps!.filter((s) => s.run === 'pnpm quality:sonarcloud-head');
    expect(steps).toHaveLength(1);
    expect(steps[0]!.if).toBeUndefined();
    expect(steps[0]).not.toHaveProperty('continue-on-error');
    // Only the two switches are literal SONARCLOUD_* settings; an added allowed app or a
    // longer start window would change what the tests above prove.
    const literals = Object.fromEntries(
      Object.entries(steps[0]!.env ?? {}).filter(
        ([key, value]) => key.startsWith('SONARCLOUD_') && !String(value).includes('${{')
      )
    );
    expect(literals).toEqual(shippedSwitches());
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts['quality:sonarcloud-head']).toBe(
      'tsx scripts/quality/check-sonarcloud-head.ts'
    );
  });

  it('gives the job time to finish the longest verdict wait before it is killed', () => {
    const job = loadWorkflow().jobs.sonarcloud! as { 'timeout-minutes'?: number };
    // A job killed mid-wait ends as a failure with none of the gate's wording.
    expect(job['timeout-minutes']).toBeGreaterThanOrEqual(MAX_VERDICT_WAIT_SECONDS / 60 + 5);
  });
});
