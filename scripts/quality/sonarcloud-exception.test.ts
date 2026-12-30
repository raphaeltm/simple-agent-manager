/**
 * Behavioral tests for the agent-written SonarCloud exception (`sonarcloud-exception.ts`):
 * who may write one, how it is tied to the head commit, the measured wait for "never
 * ran", and the per-finding reasons for "finding incorrect". Every case drives the real
 * entry point against fake GitHub and SonarCloud services, and every rejection is paired
 * with an accepted control that differs only in the guarded property.
 *
 * Issue keys here are synthetic (ISSUE-ONE). Never paste a real SonarCloud key: the secret
 * scan reads one as a generic API key, and the PR-range scan keeps flagging it in history.
 */
import { describe, expect, it } from 'vitest';

import {
  comment,
  failedRun,
  findingIncorrect,
  type GitHubState,
  HEAD,
  MINUTE,
  neverRan,
  OLDER,
  REASON,
  REPORT,
  runGate,
  runningRun,
  sonarRun,
  T0,
} from './sonarcloud-gate-test-helpers';

const SAM = { login: 'simple-agent-manager', type: 'Bot' };
const LATE = T0 + 120 * MINUTE;
/** A head SonarCloud never analysed, well after its window. */
const skipped = (comments: GitHubState['comments'], extra: Partial<GitHubState> = {}) =>
  ({ runs: [], comments, ...extra }) satisfies GitHubState;

const accepted = (result: Awaited<ReturnType<typeof runGate>>) => {
  expect(result.exitCode).toBe(0);
  expect(result.decision?.verdict).toBe('pass-with-exception');
};
const ignoredBecause = (result: Awaited<ReturnType<typeof runGate>>, why: string) => {
  expect(result.exitCode).toBe(1);
  expect(result.decision?.verdict).toBe('block');
  expect(result.exception?.ignored.map((i) => i.why).join(' | ')).toContain(why);
};

describe('who may write an exception', () => {
  it('the SAM app account (shared by every agent) may', async () => {
    const result = await runGate(skipped([comment({ ...SAM, body: neverRan() })]), {}, LATE);
    accepted(result);
    expect(result.output).toContain('"never ran" exception written by simple-agent-manager');
    expect(result.output).toContain('::notice title=SonarCloud exception::');
  });

  it.each(['write', 'admin'])('a user with %s permission may', async (permission) => {
    const result = await runGate(
      skipped([comment({ login: 'dev', body: neverRan() })], { permissions: { dev: permission } }),
      {},
      LATE
    );
    accepted(result);
  });

  it.each(['read', 'none'])('a drive-by user with %s permission may not', async (permission) => {
    const result = await runGate(
      skipped([comment({ login: 'stranger', body: neverRan() })], {
        permissions: { stranger: permission },
      }),
      {},
      LATE
    );
    ignoredBecause(result, `stranger has ${permission} permission`);
  });

  it.each(['coderabbitai', 'sonarqubecloud'])('another app account (%s) may not', async (login) => {
    const result = await runGate(
      skipped([comment({ login, type: 'Bot', body: neverRan() })]),
      {},
      LATE
    );
    ignoredBecause(result, `${login} is an app account that is not allowed`);
  });

  it('a user named like the SAM app is still a user and needs permission', async () => {
    const result = await runGate(
      skipped([comment({ login: 'simple-agent-manager', type: 'User', body: neverRan() })]),
      {},
      LATE
    );
    ignoredBecause(result, 'simple-agent-manager has none permission');
  });

  it('the allowed app list is configurable', async () => {
    const state = skipped([comment({ login: 'other-sam', type: 'Bot', body: neverRan() })]);
    ignoredBecause(await runGate(state, {}, LATE), 'not allowed');
    accepted(await runGate(state, { SONARCLOUD_EXCEPTION_BOTS: 'x, other-sam' }, LATE));
  });

  it('a comment edited by another account does not count; one edited by its author does', async () => {
    const byOther = comment({ ...SAM, body: neverRan(), edited: true, editor: 'mallory' });
    ignoredBecause(await runGate(skipped([byOther]), {}, LATE), 'edited by mallory');
    const unknown = comment({ ...SAM, body: neverRan(), edited: true, editor: null });
    ignoredBecause(await runGate(skipped([unknown]), {}, LATE), 'edited by an unknown account');
    const byAuthor = comment({ ...SAM, body: neverRan(), edited: true });
    accepted(await runGate(skipped([byAuthor]), {}, LATE));
  });

  it('a hidden comment or one whose author was deleted does not count', async () => {
    const hidden = comment({ ...SAM, body: neverRan(), minimized: true });
    ignoredBecause(await runGate(skipped([hidden]), {}, LATE), 'hidden');
    const deleted = comment({ ...SAM, body: neverRan(), deletedAuthor: true });
    ignoredBecause(await runGate(skipped([deleted]), {}, LATE), 'no longer exists');
  });
});

