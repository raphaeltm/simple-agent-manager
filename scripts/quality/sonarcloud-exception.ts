/**
 * The agent-written SonarCloud exception (decision by the repository owner, 2026-12-29):
 * an agent may treat a PR as SonarCloud-green when SonarCloud never ran on the head
 * commit after a fair wait, or when it can show that each SonarCloud finding is wrong.
 *
 * It is a PR conversation comment, because editing the PR body restarts the whole CI run
 * while a comment does not; recording one costs a re-run of the SonarCloud job only. The
 * marker must be the comment's first line, so a quoted or fenced example never counts.
 *
 *     SonarCloud exception: never ran
 *     Commit: <the full 40-character head SHA>
 *     Reason: <why this is SonarCloud failing to run, not a problem with the code>
 *
 *     SonarCloud exception: finding incorrect
 *     Commit: <the full 40-character head SHA>
 *     new_security_rating: <why the failed condition is wrong>
 *     <issue key>: <why this finding is wrong>              (each issue key on one line;
 *     <issue key>, <issue key>: <one cause>                 several may share a line)
 *
 * What the job checks mechanically: who wrote it, that nobody else edited it, that it
 * names the exact head, that its case matches SonarCloud's live state, the measured wait
 * for "never ran", and for "finding incorrect" that every failed condition and every
 * finding behind it has its own line with a reason of a minimum length, no two reasons
 * identical. A failed condition the job cannot list findings for is refused rather than
 * accepted on one line. What it cannot check is whether a reason is true; it prints the
 * whole text in the job summary for the reader to judge.
 */
import type { FailedCondition, PullRequestComment, SonarFinding } from './sonarcloud-clients';
import type { SonarState } from './sonarcloud-head-gate';

export type ExceptionCase = 'never ran' | 'finding incorrect';

/** GitHub permissions that may write an exception. Read, triage and none may not. */
export const EXCEPTION_AUTHOR_PERMISSIONS: ReadonlySet<string> = new Set(['admin', 'write']);

const MARKER = 'sonarcloud exception:';
/**
 * `key: reason` or `key1, key2: reason`, where a key is a metric or an issue key. Parsed by
 * splitting at the first colon, with no backtracking pattern, so it runs in linear time on
 * any input (comments from anyone are parsed before their author is checked).
 */
const KEY = /^[A-Za-z0-9_.-]+$/;

function keyedLine(line: string): { keys: string[]; reason: string } | null {
  const colon = line.indexOf(':');
  if (colon < 0) return null;
  const reason = line.slice(colon + 1);
  if (!/^[ \t]/.test(reason) || reason.trim() === '') return null;
  const head = line.slice(0, colon).replace(/^[-*][ \t]+/, '');
  const keys = head.split(',').map((key) => key.trim().replace(/^`|`$/g, ''));
  return keys.every((key) => KEY.test(key)) ? { keys, reason: reason.trim() } : null;
}
const COMMIT_VALUE = /^`?([0-9a-f]{40})`?$/;
const RESERVED_KEYS = new Set(['commit', 'reason']);

export interface ParsedException {
  /** The case as written, lower-cased; checked against the two known cases. */
  caseText: string;
  commit: string | null;
  reason: string | null;
  /**
   * Keyed reasons for the "finding incorrect" case: `key -> { reason, line }`. One line
   * may name several keys (`KEY1, KEY2: reason`) when one cause explains them; `line`
   * identifies it, so the shared reason counts once; `shared` marks a line naming several.
   */
  keyed: Map<string, { reason: string; line: number; shared: boolean }>;
  /**
   * Names written on more than one line. Only the keys SonarCloud reports must appear once;
   * a repeated word of prose ("Note:") is not one of them.
   */
  repeated: string[];
}

/** Every line break GitHub or Markdown honours, a lone carriage return included. */
export const LINE_BREAK = /\r\n|\r|\n/;

function valueAfter(line: string, label: string): string | null {
  return line.toLowerCase().startsWith(label) ? line.slice(label.length).trim() : null;
}

/**
 * Null when the comment is not an exception: its first non-blank line, unindented, must
 * be the marker. A marker inside a code fence, an HTML comment, a quote or an indented
 * block therefore never counts.
 */
