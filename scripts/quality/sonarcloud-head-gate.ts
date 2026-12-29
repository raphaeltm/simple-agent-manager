/**
 * Decides whether SonarCloud is green on the exact head commit of a pull request.
 *
 * Why this exists: on 2026-12-29 two PRs (#3328, #3341) merged with a red SonarCloud
 * result, and an agent reported "SonarCloud passed" for a commit SonarCloud never
 * analysed. The rule that SonarCloud must pass was written down but enforced only by
 * agents reading it. This module is the machine check: it reads the commit's check runs
 * through the GitHub API and returns a verdict CI can act on. Nothing an agent writes in
 * the PR body changes the verdict.
 *
 * Condition and signal (rule 74): the condition is "SonarCloud's quality gate passed for
 * this exact commit". The signal is the latest check run named SonarCloud Code Analysis,
 * created by the SonarCloud GitHub App, on the PR head SHA. They diverge when another
 * app creates a run with the same name (filtered out by app id and slug), when the run
 * is for an older head (we query the exact SHA), and when no run exists (reported as
 * missing, never as green).
 *
 * The one way past a red or missing result is an exception from a repository admin: a
 * review on the exact head commit whose body says `SonarCloud exception: <reason>`.
 * See `evaluateException` for what makes it unforgeable by an agent.
 */
import * as v from 'valibot';

export const DEFAULT_SONARCLOUD_APP_ID = 12526;
export const DEFAULT_SONARCLOUD_APP_SLUG = 'sonarqubecloud';
export const DEFAULT_SONARCLOUD_CHECK_NAME = 'SonarCloud Code Analysis';
/** The marker an admin writes in a review body. Case-insensitive; a reason must follow. */
export const EXCEPTION_MARKER_PATTERN = /sonarcloud exception:\s*(\S[^\n]*)/i;
/** Permission the exception's author must hold. Only the owner has it on this repository. */
export const EXCEPTION_REQUIRED_PERMISSION = 'admin';

const DEFAULT_GITHUB_API_TIMEOUT_MS = 10_000;

export type GateMode = 'block' | 'report';

/** Anything other than an explicit `report` blocks: a typo must not open the gate. */
export function parseGateMode(value: string | undefined): GateMode {
  return value?.trim().toLowerCase() === 'report' ? 'report' : 'block';
}

const checkRunSchema = v.object({
  id: v.number(),
  name: v.string(),
  status: v.string(),
  conclusion: v.nullable(v.string()),
  started_at: v.nullable(v.string()),
  completed_at: v.nullable(v.string()),
  html_url: v.nullable(v.string()),
  details_url: v.nullable(v.string()),
  head_sha: v.string(),
  app: v.nullable(v.object({ id: v.number(), slug: v.string() })),
  output: v.optional(v.object({ title: v.nullable(v.string()) })),
});
export type CheckRun = v.InferOutput<typeof checkRunSchema>;

const checkRunsResponseSchema = v.object({ check_runs: v.array(checkRunSchema) });

const checkSuitesResponseSchema = v.object({
  check_suites: v.array(
    v.object({
      created_at: v.string(),
      app: v.nullable(v.object({ id: v.number(), slug: v.string() })),
    })
  ),
});

const reviewSchema = v.object({
  url: v.string(),
  state: v.string(),
  body: v.string(),
  submittedAt: v.nullable(v.string()),
  lastEditedAt: v.nullable(v.string()),
  author: v.nullable(v.object({ login: v.string(), __typename: v.string() })),
  editor: v.nullable(v.object({ login: v.string() })),
  commit: v.nullable(v.object({ oid: v.string() })),
});
export type Review = v.InferOutput<typeof reviewSchema>;

const reviewsResponseSchema = v.object({
  data: v.object({
    repository: v.object({
      pullRequest: v.nullable(v.object({ reviews: v.object({ nodes: v.array(reviewSchema) }) })),
    }),
  }),
});