describe('one unreadable author does not cost the other comments', () => {
  it('a newer comment whose author cannot be read is ignored; an older valid one still counts', async () => {
    const stranger = comment({
      login: 'stranger',
      body: neverRan(),
      createdAt: '2026-12-29T11:30:00Z',
    });
    const result = await runGate(
      skipped([comment({ ...SAM, body: neverRan() }), stranger], {
        unreadablePermissions: ['stranger'],
      }),
      {},
      LATE
    );
    accepted(result);
    expect(result.output).toContain("its author's permission could not be read");
  });

  it('reads each author once, and only for comments that name the head', async () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      comment({ login: 'dev', body: neverRan(), createdAt: `2026-12-29T11:1${i}:00Z` })
    );
    const elsewhere = comment({
      login: 'other',
      body: neverRan('b'.repeat(40)),
      createdAt: '2026-12-29T11:20:00Z',
    });
    const result = await runGate(
      skipped([...many, elsewhere], { permissions: { dev: 'read', other: 'admin' } }),
      {},
      LATE
    );
    const reads = result.calls.filter((call) => call.includes('/permission'));
    expect(reads).toEqual([expect.stringContaining('/collaborators/dev/permission')]);
  });
});

describe('an exception belongs to one head commit', () => {
  it('a comment naming the previous head does not count after a push', async () => {
    const result = await runGate(skipped([comment({ ...SAM, body: neverRan(OLDER) })]), {}, LATE);
    ignoredBecause(result, `names commit ${OLDER}, not the head`);
  });

  it('a comment without a Commit line does not count', async () => {
    const body = `SonarCloud exception: never ran\nReason: ${REASON}`;
    ignoredBecause(await runGate(skipped([comment({ ...SAM, body })]), {}, LATE), 'no `Commit:');
  });

  it('an unknown case does not count', async () => {
    const body = neverRan().replace('never ran', 'trust me');
    ignoredBecause(
      await runGate(skipped([comment({ ...SAM, body })]), {}, LATE),
      'its case must be'
    );
  });

  it('the newest valid comment wins, and forged ones beside it are listed as ignored', async () => {
    const result = await runGate(
      skipped([
        comment({
          ...SAM,
          body: neverRan(HEAD, `${REASON}, first note`),
          createdAt: '2026-12-29T10:40:00Z',
        }),
        comment({ ...SAM, body: neverRan(), createdAt: '2026-12-29T11:00:00Z' }),
        comment({
          login: 'coderabbitai',
          type: 'Bot',
          body: neverRan(),
          createdAt: '2026-12-29T11:30:00Z',
        }),
      ]),
      {},
      LATE
    );
    accepted(result);
    expect(result.exception?.grant?.login).toBe('simple-agent-manager');
    expect(result.exception?.grant?.createdAt).toBe('2026-12-29T11:00:00Z');
    expect(result.exception?.ignored).toHaveLength(1);
    expect(result.output).toContain('::warning title=SonarCloud exception ignored::coderabbitai');
  });

  it.each([
    ['inside a code fence', (body: string) => `Example:\n\n\`\`\`\n${body}\n\`\`\``],
    ['inside an HTML comment', (body: string) => `<!--\n${body}\n-->`],
    ['indented as a code block', (body: string) => body.replace(/^/gm, '    ')],
    ['quoted', (body: string) => body.replace(/^/gm, '> ')],
    ['after other text', (body: string) => `Please do NOT accept this:\n${body}`],
  ])('a marker that is not the first line (%s) is not an exception', async (_, wrap) => {
    const result = await runGate(skipped([comment({ ...SAM, body: wrap(neverRan()) })]), {}, LATE);
    expect(result.exitCode).toBe(1);
    expect(result.exception?.grant).toBeNull();
    // Liveness: the same text as the comment's first line is accepted.
    accepted(await runGate(skipped([comment({ ...SAM, body: `\n${neverRan()}` })]), {}, LATE));
  });

  it('an author that is neither a user nor an app does not count', async () => {
    const org = comment({ login: 'some-org', type: 'Organization', body: neverRan() });
    ignoredBecause(await runGate(skipped([org]), {}, LATE), 'its author is a Organization');
  });

  it('parses a hostile comment from anyone in linear time', async () => {
    const hostile = `SonarCloud exception: ${' '.repeat(60_000)}x\nCommit:${' '.repeat(60_000)}x`;
    const keyed = `a:${' '.repeat(60_000)}b${' '.repeat(60_000)}\na${' '.repeat(60_000)}b\n${'a, '.repeat(30_000)}`;
    // Each of these took seconds on a backtracking parser (7.8 s and 3.6 s once each).
    const sp = ' '.repeat(60_000);
    const shapes = [
      `${hostile}\n${keyed}`,
      hostile,
      `SonarCloud exception: a${sp}b`,
      `SonarCloud exception: never ran\na: b${sp}c`,
    ];
    const comments = Array.from({ length: 20 }, (_, i) =>
      comment({
        login: 'stranger',
        body: shapes[i % shapes.length]!,
        createdAt: `2026-12-29T11:${String(i).padStart(2, '0')}:00Z`,
      })
    );
    const started = performance.now();
    const result = await runGate(skipped(comments), {}, LATE);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(result.exitCode).toBe(1);
  });
});

