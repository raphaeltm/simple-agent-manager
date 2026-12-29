/**
 * Thin, validated clients for the two services the SonarCloud head gate reads.
 *
 * - `GitHubReader`: the SonarCloud app's check runs and suite on a commit, this workflow
 *   run's creation time and job id, the PR's conversation comments, and a commenter's
 *   repository permission. Every response is validated; any surprise throws, so a failed
 *   read can never be mistaken for green.
 * - `SonarCloudReader`: SonarCloud's public web API for a pull request (which commit it
 *   last analysed, which quality-gate conditions failed, and the findings behind them).
 *   Readable without a token for a public project.
 */
import * as v from 'valibot';

/** SonarCloud's maximum page size for issues and hotspots. More findings than this cannot be checked. */
export const SONARCLOUD_MAX_PAGE = 500;

const appSchema = v.nullable(v.object({ id: v.number(), slug: v.string() }));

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
  app: appSchema,
  output: v.optional(v.object({ title: v.nullable(v.string()) })),
});
export type CheckRun = v.InferOutput<typeof checkRunSchema>;

const checkRunsResponseSchema = v.object({ check_runs: v.array(checkRunSchema) });
const checkSuitesResponseSchema = v.object({
  check_suites: v.array(v.object({ created_at: v.string(), app: appSchema })),
});
const workflowRunSchema = v.object({ created_at: v.string() });
const jobsResponseSchema = v.object({
  jobs: v.array(v.object({ id: v.number(), name: v.string() })),
});

const commentSchema = v.object({
  url: v.string(),
  body: v.string(),
  createdAt: v.string(),
  lastEditedAt: v.nullable(v.string()),
  isMinimized: v.boolean(),
  author: v.nullable(v.object({ login: v.string(), __typename: v.string() })),
  editor: v.nullable(v.object({ login: v.string() })),
});
export type PullRequestComment = v.InferOutput<typeof commentSchema>;

const commentsResponseSchema = v.object({
  data: v.object({
    repository: v.object({
      pullRequest: v.nullable(v.object({ comments: v.object({ nodes: v.array(commentSchema) }) })),
    }),
  }),
});
const graphqlErrorsSchema = v.object({
  errors: v.optional(v.array(v.object({ type: v.optional(v.string()) }))),
});
const permissionResponseSchema = v.object({ permission: v.string() });

export interface SonarIdentity {
  appId: number;
  appSlug: string;
  checkName: string;
}

