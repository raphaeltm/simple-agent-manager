/**
 * The bounded verdict wait of the SonarCloud head gate (`runSonarcloudGate`).
 *
 * On a quiet queue the gate job can start before SonarCloud has finished: 3 of 45 ready-PR
 * heads on 2026-12-28 were still being analysed when the job would have started, and all
 * three ended green. Deciding at once would block good PRs on "not finished yet". These
 * tests drive the real entry point against the fake services with a controlled clock (the
 * fake sleep advances it; nothing really sleeps), and the fake's check runs change when the
 * clock reaches a set time, so a verdict can arrive mid-wait.
 */
import { describe, expect, it } from 'vitest';

import {
  comment,
  failedRun,
  MINUTE,
  neverRan,
  runGate,
  runningRun,
  sonarRun,
  T0,
} from './sonarcloud-gate-test-helpers';
import {
  DEFAULT_VERDICT_WAIT_SECONDS,
  MAX_VERDICT_WAIT_SECONDS,
  MIN_VERDICT_POLL_SECONDS,
} from './sonarcloud-verdict-wait';

/** The switches ci.yml ships: a red result blocks, a missing one only warns. */
const SHIPPED = { SONARCLOUD_GATE_ON_FAILURE: 'block', SONARCLOUD_GATE_ON_MISSING: 'report' };
const DEFAULT_WAIT_MS = DEFAULT_VERDICT_WAIT_SECONDS * 1000;
const checkRunReads = (calls: string[]) => calls.filter((c) => c.includes('/check-runs')).length;
const total = (sleeps: number[]) => sleeps.reduce((sum, ms) => sum + ms, 0);

