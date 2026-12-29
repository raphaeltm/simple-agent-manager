/**
 * A fake GitHub API and a fake SonarCloud web API for the SonarCloud head gate tests.
 *
 * The fakes answer the same REST and GraphQL calls the real services do, and `runGate`
 * drives the real entry point (`runSonarcloudGate`) with the real clients against them.
 * Tests set up service state and assert what CI would do; none hands in the verdict.
 *
 * The GitHub fake deliberately ignores the `app_id` and `check_name` query filters and
 * returns every run it holds, so the client-side identity checks are exercised as if the
 * server filter were absent.
 */
import { runSonarcloudGate } from './check-sonarcloud-head';

export const HEAD = 'a'.repeat(40);
export const OLDER = 'b'.repeat(40);
export const SONAR_APP = { id: 12526, slug: 'sonarqubecloud' };
export const AGENT_APP = { id: 999, slug: 'simple-agent-manager' };
export const PUSHED_AT = '2026-12-29T10:00:00Z';
export const T0 = Date.parse(PUSHED_AT);
export const MINUTE = 60_000;
export const RUN_ID = '42';
export const JOB_ID = 4242;
/** 40+ characters: the default minimum reason length. */
export const REASON = 'SonarCloud posted nothing for this push and the next one was analysed';

export type Run = Record<string, unknown>;