const permissionResponseSchema = v.object({ permission: v.string() });

export interface SonarIdentity {
  appId: number;
  appSlug: string;
  checkName: string;
}

export type SonarState =
  | { kind: 'success'; run: CheckRun }
  | { kind: 'failure'; run: CheckRun }
  | { kind: 'not-green'; run: CheckRun }
  | { kind: 'pending'; run: CheckRun }
  | { kind: 'missing' };

/**
 * Classify the check runs on one commit. Only runs created by the SonarCloud app, with
 * the SonarCloud check name, on the exact head SHA count; the newest of those decides.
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
  const run = [...genuine].sort((a, b) => b.id - a.id)[0];
  if (!run) return { kind: 'missing' };
  if (run.status !== 'completed') return { kind: 'pending', run };
  if (run.conclusion === 'success') return { kind: 'success', run };
  if (run.conclusion === 'failure') return { kind: 'failure', run };
  return { kind: 'not-green', run };
}

export interface ExceptionGrant {
  login: string;
  url: string;
  submittedAt: string | null;
  reason: string;
}

export interface ExceptionEvaluation {
  grant: ExceptionGrant | null;
  /** Reviews that carried the marker but did not count, with the reason. */
  ignored: Array<{ login: string; url: string; why: string }>;
}

/**
 * Find a human exception for this head. A review counts only when ALL hold:
 * - it is a submitted APPROVED or COMMENTED review (GitHub fixes its commit at submit time);
 * - its commit is the exact head SHA, so a new push needs a new decision;
 * - its author is a GitHub user, not an app or bot (agents act through a GitHub App);
 * - that user holds `admin` permission on the repository, read live from the API;
 * - its body was never edited by anyone other than its author (users with write access
 *   can edit other people's comments, so an agent could otherwise add the marker to an
 *   admin's unrelated review);
 * - its body contains `SonarCloud exception:` followed by a reason.
 *
 * Labels and PR-body text are never consulted: an agent can set both.
 */
export async function evaluateException(
  reviews: readonly Review[],
  headSha: string,
  permissionOf: (login: string) => Promise<string>
): Promise<ExceptionEvaluation> {
  const ignored: ExceptionEvaluation['ignored'] = [];
  // Newest first, so the most recent valid grant is the one reported.
  const ordered = [...reviews].sort((a, b) =>
    (b.submittedAt ?? '').localeCompare(a.submittedAt ?? '')
  );
  for (const review of ordered) {
    const marker = EXCEPTION_MARKER_PATTERN.exec(review.body);
    if (!marker) continue;
    const login = review.author?.login ?? '(deleted user)';
    const reject = (why: string) => ignored.push({ login, url: review.url, why });

    if (review.state !== 'APPROVED' && review.state !== 'COMMENTED') {
      reject(`review state is ${review.state}`);
      continue;
    }
    if (review.commit?.oid !== headSha) {
      reject(
        `it was submitted on commit ${review.commit?.oid ?? 'unknown'}, not on the head ${headSha}`
      );
      continue;
    }
    if (!review.author || review.author.__typename !== 'User') {
      reject(`its author is a ${review.author?.__typename ?? 'missing account'}, not a person`);
      continue;
    }
    if (review.lastEditedAt && review.editor?.login !== review.author.login) {
      reject(`its text was edited by ${review.editor?.login ?? 'an unknown account'}`);
      continue;
    }
    const permission = await permissionOf(review.author.login);
    if (permission !== EXCEPTION_REQUIRED_PERMISSION) {
      reject(`${login} has ${permission} permission; an exception needs admin`);
      continue;
    }
    return {
      grant: {
        login,
        url: review.url,
        submittedAt: review.submittedAt,
        reason: (marker[1] ?? '').trim(),
      },
      ignored,
    };
  }
  return { grant: null, ignored };
}

export type Verdict = 'pass' | 'pass-with-exception' | 'report' | 'block';