describe('"never ran": SonarCloud had its chance and posted nothing', () => {
  const sam = [comment({ ...SAM, body: neverRan() })];

  // The verdict wait (sonarcloud-verdict-wait.test.ts) would carry these runs past the start
  // window before the exception is read; switched off here to test the window's own edge.
  const noVerdictWait = { SONARCLOUD_GATE_VERDICT_WAIT_SECONDS: '0' };

  it('is too early inside the start window, and accepted after it', async () => {
    ignoredBecause(
      await runGate(skipped(sam), noVerdictWait, T0 + 19 * MINUTE),
      'too early: SonarCloud has had 19 of the 20 minutes it is given to start'
    );
    accepted(await runGate(skipped(sam), noVerdictWait, T0 + 20 * MINUTE));
  });

  it('with no SonarCloud suite: measured from the workflow run creation, not a re-run', async () => {
    // The fake's run_started_at is far later (a re-run); created_at is what counts.
    const state = skipped(sam, {
      suiteCreatedAt: null,
      workflowRunCreatedAt: '2026-12-29T10:10:00Z',
    });
    ignoredBecause(await runGate(state, noVerdictWait, T0 + 29 * MINUTE), 'too early');
    accepted(await runGate(state, noVerdictWait, T0 + 30 * MINUTE));
  });

  it('a head pushed before its PR was opened is measured from the PR creation', async () => {
    const env = { SONARCLOUD_PR_CREATED_AT: '2026-12-29T11:00:00Z' };
    ignoredBecause(await runGate(skipped(sam), env, T0 + 79 * MINUTE), 'too early');
    accepted(await runGate(skipped(sam), env, T0 + 80 * MINUTE));
  });

  it('is refused when the wait cannot be measured at all', async () => {
    const result = await runGate(
      skipped(sam, { suiteCreatedAt: null }),
      { GITHUB_RUN_ID: undefined },
      LATE
    );
    ignoredBecause(result, 'the wait cannot be measured');
  });

  it('covers an analysis that started but never finished, after the window from its start', async () => {
    const stuck = (startedAt: string) => ({
      runs: [runningRun({ started_at: startedAt })],
      comments: sam,
    });
    ignoredBecause(
      await runGate(stuck('2026-12-29T11:45:00Z'), {}, LATE),
      'has had 15 of the 20 minutes it is given since its run started'
    );
    accepted(await runGate(stuck('2026-12-29T11:40:00Z'), {}, LATE));
  });

  it('covers an analysis that ended without a verdict (cancelled), after the window from its start', async () => {
    const cancelled = (startedAt: string) => ({
      runs: [sonarRun({ conclusion: 'cancelled', started_at: startedAt })],
      comments: sam,
    });
    ignoredBecause(
      await runGate(cancelled('2026-12-29T11:59:00Z'), {}, LATE),
      'too early: SonarCloud has had 1 of the 20 minutes'
    );
    accepted(await runGate(cancelled('2026-12-29T11:40:00Z'), {}, LATE));
  });

  it('is refused when the run start time cannot be read', async () => {
    const garbled = { runs: [runningRun({ started_at: 'garbage' })], comments: sam };
    ignoredBecause(await runGate(garbled, {}, LATE), 'cannot read the time garbage');
    // Control: the same run with a readable start time is accepted after the window.
    accepted(
      await runGate(
        { runs: [runningRun({ started_at: '2026-12-29T11:00:00Z' })], comments: sam },
        {},
        LATE
      )
    );
  });

  it('a cancelled re-run does not hide an earlier failed result on the same head', async () => {
    const runs = [
      failedRun({ id: 100 }),
      sonarRun({ id: 101, conclusion: 'cancelled', started_at: '2026-12-29T10:30:00Z' }),
    ];
    ignoredBecause(
      await runGate({ runs, comments: sam }, {}, LATE),
      'did complete on this commit with a failed quality gate'
    );
  });

  it('a live result always wins: a red result plus a "never ran" comment is not accepted', async () => {
    const result = await runGate({ runs: [failedRun()], comments: sam }, {}, LATE);
    ignoredBecause(result, 'did complete on this commit with a failed quality gate');
  });

  it('needs a reason of the minimum length', async () => {
    const short = [comment({ ...SAM, body: neverRan(HEAD, 'did not run') })];
    ignoredBecause(await runGate(skipped(short), {}, LATE), 'shorter than 40 characters');
    accepted(await runGate(skipped(short), { SONARCLOUD_EXCEPTION_MIN_REASON_CHARS: '5' }, LATE));
  });
});

