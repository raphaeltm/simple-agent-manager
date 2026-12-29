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
import { describe, expect, it } from 'vitest';

import { loadWorkflow } from './ci-job-simulator';
import {
  comment,
  failedRun,
  findingIncorrect,
  type GitHubState,
  MINUTE,
  runGate,
  sonarRun,
  T0,
} from './sonarcloud-gate-test-helpers';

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
    ['an app account not on the allowed list', { login: 'coderabbitai', type: 'Bot' }],
    ['a user with read permission only', { login: 'outsider', type: 'User' }],
  ])('still fails when the same exception is written by %s', async (_name, author) => {
    const result = await runGate(redWithException(author), shippedSwitches());
    expect(result.exitCode).toBe(1);
    expect(result.decision?.verdict).toBe('block');
    // Liveness: the job read the comment and says why it did not count.
    expect(result.output).toContain(author.login);
  });

  it('only warns when SonarCloud posted no result at all', async () => {
    const result = await runGate({ runs: [] }, shippedSwitches(), T0 + 120 * MINUTE);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('::warning title=SonarCloud (report-only)::');
  });

  it('control: a green head passes', async () => {
    const result = await runGate({ runs: [sonarRun()] }, shippedSwitches());
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('pass');
  });
});