export interface GateDecision {
  verdict: Verdict;
  /** One plain sentence for the error/warning annotation. */
  headline: string;
}

export interface DecisionTiming {
  /** Minutes between the push (SonarCloud suite creation) and this check; null if unknown. */
  minutesSincePush: number | null;
  /** True when no SonarCloud run started within the start window: SonarCloud skipped it. */
  skipped: boolean;
}

/**
 * Combine the SonarCloud state, any exception, and the configured modes.
 *
 * `onFailure` governs every result SonarCloud produced or is producing that is not
 * green: a failed or other non-success conclusion, and an analysis still running (it
 * will finish, so re-running the failed jobs afterwards always resolves it).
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
    timing.minutesSincePush === null
      ? 'GitHub has no SonarCloud suite for this commit'
      : `${timing.minutesSincePush} minutes after the push`;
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
      headline: `${headline} Passing on an exception approved by ${grant.login}: ${grant.reason}`,
    };
  }
  const mode = state.kind === 'missing' ? modes.onMissing : modes.onFailure;
  return { verdict: mode === 'block' ? 'block' : 'report', headline };
}

/** Thin GitHub client. Every response is validated; any surprise throws (fail closed). */
export class GitHubReader {
  constructor(
    private readonly options: {
      token: string;
      repository: string;
      apiUrl?: string;
      timeoutMs?: number;
      fetchImpl?: typeof fetch;
    }
  ) {}

  private async request(path: string, init: RequestInit = {}): Promise<unknown> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const apiUrl = this.options.apiUrl ?? 'https://api.github.com';
    const response = await fetchImpl(`${apiUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.options.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'sam-sonarcloud-head-gate',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: AbortSignal.timeout(this.options.timeoutMs ?? DEFAULT_GITHUB_API_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`GitHub API ${path.split('?')[0]} returned HTTP ${response.status}`);
    }
    return response.json();
  }

  async listCheckRuns(headSha: string, identity: SonarIdentity): Promise<CheckRun[]> {
    const query = new URLSearchParams({
      app_id: String(identity.appId),
      check_name: identity.checkName,
      filter: 'all',
      per_page: '100',
    });
    const raw = await this.request(
      `/repos/${this.options.repository}/commits/${headSha}/check-runs?${query}`
    );
    return v.parse(checkRunsResponseSchema, raw).check_runs;
  }

  /** When GitHub created SonarCloud's suite for this commit: the push time. Null if none. */
  async sonarSuiteCreatedAt(headSha: string, identity: SonarIdentity): Promise<string | null> {
    const raw = await this.request(
      `/repos/${this.options.repository}/commits/${headSha}/check-suites?app_id=${identity.appId}&per_page=100`
    );
    const suites = v
      .parse(checkSuitesResponseSchema, raw)
      .check_suites.filter((suite) => suite.app?.id === identity.appId)
      .map((suite) => suite.created_at)
      .sort();
    return suites[0] ?? null;
  }

  async listReviews(prNumber: number): Promise<Review[]> {
    const [owner, name] = this.options.repository.split('/');
    const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){
      pullRequest(number:$number){reviews(last:100,states:[APPROVED,COMMENTED]){nodes{
        url state body submittedAt lastEditedAt
        author{login __typename} editor{login} commit{oid}}}}}}`;
    const raw = await this.request('/graphql', {
      method: 'POST',
      body: JSON.stringify({ query, variables: { owner, name, number: prNumber } }),
    });
    const parsed = v.parse(reviewsResponseSchema, raw);
    return parsed.data.repository.pullRequest?.reviews.nodes ?? [];
  }

  async permissionOf(login: string): Promise<string> {
    const raw = await this.request(
      `/repos/${this.options.repository}/collaborators/${encodeURIComponent(login)}/permission`
    );
    return v.parse(permissionResponseSchema, raw).permission;
  }
}
