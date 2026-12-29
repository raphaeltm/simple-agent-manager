/**
 * Behavioral tests for the SonarCloud head gate.
 *
 * Every case runs the real entry point (`runSonarcloudGate`) with the real GitHub client
 * against a fake GitHub API that answers the same REST and GraphQL calls GitHub does.
 * Nothing below hands the verdict in: each test sets up GitHub's state (check runs,
 * check suites, reviews, permissions) and asserts what CI would do with it.
 *
 * The fake deliberately ignores the `app_id` and `check_name` query filters and returns
 * every run it holds, so the client-side identity checks are exercised as if the server
 * filter were absent.
 */
import { describe, expect, it } from 'vitest';

import { runSonarcloudGate } from './check-sonarcloud-head';
import { parseGateMode } from './sonarcloud-head-gate';

const HEAD = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);
const SONAR_APP = { id: 12526, slug: 'sonarqubecloud' };
const AGENT_APP = { id: 999, slug: 'simple-agent-manager' };
const PUSHED_AT = '2026-12-29T10:00:00Z';
const T0 = Date.parse(PUSHED_AT);

type Run = Record<string, unknown>;

function sonarRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 100,
    name: 'SonarCloud Code Analysis',
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-12-29T10:00:20Z',
    completed_at: '2026-12-29T10:08:40Z',
    html_url: 'https://github.com/o/r/runs/100',
    details_url: 'https://sonarcloud.io/dashboard?id=x&pullRequest=1',
    head_sha: HEAD,
    app: SONAR_APP,
    output: { title: 'Quality Gate passed' },
    ...overrides,
  };
}

const failedRun = (overrides: Partial<Run> = {}) =>
  sonarRun({ conclusion: 'failure', output: { title: 'Quality Gate failed' }, ...overrides });

interface ReviewFixture {
  login: string;
  type?: 'User' | 'Bot';
  state?: string;
  body?: string;
  commit?: string;
  editor?: string | null;
  edited?: boolean;
  submittedAt?: string;
}

function review(r: ReviewFixture) {
  return {
    url: `https://github.com/o/r/pull/1#review-${r.login}`,
    state: r.state ?? 'APPROVED',
    body: r.body ?? 'SonarCloud exception: the flagged regex is not user-controlled',
    submittedAt: r.submittedAt ?? '2026-12-29T11:00:00Z',
    lastEditedAt: r.edited ? '2026-12-29T11:05:00Z' : null,
    author: { login: r.login, __typename: r.type ?? 'User' },
    editor: r.edited ? (r.editor === null ? null : { login: r.editor ?? r.login }) : null,
    commit: { oid: r.commit ?? HEAD },
  };
}

interface GitHubState {
  /** Check-run lists returned on successive polls; the last one repeats. */
  runs: Run[][];
  suiteCreatedAt?: string | null;
  reviews?: ReturnType<typeof review>[];
  permissions?: Record<string, string>;
  /** Number of initial check-run calls that fail with HTTP 502. */
  failingRunCalls?: number;
}

function fakeGitHub(state: GitHubState) {
  const calls: string[] = [];
  let runCalls = 0;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname === `/repos/o/r/commits/${HEAD}/check-runs`) {
      runCalls += 1;
      if (runCalls <= (state.failingRunCalls ?? 0)) return json({ message: 'bad gateway' }, 502);
      return json({ check_runs: state.runs[Math.min(runCalls - 1, state.runs.length - 1)] });
    }
    if (url.pathname === `/repos/o/r/commits/${HEAD}/check-suites`) {
      const created = state.suiteCreatedAt === undefined ? PUSHED_AT : state.suiteCreatedAt;
      return json({
        check_suites: [
          { created_at: '2026-12-29T09:59:00Z', app: AGENT_APP },
          ...(created ? [{ created_at: created, app: SONAR_APP }] : []),
        ],
      });
    }
    if (url.pathname === '/graphql') {
      return json({
        data: { repository: { pullRequest: { reviews: { nodes: state.reviews ?? [] } } } },
      });
    }
    const permission = /^\/repos\/o\/r\/collaborators\/([^/]+)\/permission$/.exec(url.pathname);
    if (permission) {
      const login = decodeURIComponent(permission[1]!);
      return json({ permission: state.permissions?.[login] ?? 'none' });
    }
    return json({ message: 'not found' }, 404);
  };
  return { fetchImpl, calls };
}