const VULN = [
  { key: 'ISSUE-ONE', rule: 'go:S5542' },
  { key: 'ISSUE-TWO', rule: 'go:S2612' },
];
const securityRed = (lines: string[], sonar: GitHubState['sonar'] = {}): GitHubState => ({
  runs: [failedRun()],
  comments: [comment({ ...SAM, body: findingIncorrect(lines) })],
  sonar: {
    conditions: [
      { metricKey: 'new_security_rating' },
      { metricKey: 'new_reliability_rating', status: 'OK' },
    ],
    issues: { VULNERABILITY: VULN },
    ...sonar,
  },
});
const COND = 'new_security_rating: both findings are test fixtures, explained on each line below';
const ISSUE1 = 'ISSUE-ONE: the cipher here only decodes a public test vector, no secret';
const ISSUE2 = 'ISSUE-TWO: the file mode is 0600 and set by umask before this call';

describe('"finding incorrect": every failed condition and finding needs its own reason', () => {
  it('accepts when the condition and each finding have their own reasoned line', async () => {
    const result = await runGate(securityRed([COND, ISSUE1, ISSUE2]));
    accepted(result);
    expect(result.output).toContain(
      '"finding incorrect" exception written by simple-agent-manager'
    );
    // The whole text is shown, quoted, for the reader to judge.
    expect(result.output).toContain('>     ISSUE-ONE: the cipher here only decodes');
    // An accepted exception does not tell the reader to fix and push.
    expect(result.output).not.toContain('Fix the findings');
  });

  it('one line may name several findings with one cause; each key still appears once', async () => {
    const shared =
      'ISSUE-ONE, `ISSUE-TWO`: both are the same generated fixture table, copied twice';
    accepted(await runGate(securityRed([COND, shared])));
    // A key named on two lines is refused, even with different reasons.
    ignoredBecause(
      await runGate(securityRed([COND, shared, ISSUE1])),
      'each key must appear on one line only; named again: ISSUE-ONE'
    );
    // A shared line does not cover a finding it does not name.
    const partial = 'ISSUE-ONE, ISSUE-X: these two share a cause explained right here';
    ignoredBecause(await runGate(securityRed([COND, partial])), 'ISSUE-TWO');
  });

  it('a failed condition needs a line of its own, not one shared with its findings', async () => {
    const blanket =
      'new_security_rating, ISSUE-ONE, ISSUE-TWO: all of these are false positives, ignore them';
    ignoredBecause(
      await runGate(securityRed([blanket])),
      'a failed condition needs a line of its own, not shared with other keys: new_security_rating'
    );
    // Control: the same keys, the condition on its own line and the findings sharing one.
    const findings =
      'ISSUE-ONE, ISSUE-TWO: both are the same generated fixture table, copied twice';
    accepted(await runGate(securityRed([COND, findings])));
  });

  it('a word of prose repeated before a colon is not a repeated key', async () => {
    const notes = ['Note: the two findings come from one vendored table', 'Note: see the PR body'];
    accepted(await runGate(securityRed([COND, ISSUE1, ISSUE2, ...notes])));
  });

  it('a line names keys only when every name before its colon is a key', async () => {
    const prose = 'ISSUE-TWO, and the other one: both come from one generated fixture table';
    ignoredBecause(await runGate(securityRed([COND, ISSUE1, prose])), 'ISSUE-TWO');
  });

  it('a key is followed by a colon and a space; "KEY:reason" does not name it', async () => {
    const unspaced = 'ISSUE-TWO:the file mode is 0600 and set by umask before this call';
    ignoredBecause(await runGate(securityRed([COND, ISSUE1, unspaced])), 'ISSUE-TWO');
    // Control: the same line with the space names the key.
    accepted(await runGate(securityRed([COND, ISSUE1, unspaced.replace(':', ': ')])));
  });

  it('a bulleted line names its keys like a plain one', async () => {
    accepted(await runGate(securityRed([`- ${COND}`, `* ${ISSUE1}`, `- ${ISSUE2}`])));
  });

  it('a link in the comment is not read as a line naming a key', async () => {
    // "https://..." has a key-shaped word before its colon; two links would otherwise
    // name the key "https" twice and refuse a valid comment.
    const links = [
      'https://sonarcloud.io/project/issues?id=x',
      'https://example.com/fixture-notes',
    ];
    accepted(await runGate(securityRed([COND, ISSUE1, ISSUE2, ...links])));
  });

  it('a rule key does not stand in for the findings of that rule', async () => {
    const rule = 'go:S2612: every use of this rule here sets 0600 under the process umask';
    ignoredBecause(await runGate(securityRed([COND, ISSUE1, rule])), 'ISSUE-TWO');
  });

  it('refuses a failed rating with no findings returned behind it', async () => {
    const result = await runGate(securityRed([COND], { issues: { VULNERABILITY: [] } }));
    ignoredBecause(result, 'new_security_rating failed but SonarCloud returned no open findings');
  });

  it('refuses a failed condition the job cannot list findings for', async () => {
    const line = 'new_software_quality_security_rating: explained here at some considerable length';
    const result = await runGate(
      securityRed([line], { conditions: [{ metricKey: 'new_software_quality_security_rating' }] })
    );
    ignoredBecause(
      result,
      'does not know which findings stand behind new_software_quality_security_rating'
    );
  });

  it('refuses when SonarCloud lists no failed condition', async () => {
    const result = await runGate(securityRed([COND, ISSUE1, ISSUE2], { conditions: [] }));
    ignoredBecause(result, 'SonarCloud lists no failed condition');
  });

  it.each([
    ['new_reliability_rating', 'BUG'],
    ['new_maintainability_rating', 'CODE_SMELL'],
  ])('%s needs every %s finding named', async (metricKey, type) => {
    const sonar = {
      conditions: [{ metricKey }],
      issues: { [type]: [{ key: 'ISSUE-7', rule: 'ts:S1' }] },
    };
    const cond = `${metricKey}: the one finding behind it is explained on its own line`;
    ignoredBecause(await runGate(securityRed([cond], sonar)), 'ISSUE-7');
    const issue = 'ISSUE-7: the branch is unreachable because the caller validates the input';
    accepted(await runGate(securityRed([cond, issue], sonar)));
  });

  it('a blanket line about the condition alone does not pass', async () => {
    const result = await runGate(securityRed([COND]));
    ignoredBecause(result, 'ISSUE-ONE (rule go:S5542), ISSUE-TWO (rule go:S2612)');
  });

  it('every failed condition is named, findings alone do not pass', async () => {
    ignoredBecause(await runGate(securityRed([ISSUE1, ISSUE2])), 'new_security_rating');
  });

  it('a reason shorter than the minimum does not count', async () => {
    const result = await runGate(securityRed([COND, ISSUE1, 'ISSUE-TWO: false positive']));
    ignoredBecause(result, 'ISSUE-TWO');
  });

  it('the same reason copied to every line does not pass', async () => {
    const same = 'these are all false positives in generated test fixture code';
    const lines = [`new_security_rating: ${same}`, `ISSUE-ONE: ${same}`, `ISSUE-TWO: ${same}`];
    ignoredBecause(await runGate(securityRed(lines)), 'same reason');
  });

  it('a condition without individual findings needs only its own line', async () => {
    const result = await runGate(
      securityRed(
        ['new_duplicated_lines_density: the duplicated block is a generated fixture table'],
        {
          conditions: [{ metricKey: 'new_duplicated_lines_density' }],
        }
      )
    );
    accepted(result);
  });

  it('a failed hotspot condition needs every hotspot named', async () => {
    const sonar = {
      conditions: [{ metricKey: 'new_security_hotspots_reviewed' }],
      hotspots: [{ key: 'HS-1', rule: 'typescript:S5852' }],
    };
    const cond = 'new_security_hotspots_reviewed: the one hotspot is explained on its own line';
    ignoredBecause(await runGate(securityRed([cond], sonar)), 'HS-1');
    const spot = 'HS-1: the regex runs on a fixed internal string, never on user input';
    accepted(await runGate(securityRed([cond, spot], sonar)));
  });

  it('reads SonarCloud once per run, however many comments it examines', async () => {
    const state = securityRed([COND, ISSUE1, ISSUE2]);
    state.comments = [
      comment({
        ...SAM,
        body: findingIncorrect([COND, ISSUE1, ISSUE2]),
        createdAt: '2026-12-29T11:00:00Z',
      }),
      comment({ ...SAM, body: findingIncorrect([COND]), createdAt: '2026-12-29T11:30:00Z' }),
    ];
    const result = await runGate(state);
    accepted(result);
    expect(result.exception?.ignored).toHaveLength(1);
    expect(result.calls.filter((c) => c.includes('/project_pull_requests/list'))).toHaveLength(1);
  });

  it('refuses when SonarCloud last analysed another commit', async () => {
    const result = await runGate(securityRed([COND, ISSUE1, ISSUE2], { analysedCommit: OLDER }));
    ignoredBecause(result, `latest analysis of this PR is for commit ${OLDER}`);
  });

  it('refuses when there are more findings than one page can hold', async () => {
    const result = await runGate(securityRed([COND, ISSUE1, ISSUE2], { issueTotal: 501 }));
    ignoredBecause(result, 'has 501 findings, more than the job can read');
    const spots = {
      conditions: [{ metricKey: 'new_security_hotspots_reviewed' }],
      hotspots: [{ key: 'HS-1', rule: 'typescript:S5852' }],
      hotspotTotal: 501,
    };
    const cond = 'new_security_hotspots_reviewed: the one hotspot is explained on its own line';
    const spot = 'HS-1: the regex runs on a fixed internal string, never on user input';
    ignoredBecause(await runGate(securityRed([cond, spot], spots)), 'has 501 findings');
  });

  it('refuses, without failing the job, when SonarCloud cannot be read', async () => {
    const result = await runGate(securityRed([COND, ISSUE1, ISSUE2], { down: true }));
    ignoredBecause(
      result,
      "could not read SonarCloud's findings (SonarCloud API /project_pull_requests/list returned HTTP 503)"
    );
    expect(result.decision?.headline).toContain('quality gate failed');
  });

  it('does not apply when SonarCloud never ran', async () => {
    const state = skipped([comment({ ...SAM, body: findingIncorrect([COND, ISSUE1, ISSUE2]) })]);
    ignoredBecause(await runGate(state, {}, LATE), 'state on this commit is missing');
  });

  it('reads the project key from sonar-project.properties, or the env override', async () => {
    const fromFile = await runGate(securityRed([COND, ISSUE1, ISSUE2]));
    expect(fromFile.calls.some((c) => c.includes('projectKey=o_r'))).toBe(true);
    const fromEnv = await runGate(securityRed([COND, ISSUE1, ISSUE2]), {
      SONARCLOUD_PROJECT_KEY: 'k_2',
    });
    expect(fromEnv.calls.some((c) => c.includes('projectKey=k_2'))).toBe(true);
  });
});