describe('SonarCloud verdict wait', () => {
  it('keeps the default inside the hard ceiling', () => {
    expect(DEFAULT_VERDICT_WAIT_SECONDS).toBeGreaterThan(0);
    expect(DEFAULT_VERDICT_WAIT_SECONDS).toBeLessThanOrEqual(MAX_VERDICT_WAIT_SECONDS);
    expect(MAX_VERDICT_WAIT_SECONDS).toBe(30 * 60);
    expect(MIN_VERDICT_POLL_SECONDS).toBe(30);
  });

  it('passes when a green verdict arrives during the wait', async () => {
    const state = { runs: [runningRun()], runsFrom: [{ at: T0 + 8 * MINUTE, runs: [sonarRun()] }] };
    const result = await runGate(state, SHIPPED, T0 + 3 * MINUTE);
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('pass');
    // Read at minute 3, then every 30 s until the verdict at minute 8.
    expect(total(result.sleeps)).toBe(5 * MINUTE);
    expect(result.sleeps.every((ms) => ms === MIN_VERDICT_POLL_SECONDS * 1000)).toBe(true);
    expect(checkRunReads(result.calls)).toBe(11);
    expect(result.output).toContain(
      'SonarCloud is still analysing this commit; reading again in 30 s'
    );
  });

  it('blocks when a red verdict arrives during the wait', async () => {
    const state = { runs: [], runsFrom: [{ at: T0 + 6 * MINUTE, runs: [failedRun()] }] };
    const result = await runGate(state, SHIPPED, T0 + 2 * MINUTE);
    expect(result.exitCode).toBe(1);
    expect(result.state?.kind).toBe('failure');
    expect(result.output).toContain('SonarCloud quality gate failed on this commit');
    expect(result.output).toContain(
      'has not posted a result on this commit; reading again in 30 s'
    );
    expect(total(result.sleeps)).toBe(4 * MINUTE);
  });

  it('blocks with the re-run command when SonarCloud is still analysing at the limit', async () => {
    const result = await runGate({ runs: [runningRun()] }, SHIPPED, T0 + 3 * MINUTE);
    expect(result.exitCode).toBe(1);
    expect(result.state?.kind).toBe('pending');
    expect(result.output).toContain('SonarCloud is still analysing this commit');
    expect(result.output).toContain('gh run rerun 42 --job 4242');
    // The default limit, reached through the real resolver (no setting), ends the wait.
    expect(total(result.sleeps)).toBe(DEFAULT_WAIT_MS - 3 * MINUTE);
  });

  it('only warns when SonarCloud never posts within the limit (missing stays report)', async () => {
    const result = await runGate({ runs: [] }, SHIPPED, T0 + 1 * MINUTE);
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('report');
    expect(total(result.sleeps)).toBe(DEFAULT_WAIT_MS - 1 * MINUTE);
  });

  it('counts the limit from the workflow run creation, not from the job start', async () => {
    // The run was created at T0 + 10 min; the job starts 15 minutes after that.
    const created = '2026-12-29T10:10:00Z';
    const start = Date.parse(created) + 15 * MINUTE;
    const result = await runGate(
      { runs: [runningRun()], workflowRunCreatedAt: created },
      SHIPPED,
      start
    );
    expect(total(result.sleeps)).toBe(DEFAULT_WAIT_MS - 15 * MINUTE);
    // No commit date is read: the only commit calls are its check runs and suites.
    const commitCalls = result.calls.filter((c) => /\/commits\/[0-9a-f]{40}(\?|$)/.test(c));
    expect(commitCalls).toEqual([]);
  });

  it('does not wait again on a re-run, whose run keeps its original creation time', async () => {
    const result = await runGate({ runs: [runningRun()] }, SHIPPED, T0 + 90 * MINUTE);
    expect(result.sleeps).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(checkRunReads(result.calls)).toBe(1);
  });

  it.each([
    ['a posted red', failedRun(), 1],
    ['a posted green', sonarRun(), 0],
    ['a run that ended without a verdict', sonarRun({ conclusion: 'cancelled' }), 1],
  ])('decides %s at once, without waiting', async (_name, run, exitCode) => {
    const result = await runGate({ runs: [run] }, SHIPPED, T0 + 1 * MINUTE);
    expect(result.sleeps).toEqual([]);
    expect(checkRunReads(result.calls)).toBe(1);
    expect(result.exitCode).toBe(exitCode);
  });

  it('polls at the configured interval when it is above the floor', async () => {
    const result = await runGate(
      { runs: [runningRun()] },
      { ...SHIPPED, SONARCLOUD_GATE_VERDICT_POLL_SECONDS: '60' },
      T0 + 5 * MINUTE
    );
    expect(result.sleeps.every((ms) => ms === 60_000)).toBe(true);
    expect(total(result.sleeps)).toBe(DEFAULT_WAIT_MS - 5 * MINUTE);
  });

  it('keeps waiting through a brief API outage and still gets the verdict', async () => {
    const state = {
      runs: [runningRun()],
      checkRunsDown: [{ from: T0 + 5 * MINUTE, to: T0 + 6 * MINUTE }],
      runsFrom: [{ at: T0 + 8 * MINUTE, runs: [failedRun()] }],
    };
    const result = await runGate(state, SHIPPED, T0 + 3 * MINUTE);
    expect(result.exitCode).toBe(1);
    expect(result.state?.kind).toBe('failure');
    expect(result.output).toContain('still waiting');
  });

  it('fails closed when the read at the deadline fails, rather than warning on a stale "missing"', async () => {
    const state = { runs: [], checkRunsDown: [{ from: T0 + 24 * MINUTE, to: T0 + 60 * MINUTE }] };
    const result = await runGate(state, SHIPPED, T0 + 1 * MINUTE);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('::error title=SonarCloud gate could not decide::');
  });

  it("fails closed when the run's creation time is not a date", async () => {
    const result = await runGate(
      { runs: [], workflowRunCreatedAt: 'not a date' },
      SHIPPED,
      T0 + 1 * MINUTE
    );
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('is not a date');
    expect(result.sleeps).toEqual([]);
  });

  it('accepts a "never ran" exception once the wait has carried the head past the start window', async () => {
    const state = {
      runs: [],
      comments: [comment({ login: 'simple-agent-manager', type: 'Bot', body: neverRan() })],
    };
    // Both switches block here, so only the exception can pass it.
    const result = await runGate(state, {}, T0 + 1 * MINUTE);
    expect(total(result.sleeps)).toBe(DEFAULT_WAIT_MS - 1 * MINUTE);
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('pass-with-exception');
  });

  it('clamps a wait above the ceiling and a poll below the floor', async () => {
    const result = await runGate(
      { runs: [runningRun()] },
      {
        ...SHIPPED,
        SONARCLOUD_GATE_VERDICT_WAIT_SECONDS: '7200',
        SONARCLOUD_GATE_VERDICT_POLL_SECONDS: '5',
      },
      T0 + 1 * MINUTE
    );
    expect(total(result.sleeps)).toBe(MAX_VERDICT_WAIT_SECONDS * 1000 - 1 * MINUTE);
    expect(Math.min(...result.sleeps)).toBe(MIN_VERDICT_POLL_SECONDS * 1000);
  });
});