async function run(state: GitHubState, env: Record<string, string> = {}, startAt = T0 + 60_000) {
  const github = fakeGitHub(state);
  let clock = startAt;
  const lines: string[] = [];
  const sleeps: number[] = [];
  const outcome = await runSonarcloudGate({
    env: {
      GITHUB_TOKEN: 'test-token',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_API_URL: 'https://api.github.test',
      SONARCLOUD_HEAD_SHA: HEAD,
      SONARCLOUD_PR_NUMBER: '1',
      SONARCLOUD_GATE_ON_FAILURE: 'block',
      SONARCLOUD_GATE_ON_MISSING: 'block',
      ...env,
    },
    fetchImpl: github.fetchImpl,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    log: (line) => lines.push(line),
  });
  return { ...outcome, lines, output: lines.join('\n'), sleeps, calls: github.calls };
}

describe('the 2026-12-29 incident: a red SonarCloud result on the head', () => {
  it('fails the gate when SonarCloud failed on the exact head commit', async () => {
    const result = await run({ runs: [[failedRun()]] });
    expect(result.exitCode).toBe(1);
    expect(result.decision?.verdict).toBe('block');
    expect(result.output).toContain('SonarCloud quality gate failed on this commit');
    expect(result.output).toContain('::error title=SonarCloud blocks this merge::');
  });

  it('control: passes when SonarCloud passed on the head, without reading reviews', async () => {
    const result = await run({ runs: [[sonarRun()]] });
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('pass');
    // Liveness: the summary names the run it judged.
    expect(result.output).toContain('check run 100');
    expect(result.output).toContain('completed 2026-12-29T10:08:40Z');
    expect(result.calls).not.toContain('POST /graphql');
  });

  it('report mode warns on the same red result instead of failing', async () => {
    const result = await run({ runs: [[failedRun()]] }, { SONARCLOUD_GATE_ON_FAILURE: 'report' });
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('report');
    expect(result.output).toContain('::warning title=SonarCloud (report-only)::');
  });

  it('treats a non-success, non-failure conclusion as not green', async () => {
    const result = await run({ runs: [[sonarRun({ conclusion: 'neutral' })]] });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('its result is "neutral", not success');
  });

  it('judges the newest SonarCloud run when the commit was analysed twice', async () => {
    const reanalysed = [failedRun({ id: 100 }), sonarRun({ id: 101 })];
    expect((await run({ runs: [reanalysed] })).exitCode).toBe(0);
    const regressed = [sonarRun({ id: 100 }), failedRun({ id: 101 })];
    expect((await run({ runs: [regressed] })).exitCode).toBe(1);
  });
});

describe('a check run that only looks like SonarCloud', () => {
  it('ignores a green run with the SonarCloud name created by another app', async () => {
    const forged = sonarRun({ id: 200, app: AGENT_APP });
    const result = await run({ runs: [[failedRun({ id: 100 }), forged]] });
    expect(result.exitCode).toBe(1);
    expect(result.decision?.verdict).toBe('block');
  });

  it('reports missing when the only green run comes from another app', async () => {
    const result = await run({ runs: [[sonarRun({ app: AGENT_APP })]] });
    expect(result.exitCode).toBe(1);
    expect(result.state?.kind).toBe('missing');
  });

  it('ignores a green run from the SonarCloud app under a different check name', async () => {
    const result = await run({
      runs: [[failedRun({ id: 100 }), sonarRun({ id: 201, name: 'Other check' })]],
    });
    expect(result.exitCode).toBe(1);
    expect(result.state?.kind).toBe('failure');
  });

  it.each([
    ['the SonarCloud app id with another slug', { id: SONAR_APP.id, slug: 'look-alike' }],
    ['the SonarCloud slug with another app id', { id: 4242, slug: SONAR_APP.slug }],
  ])('requires both app id and slug: ignores a green run with %s', async (_, app) => {
    const result = await run({ runs: [[failedRun({ id: 100 }), sonarRun({ id: 202, app })]] });
    expect(result.exitCode).toBe(1);
    expect(result.state?.kind).toBe('failure');
  });

  it('ignores a SonarCloud run for a different commit', async () => {
    const result = await run({ runs: [[sonarRun({ head_sha: OLDER })]] });
    expect(result.state?.kind).toBe('missing');
    expect(result.exitCode).toBe(1);
  });
});