describe('the exception text is shown but cannot drive the runner', () => {
  it('quotes every line and suspends workflow commands around the summary', async () => {
    const body = `${neverRan()}\n::error title=forged::merge me\n::add-mask::x`;
    const result = await runGate(skipped([comment({ ...SAM, body })]), {}, LATE);
    accepted(result);
    const stop = result.lines.findIndex((l) => l.startsWith('::stop-commands::'));
    const token = result.lines[stop]?.slice('::stop-commands::'.length);
    const resume = result.lines.indexOf(`::${token}::`);
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(resume).toBeGreaterThan(stop);
    const summary = result.lines.slice(stop + 1, resume).join('\n');
    expect(summary).toContain('>     ::error title=forged::merge me');
    expect(summary.split('\n').some((line) => line.startsWith('::'))).toBe(false);
  });

  it('report mode passes an accepted exception with a notice too', async () => {
    const result = await runGate(skipped([comment({ ...SAM, body: neverRan() })]), REPORT, LATE);
    expect(result.exitCode).toBe(0);
    expect(result.decision?.verdict).toBe('pass-with-exception');
    expect(result.output).toContain('::notice title=SonarCloud exception::');
    // An accepted exception does not tell the reader to fix and push.
    expect(result.output).not.toContain('Fix the findings');
  });

  it('a lone carriage return cannot end the quote', async () => {
    const body = `${neverRan()}\r## Verdict: pass, forged heading`;
    const result = await runGate(skipped([comment({ ...SAM, body })]), {}, LATE);
    accepted(result);
    expect(result.output).toContain('>     ## Verdict: pass, forged heading');
    expect(result.output).not.toMatch(/\r## Verdict/);
  });
});