export function parseExceptionComment(body: string): ParsedException | null {
  const lines = body.split(LINE_BREAK);
  const first = lines.findIndex((line) => line.trim() !== '');
  if (first < 0) return null;
  const caseText = valueAfter(lines[first] ?? '', MARKER);
  if (caseText === null) return null;
  let commit: string | null = null;
  let reason: string | null = null;
  const keyed = new Map<string, { reason: string; line: number; shared: boolean }>();
  const repeated: string[] = [];
  for (const [index, raw] of lines.slice(first + 1).entries()) {
    const line = raw.trim();
    const commitValue = valueAfter(line, 'commit:');
    if (commitValue !== null) {
      commit ??= COMMIT_VALUE.exec(commitValue)?.[1] ?? null;
      continue;
    }
    const reasonValue = valueAfter(line, 'reason:');
    if (reasonValue !== null) {
      reason ??= reasonValue || null;
      continue;
    }
    const entry = keyedLine(line);
    if (!entry) continue;
    if (entry.keys.some((key) => RESERVED_KEYS.has(key.toLowerCase()))) continue;
    for (const key of entry.keys) {
      if (keyed.has(key)) repeated.push(key);
      else keyed.set(key, { reason: entry.reason, line: index, shared: entry.keys.length > 1 });
    }
  }
  return {
    caseText: caseText.toLowerCase().replace(/\s+/g, ' '),
    commit,
    reason,
    keyed,
    repeated,
  };
}

/** A failed quality-gate condition and, where it has them, the findings behind it. */
export interface ConditionFindings extends FailedCondition {
  /**
   * The findings behind the condition. Null for a metric that has none to name
   * (coverage, duplication), and for a metric the job does not know (`unknown`).
   */
  findings: SonarFinding[] | null;
  /** True for a metric that is neither mapped to findings nor known to have none. */
  unknown?: boolean;
  /** SonarCloud's total, which can exceed what one page returned. */
  total: number;
}

export interface SonarFindingsReport {
  /** The commit SonarCloud's latest analysis of this PR was for. */
  analysedCommit: string | null;
  conditions: ConditionFindings[];
}

export interface ExceptionContext {
  headSha: string;
  state: SonarState;
  /** When SonarCloud's chance to run began (see `waitStartedAt`), or null if unknown. */
  waitStartedAt: string | null;
  now: number;
  waitMs: number;
  minReasonChars: number;
  /** GraphQL logins (no `[bot]` suffix) of the app accounts allowed to write one. */
  allowedBots: ReadonlySet<string>;
  permissionOf: (login: string) => Promise<string>;
  /** Read lazily, only for a "finding incorrect" comment; may throw. */
  sonarFindings: () => Promise<SonarFindingsReport>;
}

export interface ExceptionGrant {
  exceptionCase: ExceptionCase;
  login: string;
  url: string;
  createdAt: string;
  /** The comment's full text, for the job summary. Untrusted: render it quoted. */
  text: string;
}

export interface ExceptionEvaluation {
  grant: ExceptionGrant | null;
  /** Comments that carried the marker but did not count, with the reason. */
  ignored: Array<{ login: string; url: string; why: string }>;
}

const minutes = (ms: number) => Math.floor(ms / 60_000);

/** Why the author may not write an exception, or null if they may. */
async function authorProblem(
  comment: PullRequestComment,
  context: ExceptionContext
): Promise<string | null> {
  const author = comment.author;
  if (!author) return 'its author account no longer exists';
  if (comment.lastEditedAt && comment.editor?.login !== author.login) {
    return `its text was edited by ${comment.editor?.login ?? 'an unknown account'}, not its author`;
  }
  if (author.__typename === 'Bot') {
    return context.allowedBots.has(author.login)
      ? null
      : `${author.login} is an app account that is not allowed to write exceptions`;
  }
  if (author.__typename !== 'User') return `its author is a ${author.__typename}, not a user`;
  const permission = await context.permissionOf(author.login);
  return EXCEPTION_AUTHOR_PERMISSIONS.has(permission)
    ? null
    : `${author.login} has ${permission} permission on the repository; an exception needs write or admin`;
}

function reasonProblem(
  label: string,
  reason: string | undefined | null,
  min: number
): string | null {
  if (!reason) return `${label} has no reason`;
  return reason.length < min ? `the reason for ${label} is shorter than ${min} characters` : null;
}

/**
 * "never ran" applies when SonarCloud produced no verdict and has had its full chance:
 * N minutes to start, measured from when it could start, and N minutes to finish (or to
 * be re-run, for a run that ended without a verdict), measured from its own start.
 */