describe('no SonarCloud result on the head', () => {
  it('fails with a plainly worded skipped-result message 20+ minutes after the push', async () => {
    const result = await run({ runs: [[]] }, {}, T0 + 2 * 60 * 60_000);
    expect(result.exitCode).toBe(1);
    expect(result.state?.kind).toBe('missing');
    expect(result.output).toContain(
      'SonarCloud has not analysed this commit: no SonarCloud result 120 minutes after the push'
    );
    expect(result.output).toContain('this is not a finding against your code');
    expect(result.output).toContain('push a new commit');
  });

  it('says "not started yet" inside the start window, and still decides without waiting', async () => {
    const result = await run({ runs: [[]] }, {}, T0 + 5 * 60_000);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(
      'SonarCloud has not started on this commit yet (5 minutes after the push)'
    );
    expect(result.output).toContain('re-run the failed jobs');
    expect(result.sleeps).toEqual([]);
  });

  it('never sleeps on the runner: one read of the check runs decides', async () => {
    const result = await run({
      runs: [[sonarRun({ status: 'in_progress', conclusion: null })], [sonarRun()]],
    });
    expect(result.sleeps).toEqual([]);
    expect(result.calls.filter((call) => call.endsWith('/check-runs'))).toHaveLength(1);
  });

  it('a run still in progress is not green, and falls under the failure switch', async () => {
    const running = [[sonarRun({ status: 'in_progress', conclusion: null })]];
    const blocked = await run({ runs: running }, { SONARCLOUD_GATE_ON_MISSING: 'report' });
    expect(blocked.exitCode).toBe(1);
    expect(blocked.state?.kind).toBe('pending');
    expect(blocked.output).toContain('SonarCloud is still analysing this commit');
    const reported = await run({ runs: running }, { SONARCLOUD_GATE_ON_FAILURE: 'report' });
    expect(reported.exitCode).toBe(0);
  });

  it('treats a commit with no SonarCloud suite at all as skipped', async () => {
    const result = await run({ runs: [[]], suiteCreatedAt: null });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('GitHub has no SonarCloud suite for this commit');
    expect(result.output).toContain('no SonarCloud suite on this commit');
  });

  it('report mode warns on a missing result instead of failing', async () => {
    const result = await run(
      { runs: [[]] },
      { SONARCLOUD_GATE_ON_MISSING: 'report' },
      T0 + 7_200_000
    );
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('report');
    expect(result.output).toContain('::warning title=SonarCloud (report-only)::');
  });

  it('keeps the two switches independent', async () => {
    const env = { SONARCLOUD_GATE_ON_FAILURE: 'block', SONARCLOUD_GATE_ON_MISSING: 'report' };
    expect((await run({ runs: [[]] }, env, T0 + 7_200_000)).exitCode).toBe(0);
    expect((await run({ runs: [[failedRun()]] }, env)).exitCode).toBe(1);
  });
});

describe('report-only is inert', () => {
  const REPORT = { SONARCLOUD_GATE_ON_FAILURE: 'report', SONARCLOUD_GATE_ON_MISSING: 'report' };
  const FORGED_REVIEW = review({ login: 'simple-agent-manager', type: 'Bot' });

  it.each([
    ['green', { runs: [[sonarRun()]] }],
    ['red', { runs: [[failedRun()]] }],
    ['neutral', { runs: [[sonarRun({ conclusion: 'neutral' })]] }],
    ['still running', { runs: [[sonarRun({ status: 'in_progress', conclusion: null })]] }],
    ['skipped', { runs: [[]] }],
    ['no suite', { runs: [[]], suiteCreatedAt: null }],
    ['red with a forged exception', { runs: [[failedRun()]], reviews: [FORGED_REVIEW] }],
    ['GitHub API down', { runs: [[]], failingRunCalls: 10 }],
  ] as Array<[string, GitHubState]>)('exits 0 when the head is %s', async (_, state) => {
    const result = await run(state, REPORT, T0 + 7_200_000);
    expect(result.exitCode).toBe(0);
    expect(result.output).not.toContain('::error');
  });

  it('exits 0 on a malformed head SHA too', async () => {
    const result = await run({ runs: [[]] }, { ...REPORT, SONARCLOUD_HEAD_SHA: 'nope' });
    expect(result.exitCode).toBe(0);
  });
});