export function sonarRun(overrides: Partial<Run> = {}): Run {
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

export const failedRun = (overrides: Partial<Run> = {}) =>
  sonarRun({ conclusion: 'failure', output: { title: 'Quality Gate failed' }, ...overrides });

export const runningRun = (overrides: Partial<Run> = {}) =>
  sonarRun({ status: 'in_progress', conclusion: null, completed_at: null, ...overrides });

export interface CommentFixture {
  login: string;
  type?: string;
  body: string;
  createdAt?: string;
  edited?: boolean;
  /** Who edited it; defaults to the author. `null` means GitHub reports no editor. */
  editor?: string | null;
  minimized?: boolean;
  deletedAuthor?: boolean;
}

export function comment(c: CommentFixture) {
  return {
    url: `https://github.com/o/r/pull/1#issuecomment-${c.login}-${c.createdAt ?? 'x'}`,
    body: c.body,
    createdAt: c.createdAt ?? '2026-12-29T11:00:00Z',
    lastEditedAt: c.edited ? '2026-12-29T11:05:00Z' : null,
    isMinimized: c.minimized ?? false,
    author: c.deletedAuthor ? null : { login: c.login, __typename: c.type ?? 'User' },
    editor: c.edited ? (c.editor === null ? null : { login: c.editor ?? c.login }) : null,
  };
}

export const neverRan = (commit = HEAD, reason = REASON) =>
  `SonarCloud exception: never ran\nCommit: ${commit}\nReason: ${reason}`;

export const findingIncorrect = (lines: string[], commit = HEAD) =>
  ['SonarCloud exception: finding incorrect', `Commit: ${commit}`, ...lines].join('\n');

export interface Finding {
  key: string;
  rule: string;
  message?: string;
}

export interface SonarState {
  analysedCommit?: string | null;
  conditions?: Array<{ metricKey: string; status?: string }>;
  issues?: Record<string, Finding[]>;
  /** Override SonarCloud's reported total (to exceed the page). */
  issueTotal?: number;
  hotspots?: Finding[];
  down?: boolean;
}

export interface GitHubState {
  runs: Run[];
  /** SonarCloud suite creation; `null` = no suite. Defaults to PUSHED_AT. */
  suiteCreatedAt?: string | null;
  workflowRunCreatedAt?: string;
  comments?: ReturnType<typeof comment>[];
  permissions?: Record<string, string>;
  /** Number of initial check-run calls that fail with HTTP 502. */
  failingRunCalls?: number;
  /** Every GraphQL comments call fails with this response. */
  commentsFailure?: { status: number; headers?: Record<string, string> };
  sonar?: SonarState;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

function sonarResponse(url: URL, sonar: SonarState): Response {
  if (sonar.down) return json({ errors: [{ msg: 'down' }] }, 503);
  const analysed = sonar.analysedCommit === undefined ? HEAD : sonar.analysedCommit;
  switch (url.pathname) {
    case '/api/project_pull_requests/list':
      return json({
        pullRequests: [
          { key: '7', commit: { sha: OLDER } },
          { key: '1', ...(analysed ? { commit: { sha: analysed } } : {}) },
        ],
      });
    case '/api/qualitygates/project_status':
      return json({
        projectStatus: {
          status: 'ERROR',
          conditions: (sonar.conditions ?? []).map((c) => ({
            status: c.status ?? 'ERROR',
            metricKey: c.metricKey,
            actualValue: '4',
            errorThreshold: '1',
          })),
        },
      });
    case '/api/issues/search': {
      const issues = sonar.issues?.[url.searchParams.get('types') ?? ''] ?? [];
      return json({
        total: sonar.issueTotal ?? issues.length,
        issues: issues.map((i) => ({ ...i, message: i.message ?? 'm' })),
      });
    }
    case '/api/hotspots/search':
      return json({
        paging: { total: (sonar.hotspots ?? []).length },
        hotspots: (sonar.hotspots ?? []).map((h) => ({ key: h.key, ruleKey: h.rule })),
      });
    default:
      return json({ message: 'not found' }, 404);
  }
}

export function fakeServices(state: GitHubState) {
  const calls: string[] = [];
  let runCalls = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname}${url.search}`);
    if (url.host === 'sonar.test') return sonarResponse(url, state.sonar ?? {});
    if (url.pathname === `/repos/o/r/commits/${HEAD}/check-runs`) {
      runCalls += 1;
      if (runCalls <= (state.failingRunCalls ?? 0)) return json({ message: 'bad gateway' }, 502);
      return json({ check_runs: state.runs });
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
    if (url.pathname === `/repos/o/r/actions/runs/${RUN_ID}`) {
      return json({
        created_at: state.workflowRunCreatedAt ?? PUSHED_AT,
        // A re-run moves this, never created_at.
        run_started_at: '2026-12-29T23:00:00Z',
      });
    }
    if (url.pathname === `/repos/o/r/actions/runs/${RUN_ID}/jobs`) {
      return json({
        jobs: [
          { id: 1, name: 'Lint' },
          { id: JOB_ID, name: 'SonarCloud on PR head' },
        ],
      });
    }
    if (url.pathname === '/graphql') {
      if (state.commentsFailure) {
        return json(
          { message: 'nope' },
          state.commentsFailure.status,
          state.commentsFailure.headers
        );
      }
      return json({
        data: { repository: { pullRequest: { comments: { nodes: state.comments ?? [] } } } },
      });
    }
    const permission = /^\/repos\/o\/r\/collaborators\/([^/]+)\/permission$/.exec(url.pathname);
    if (permission?.[1]) {
      const login = decodeURIComponent(permission[1]);
      return json({ permission: state.permissions?.[login] ?? 'none' });
    }
    return json({ message: 'not found' }, 404);
  };
  return { fetchImpl, calls };
}

export const BLOCK = { SONARCLOUD_GATE_ON_FAILURE: 'block', SONARCLOUD_GATE_ON_MISSING: 'block' };
export const REPORT = {
  SONARCLOUD_GATE_ON_FAILURE: 'report',
  SONARCLOUD_GATE_ON_MISSING: 'report',
};

export async function runGate(
  state: GitHubState,
  env: Record<string, string | undefined> = {},
  now = T0 + MINUTE
) {
  const services = fakeServices(state);
  let clock = now;
  const lines: string[] = [];
  const sleeps: number[] = [];
  const outcome = await runSonarcloudGate({
    env: {
      GITHUB_TOKEN: 'test-token',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_API_URL: 'https://api.github.test',
      GITHUB_RUN_ID: RUN_ID,
      SONARCLOUD_HEAD_SHA: HEAD,
      SONARCLOUD_PR_NUMBER: '1',
      SONARCLOUD_PR_CREATED_AT: '2026-12-29T09:00:00Z',
      SONARCLOUD_API_URL: 'https://sonar.test/api',
      ...BLOCK,
      ...env,
    },
    fetchImpl: services.fetchImpl,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    log: (line) => lines.push(line),
    readSonarProperties: () => 'sonar.organization=o\nsonar.projectKey=o_r\n',
  });
  return { ...outcome, lines, output: lines.join('\n'), sleeps, calls: services.calls };
}