function neverRanProblem(parsed: ParsedException, context: ExceptionContext): string | null {
  const { state } = context;
  if (state.kind === 'failure') {
    return 'SonarCloud did complete on this commit with a failed quality gate; "never ran" does not apply (a live result always wins over this case)';
  }
  if (state.kind === 'success') return 'SonarCloud passed on this commit';
  const since = state.kind === 'missing' ? context.waitStartedAt : state.run.started_at;
  if (!since) {
    return 'the job cannot tell when SonarCloud could have started, so the wait cannot be measured';
  }
  const waited = context.now - Date.parse(since);
  if (Number.isNaN(waited)) return `the job cannot read the time ${since}`;
  if (waited < context.waitMs) {
    const what = state.kind === 'missing' ? 'to start' : 'since its run started';
    return `too early: SonarCloud has had ${minutes(Math.max(0, waited))} of the ${minutes(context.waitMs)} minutes it is given ${what}`;
  }
  return reasonProblem('"never ran"', parsed.reason, context.minReasonChars);
}

/** Every failed condition and every finding behind it needs its own reasoned line. */
async function findingIncorrectProblem(
  parsed: ParsedException,
  context: ExceptionContext
): Promise<string | null> {
  if (context.state.kind !== 'failure') {
    return `SonarCloud's state on this commit is ${context.state.kind}, not a failed quality gate`;
  }
  let report: SonarFindingsReport;
  try {
    report = await context.sonarFindings();
  } catch (error) {
    return `the job could not read SonarCloud's findings (${error instanceof Error ? error.message : String(error)})`;
  }
  if (report.analysedCommit !== context.headSha) {
    return `SonarCloud's latest analysis of this PR is for commit ${report.analysedCommit ?? 'none'}, not the head; the findings cannot be matched to this commit`;
  }
  if (report.conditions.length === 0) return 'SonarCloud lists no failed condition for this PR';

  const reported = new Set(
    report.conditions.flatMap((condition) => [
      condition.metricKey,
      ...(condition.findings ?? []).map((finding) => finding.key),
    ])
  );
  const repeated = [...new Set(parsed.repeated.filter((key) => reported.has(key)))];
  if (repeated.length > 0) {
    return `each key must appear on one line only; named again: ${repeated.slice(0, 10).join(', ')}`;
  }
  // A condition's line is about the condition: findings with one cause may share a line,
  // but a condition named beside other keys would let one sentence cover everything.
  const sharedConditions = report.conditions
    .map((condition) => condition.metricKey)
    .filter((key) => parsed.keyed.get(key)?.shared);
  if (sharedConditions.length > 0) {
    return `a failed condition needs a line of its own, not shared with other keys: ${sharedConditions.slice(0, 10).join(', ')}`;
  }
  const missing: string[] = [];
  /** Reasons by line: a line naming several keys gives one reason, counted once. */
  const used = new Map<number, string>();
  const need = (key: string, label = key) => {
    const entry = parsed.keyed.get(key);
    if (reasonProblem(label, entry?.reason, context.minReasonChars)) missing.push(label);
    else if (entry) used.set(entry.line, entry.reason);
  };
  for (const condition of report.conditions) {
    if (condition.unknown) {
      return `the job does not know which findings stand behind ${condition.metricKey}, so it cannot check them; fix the finding, or map the metric in scripts/quality/sonarcloud-exception.ts`;
    }
    need(condition.metricKey);
    if (!condition.findings) continue;
    if (condition.findings.length === 0) {
      return `${condition.metricKey} failed but SonarCloud returned no open findings behind it, so they cannot be checked one by one`;
    }
    if (condition.total > condition.findings.length) {
      return `${condition.metricKey} has ${condition.total} findings, more than the job can read and check`;
    }
    for (const finding of condition.findings) {
      need(finding.key, `${finding.key} (rule ${finding.rule})`);
    }
  }
  if (missing.length > 0) {
    const shown = missing.slice(0, 10).join(', ');
    const more = missing.length > 10 ? ` and ${missing.length - 10} more` : '';
    return `these need their own line with a reason of at least ${context.minReasonChars} characters: ${shown}${more}`;
  }
  const normalised = [...used.values()].map((reason) => reason.toLowerCase().replace(/\s+/g, ' '));
  if (new Set(normalised).size !== normalised.length) {
    return 'two or more lines give the same reason; name findings with one cause on one line (KEY1, KEY2: reason), or give each its own reason';
  }
  return null;
}

/**
 * Find the newest exception comment that holds for this head. Nothing an agent sets in a
 * label or the PR body is read. The live SonarCloud state is re-read on every run, so a
 * result that arrives later always wins over an older "never ran" comment.
 */