describe('the admin exception', () => {
  const ADMIN = 'raphaeltm';
  const permissions = { [ADMIN]: 'admin', writer: 'write' };

  it('passes a red head when the admin approved an exception on that exact commit', async () => {
    const result = await run({
      runs: [[failedRun()]],
      reviews: [review({ login: ADMIN })],
      permissions,
    });
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('pass-with-exception');
    expect(result.output).toContain(
      'exception approved by raphaeltm: the flagged regex is not user-controlled'
    );
    expect(result.output).toContain('::notice title=SonarCloud exception::');
  });

  it('passes a missing result with an exception from a Comment review', async () => {
    const result = await run(
      { runs: [[]], reviews: [review({ login: ADMIN, state: 'COMMENTED' })], permissions },
      {},
      T0 + 7_200_000
    );
    expect(result.exitCode).toBe(0);
  });

  it('accepts an exception the admin edited themselves', async () => {
    const reviews = [review({ login: ADMIN, edited: true, editor: ADMIN })];
    expect((await run({ runs: [[failedRun()]], reviews, permissions })).exitCode).toBe(0);
  });

  it.each([
    [
      'an agent (GitHub App bot) review',
      review({ login: 'simple-agent-manager', type: 'Bot' }),
      'not a person',
    ],
    ['a non-admin person', review({ login: 'writer' }), 'has write permission'],
    [
      'an admin review on an older commit',
      review({ login: ADMIN, commit: OLDER }),
      `not on the head ${HEAD}`,
    ],
    [
      "an admin's review whose text an agent edited",
      review({ login: ADMIN, edited: true, editor: 'simple-agent-manager' }),
      'edited by simple-agent-manager',
    ],
    [
      'an admin review edited by an unknown account',
      review({ login: ADMIN, edited: true, editor: null }),
      'edited by an unknown account',
    ],
    [
      'a changes-requested review',
      review({ login: ADMIN, state: 'CHANGES_REQUESTED' }),
      'review state is CHANGES_REQUESTED',
    ],
  ])('ignores %s and fails', async (_, fixture, why) => {
    const result = await run({ runs: [[failedRun()]], reviews: [fixture], permissions });
    expect(result.exitCode).toBe(1);
    expect(result.decision?.verdict).toBe('block');
    expect(result.output).toContain('::warning title=SonarCloud exception ignored::');
    expect(result.output).toContain(why);
  });

  it('ignores an admin approval that does not state an exception', async () => {
    const reviews = [
      review({ login: ADMIN, body: 'LGTM' }),
      review({ login: ADMIN, body: 'SonarCloud exception:   ' }),
    ];
    const result = await run({ runs: [[failedRun()]], reviews, permissions });
    expect(result.exitCode).toBe(1);
    expect(result.output).not.toContain('exception ignored');
  });

  it('finds a valid exception among forged ones', async () => {
    const reviews = [
      review({ login: 'simple-agent-manager', type: 'Bot', submittedAt: '2026-12-29T12:00:00Z' }),
      review({ login: ADMIN, submittedAt: '2026-12-29T11:00:00Z' }),
    ];
    const result = await run({ runs: [[failedRun()]], reviews, permissions });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Ignored exception from simple-agent-manager');
  });
});

describe('failing closed', () => {
  it('fails when the GitHub API keeps failing', async () => {
    const result = await run({ runs: [[sonarRun()]], failingRunCalls: 10 });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('::error title=SonarCloud gate could not decide::');
  });

  it('retries a transient API failure', async () => {
    const result = await run({ runs: [[sonarRun()]], failingRunCalls: 2 });
    expect(result.exitCode).toBe(0);
    expect(result.sleeps).toEqual([5_000, 5_000]);
  });

  it('only warns about an API failure while both switches are report-only', async () => {
    const env = { SONARCLOUD_GATE_ON_FAILURE: 'report', SONARCLOUD_GATE_ON_MISSING: 'report' };
    const result = await run({ runs: [[sonarRun()]], failingRunCalls: 10 }, env);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('could not decide (report-only)');
  });

  it('refuses an abbreviated head SHA', async () => {
    const result = await run({ runs: [[sonarRun()]] }, { SONARCLOUD_HEAD_SHA: 'abc1234' });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('full 40-character commit SHA');
  });

  it.each([
    [undefined, 'block'],
    ['', 'block'],
    ['reprot', 'block'],
    ['block', 'block'],
    [' Report ', 'report'],
  ])('reads mode %j as %s (anything but report blocks)', (value, expected) => {
    expect(parseGateMode(value)).toBe(expected);
  });
});