interface ClientOptions {
  /** Per-request timeout; the caller owns the default (`check-sonarcloud-head.ts`). */
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

function rateLimitHint(response: Response): string {
  const exhausted =
    response.status === 429 ||
    (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
  return exhausted ? ' (rate limit reached)' : '';
}

export class GitHubReader {
  constructor(
    private readonly options: ClientOptions & {
      token: string;
      repository: string;
      apiUrl?: string;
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
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });
    if (!response.ok) {
      throw new Error(
        `GitHub API ${path.split('?')[0]} returned HTTP ${response.status}${rateLimitHint(response)}`
      );
    }
    return response.json();
  }

  private repo(path: string): string {
    return `/repos/${this.options.repository}${path}`;
  }

  async listCheckRuns(headSha: string, identity: SonarIdentity): Promise<CheckRun[]> {
    const query = new URLSearchParams({
      app_id: String(identity.appId),
      check_name: identity.checkName,
      filter: 'all',
      per_page: '100',
    });
    const raw = await this.request(this.repo(`/commits/${headSha}/check-runs?${query}`));
    return v.parse(checkRunsResponseSchema, raw).check_runs;
  }

  /** When GitHub created SonarCloud's suite for this commit (about the push). Null if none. */
  async sonarSuiteCreatedAt(headSha: string, identity: SonarIdentity): Promise<string | null> {
    const raw = await this.request(
      this.repo(`/commits/${headSha}/check-suites?app_id=${identity.appId}&per_page=100`)
    );
    const created = v
      .parse(checkSuitesResponseSchema, raw)
      .check_suites.filter((suite) => suite.app?.id === identity.appId)
      .map((suite) => suite.created_at)
      .sort();
    return created[0] ?? null;
  }

  /** When this workflow run was created. A re-run keeps it (unlike `run_started_at`). */
  async workflowRunCreatedAt(runId: string): Promise<string> {
    const raw = await this.request(this.repo(`/actions/runs/${encodeURIComponent(runId)}`));
    return v.parse(workflowRunSchema, raw).created_at;
  }

  async jobIdByName(runId: string, name: string): Promise<number | null> {
    const raw = await this.request(
      this.repo(`/actions/runs/${encodeURIComponent(runId)}/jobs?per_page=100`)
    );
    return v.parse(jobsResponseSchema, raw).jobs.find((job) => job.name === name)?.id ?? null;
  }

  /** The newest 100 conversation comments on the PR. */
  async listComments(prNumber: number): Promise<PullRequestComment[]> {
    const [owner, name] = this.options.repository.split('/');
    const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){
      pullRequest(number:$number){comments(last:100){nodes{
        url body createdAt lastEditedAt isMinimized author{login __typename} editor{login}}}}}}`;
    const raw = await this.request('/graphql', {
      method: 'POST',
      body: JSON.stringify({ query, variables: { owner, name, number: prNumber } }),
    });
    // GraphQL reports a rate limit as HTTP 200 with an error of type RATE_LIMITED.
    const errors = v.safeParse(graphqlErrorsSchema, raw);
    if (errors.success && errors.output.errors && errors.output.errors.length > 0) {
      const limited = errors.output.errors.some((error) => error.type === 'RATE_LIMITED');
      throw new Error(
        `GitHub GraphQL comments query returned errors${limited ? ' (rate limit reached)' : ''}`
      );
    }
    return v.parse(commentsResponseSchema, raw).data.repository.pullRequest?.comments.nodes ?? [];
  }

  /** `admin`, `write`, `read` or `none` (GitHub folds maintain into write and triage into read). */
  async permissionOf(login: string): Promise<string> {
    const raw = await this.request(
      this.repo(`/collaborators/${encodeURIComponent(login)}/permission`)
    );
    return v.parse(permissionResponseSchema, raw).permission;
  }
}

const pullRequestsSchema = v.object({
  pullRequests: v.array(
    v.object({
      key: v.string(),
      commit: v.optional(v.nullable(v.object({ sha: v.string() }))),
    })
  ),
});
const projectStatusSchema = v.object({
  projectStatus: v.object({
    conditions: v.optional(
      v.array(
        v.object({
          status: v.string(),
          metricKey: v.string(),
          actualValue: v.optional(v.string()),
          errorThreshold: v.optional(v.string()),
        })
      ),
      []
    ),
  }),
});
const issuesSchema = v.object({
  total: v.number(),
  issues: v.array(v.object({ key: v.string(), rule: v.string(), message: v.optional(v.string()) })),
});
const hotspotsSchema = v.object({
  paging: v.object({ total: v.number() }),
  hotspots: v.array(
    v.object({ key: v.string(), ruleKey: v.string(), message: v.optional(v.string()) })
  ),
});

export interface SonarFinding {
  key: string;
  rule: string;
  message: string;
}

export interface FailedCondition {
  metricKey: string;
  actualValue: string;
  errorThreshold: string;
}

export class SonarCloudReader {
  constructor(
    private readonly options: ClientOptions & {
      apiUrl: string;
      projectKey: string;
    }
  ) {}

  private async request(path: string, params: Record<string, string>): Promise<unknown> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const query = new URLSearchParams(params);
    const response = await fetchImpl(`${this.options.apiUrl}${path}?${query}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'sam-sonarcloud-head-gate' },
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });
    if (!response.ok) {
      throw new Error(
        `SonarCloud API ${path} returned HTTP ${response.status}${rateLimitHint(response)}`
      );
    }
    return response.json();
  }

  /** The commit SonarCloud's latest analysis of this PR was for, or null if it has none. */
  async analysedCommit(prNumber: number): Promise<string | null> {
    const raw = await this.request('/project_pull_requests/list', {
      project: this.options.projectKey,
    });
    const pr = v
      .parse(pullRequestsSchema, raw)
      .pullRequests.find((p) => p.key === String(prNumber));
    return pr?.commit?.sha ?? null;
  }

  async failedConditions(prNumber: number): Promise<FailedCondition[]> {
    const raw = await this.request('/qualitygates/project_status', {
      projectKey: this.options.projectKey,
      pullRequest: String(prNumber),
    });
    return v
      .parse(projectStatusSchema, raw)
      .projectStatus.conditions.filter((c) => c.status === 'ERROR')
      .map((c) => ({
        metricKey: c.metricKey,
        actualValue: c.actualValue ?? '?',
        errorThreshold: c.errorThreshold ?? '?',
      }));
  }

  /** Open issues of one type on the PR, with SonarCloud's total (which may exceed the page). */
  async openIssues(
    prNumber: number,
    type: string
  ): Promise<{ total: number; findings: SonarFinding[] }> {
    const raw = await this.request('/issues/search', {
      componentKeys: this.options.projectKey,
      pullRequest: String(prNumber),
      resolved: 'false',
      types: type,
      ps: String(SONARCLOUD_MAX_PAGE),
    });
    const parsed = v.parse(issuesSchema, raw);
    return {
      total: parsed.total,
      findings: parsed.issues.map((i) => ({ key: i.key, rule: i.rule, message: i.message ?? '' })),
    };
  }

  async hotspotsToReview(prNumber: number): Promise<{ total: number; findings: SonarFinding[] }> {
    const raw = await this.request('/hotspots/search', {
      projectKey: this.options.projectKey,
      pullRequest: String(prNumber),
      status: 'TO_REVIEW',
      ps: String(SONARCLOUD_MAX_PAGE),
    });
    const parsed = v.parse(hotspotsSchema, raw);
    return {
      total: parsed.paging.total,
      findings: parsed.hotspots.map((h) => ({
        key: h.key,
        rule: h.ruleKey,
        message: h.message ?? '',
      })),
    };
  }
}