export async function evaluateException(
  comments: readonly PullRequestComment[],
  context: ExceptionContext
): Promise<ExceptionEvaluation> {
  const ignored: ExceptionEvaluation['ignored'] = [];
  // One permission read per author, however many comments they wrote.
  const permissions = new Map<string, ReturnType<ExceptionContext['permissionOf']>>();
  const readPermission = context.permissionOf;
  const permissionOf: ExceptionContext['permissionOf'] = (login) => {
    let permission = permissions.get(login);
    if (!permission) {
      permission = readPermission(login);
      permissions.set(login, permission);
    }
    return permission;
  };
  context = { ...context, permissionOf };
  const ordered = [...comments].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const comment of ordered) {
    const parsed = parseExceptionComment(comment.body);
    if (!parsed) continue;
    const login = comment.author?.login ?? '(deleted account)';
    const problem = await commentProblem(comment, parsed, context);
    if (problem) {
      ignored.push({ login, url: comment.url, why: problem });
      continue;
    }
    return {
      grant: {
        exceptionCase: parsed.caseText as ExceptionCase,
        login,
        url: comment.url,
        createdAt: comment.createdAt,
        text: comment.body,
      },
      ignored,
    };
  }
  return { grant: null, ignored };
}

async function commentProblem(
  comment: PullRequestComment,
  parsed: ParsedException,
  context: ExceptionContext
): Promise<string | null> {
  if (comment.isMinimized) return 'the comment is hidden';
  // The commit first: it costs no API call, so a stranger's comment for another head
  // spends none of them.
  if (parsed.commit !== context.headSha) {
    return parsed.commit
      ? `it names commit ${parsed.commit}, not the head ${context.headSha}`
      : 'it has no `Commit: <full head SHA>` line';
  }
  let author: string | null;
  try {
    author = await authorProblem(comment, context);
  } catch (error) {
    // One unreadable author refuses that comment only, never the other comments.
    return `its author's permission could not be read (${error instanceof Error ? error.message : String(error)})`;
  }
  if (author) return author;
  if (parsed.caseText === 'never ran') return neverRanProblem(parsed, context);
  if (parsed.caseText === 'finding incorrect') return findingIncorrectProblem(parsed, context);
  return 'its case must be "never ran" or "finding incorrect"';
}

/** Which findings stand behind a failed condition. */
const FINDINGS_BEHIND: Record<string, { issueType: string } | { hotspots: true }> = {
  new_security_rating: { issueType: 'VULNERABILITY' },
  security_rating: { issueType: 'VULNERABILITY' },
  new_reliability_rating: { issueType: 'BUG' },
  reliability_rating: { issueType: 'BUG' },
  new_maintainability_rating: { issueType: 'CODE_SMELL' },
  sqale_rating: { issueType: 'CODE_SMELL' },
  new_security_hotspots_reviewed: { hotspots: true },
  security_hotspots_reviewed: { hotspots: true },
};

/**
 * Conditions with no individual findings to name: a line for the condition is enough.
 * Any metric in neither list is refused, so a new or renamed rating cannot pass on one
 * line.
 */
const METRICS_WITHOUT_FINDINGS: ReadonlySet<string> = new Set([
  'coverage',
  'new_coverage',
  'line_coverage',
  'new_line_coverage',
  'branch_coverage',
  'new_branch_coverage',
  'duplicated_lines_density',
  'new_duplicated_lines_density',
  'duplicated_lines',
  'new_duplicated_lines',
  'duplicated_blocks',
  'new_duplicated_blocks',
]);

export interface SonarFindingsSource {
  analysedCommit(prNumber: number): Promise<string | null>;
  failedConditions(prNumber: number): Promise<FailedCondition[]>;
  openIssues(prNumber: number, type: string): Promise<{ total: number; findings: SonarFinding[] }>;
  hotspotsToReview(prNumber: number): Promise<{ total: number; findings: SonarFinding[] }>;
}

export async function readSonarFindings(
  source: SonarFindingsSource,
  prNumber: number
): Promise<SonarFindingsReport> {
  const [analysedCommit, failed] = await Promise.all([
    source.analysedCommit(prNumber),
    source.failedConditions(prNumber),
  ]);
  const conditions: ConditionFindings[] = [];
  for (const condition of failed) {
    const behind = FINDINGS_BEHIND[condition.metricKey];
    if (!behind) {
      const unknown = !METRICS_WITHOUT_FINDINGS.has(condition.metricKey);
      conditions.push({ ...condition, findings: null, total: 0, unknown });
      continue;
    }
    const page =
      'hotspots' in behind
        ? await source.hotspotsToReview(prNumber)
        : await source.openIssues(prNumber, behind.issueType);
    conditions.push({ ...condition, findings: page.findings, total: page.total });
  }
  return { analysedCommit, conditions };
}
