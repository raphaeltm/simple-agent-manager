// Every read the installation service makes from public GitHub: the latest release, the
// forward-only comparison and the raw installer files (source-policy.ts, main-integrity.ts).
//
// Why this exists: the service runs on Cloudflare's shared Worker egress, and GitHub allows 60
// anonymous REST calls per hour per address. Those addresses are shared with everyone else's
// Workers, so anonymous REST calls fail intermittently. Updates are the only way a service gets
// new code, so a service that cannot read GitHub can never be fixed by an update. Therefore:
// - the latest release is resolved over git's smart-HTTP protocol (`latestRelease`), which the
//   REST quota does not count;
// - every read retries transient refusals (rate limits, 5xx, timeouts, lost connections) with
//   bounded backoff inside one time budget per owner action (`githubReads`);
// - an owner may add a read-only GitHub token (github-token.ts), sent only to GitHub's API and
//   raw hosts, which lifts the limit to the token's own quota;
// - every failed read is logged by check, status and GitHub's rate-limit headers, and the page
//   names the check that failed (`readFailureSentence`). Tokens and response bodies never are.
import { positive } from './html';

/** The public upstream every installation reads. Fixed in reviewed source. */
export const UPSTREAM_REPOSITORY = 'raphaeltm/simple-agent-manager';
export const GITHUB_API = 'https://api.github.com/repos/' + UPSTREAM_REPOSITORY;
export const GITHUB_RAW = 'https://raw.githubusercontent.com/' + UPSTREAM_REPOSITORY + '/';
const GIT_UPLOAD_PACK = 'https://github.com/' + UPSTREAM_REPOSITORY + '.git/git-upload-pack';
const USER_AGENT = 'SAM-owner-maintenance';
/** Hosts the owner's token may be sent to. Never github.com, an Artifacts or any other host. */
const TOKEN_HOSTS = ['api.github.com', 'raw.githubusercontent.com'];

/** Which read failed, as the logs and the page name it. */
export type ReadCheck = 'release' | 'compare' | 'commit' | 'raw' | 'artifacts';
/** Why it failed. Only rate-limited, server-error, timeout and network are retried. */
export type ReadCause =
  'rate-limited' | 'server-error' | 'timeout' | 'network' | 'refused' | 'missing' | 'invalid';
export interface ReadFailureInfo {
  check: ReadCheck;
  cause: ReadCause;
  status?: number;
  /** When GitHub said its limit resets (epoch ms), if it said. */
  resetAt?: number;
}
/** A failed read. Its message keeps the old sentinels: 'Source missing' / 'Source unavailable'. */
export class ReadFailure extends Error {
  constructor(public info: ReadFailureInfo) {
    super(info.cause === 'missing' ? 'Source missing' : 'Source unavailable');
  }
}

export const DEFAULT_GITHUB_READ_BUDGET_SECONDS = 45;
export const DEFAULT_GITHUB_READ_ATTEMPTS = 3;
export const DEFAULT_GITHUB_READ_BACKOFF_MS = 1000;
/** One attempt never waits longer than this, whatever budget remains. */
const ATTEMPT_TIMEOUT_MS = 10000;
/** A retry is not started with less than this left: it could not finish. */
const MIN_ATTEMPT_MS = 1000;

/** The settings and deadline for all GitHub reads of one owner action or one job start. */
export interface GithubReads {
  /** The owner's read-only token (github-token.ts), or absent. A secret: never log it. */
  token?: string;
  deadline: number;
  attempts: number;
  backoffMs: number;
}
export interface GithubReadEnv {
  GITHUB_READ_TOKEN?: string;
  GITHUB_READ_BUDGET_SECONDS?: string;
  GITHUB_READ_ATTEMPTS?: string;
  GITHUB_READ_BACKOFF_MS?: string;
}
/** Starts the budget for one action. Call once per action and pass the result down. */
export function githubReads(env: GithubReadEnv = {}, now = Date.now()): GithubReads {
  const token = env.GITHUB_READ_TOKEN?.trim();
  return {
    ...(token ? { token } : {}),
    deadline:
      now +
      positive(env.GITHUB_READ_BUDGET_SECONDS, DEFAULT_GITHUB_READ_BUDGET_SECONDS, 300) * 1000,
    attempts: positive(env.GITHUB_READ_ATTEMPTS, DEFAULT_GITHUB_READ_ATTEMPTS, 6),
    backoffMs:
      env.GITHUB_READ_BACKOFF_MS === '0'
        ? 0
        : positive(env.GITHUB_READ_BACKOFF_MS, DEFAULT_GITHUB_READ_BACKOFF_MS, 30000),
  };
}

/** GitHub's rate-limit headers, as logged. All public values; absent ones are omitted. */
function rateLimitHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [
    'x-ratelimit-limit',
    'x-ratelimit-remaining',
    'x-ratelimit-used',
    'x-ratelimit-reset',
    'x-ratelimit-resource',
    'retry-after',
  ]) {
    const value = headers.get(name);
    // Bounded and character-checked: these come from a remote service.
    if (value && /^[A-Za-z0-9_.-]{1,32}$/.test(value))
      out[name.replace(/^x-ratelimit-/, '')] = value;
  }
  return out;
}

/** A rate-limited answer with no wait in its headers: GitHub asks for at least a minute. */
const UNSPECIFIED_RATE_LIMIT_WAIT_MS = 60000;
/** How much of a 403's body is read to find GitHub's rate-limit message. Never logged. */
const REFUSAL_BODY_LIMIT = 4096;

/**
 * Whether a refusal is GitHub's rate limiting (primary or secondary), per GitHub's REST docs:
 * 429; a 403 with `x-ratelimit-remaining: 0` or `retry-after`; or a 403 whose error message
 * names a rate limit (a secondary limit may carry neither header). Consumes the body of a 403
 * it has to read; the caller discards it either way.
 */
async function rateLimited(response: Response): Promise<boolean> {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  if (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'))
    return true;
  try {
    const text = new TextDecoder().decode(
      await boundedBody(response, REFUSAL_BODY_LIMIT, 'compare')
    );
    return /rate limit/i.test(text);
  } catch {
    return false;
  }
}

/** How long to wait before retrying a rate-limited read, in ms. */
function requestedWait(response: Response, now: number): number {
  const after = Number(response.headers.get('retry-after'));
  if (Number.isFinite(after) && after >= 0 && response.headers.has('retry-after'))
    return after * 1000;
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  if (response.headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset) && reset > 0)
    return Math.max(0, reset * 1000 - now);
  return UNSPECIFIED_RATE_LIMIT_WAIT_MS;
}

function resetAt(response: Response): number | undefined {
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  return Number.isFinite(reset) && reset > 0 ? reset * 1000 : undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type GithubRequestInit = { method?: string; headers?: Record<string, string>; body?: BodyInit };

/**
 * Fetches a public GitHub URL with retries inside the action's budget. Returns the first OK
 * response (headers only: use `githubBytes` to read a body); throws ReadFailure naming the check
 * and cause otherwise. 404 is never retried.
 */
export async function githubFetch(
  check: ReadCheck,
  url: string,
  reads: GithubReads,
  init: GithubRequestInit = {}
): Promise<Response> {
  return (await githubRequest(check, url, reads, init)).response;
}

/**
 * Fetches and reads a bounded body, the body read being part of the same attempt: a connection
 * that drops after the headers is retried like one that drops before them. An oversized body is
 * not retried (ReadFailure 'invalid').
 */
export async function githubBytes(
  check: ReadCheck,
  url: string,
  reads: GithubReads,
  limit: number,
  init: GithubRequestInit = {}
): Promise<Uint8Array> {
  return (await githubRequest(check, url, reads, init, limit)).body ?? new Uint8Array();
}

async function githubRequest(
  check: ReadCheck,
  url: string,
  reads: GithubReads,
  init: GithubRequestInit,
  bodyLimit?: number
): Promise<{ response: Response; body?: Uint8Array }> {
  const host = new URL(url).hostname;
  const authenticated = !!reads.token && TOKEN_HOSTS.includes(host);
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    ...(host === 'api.github.com' ? { Accept: 'application/vnd.github+json' } : {}),
    ...init.headers,
    ...(authenticated ? { Authorization: 'Bearer ' + reads.token } : {}),
  };
  let last: ReadFailureInfo = { check, cause: 'timeout' };
  for (let attempt = 1; attempt <= reads.attempts; attempt++) {
    const remaining = reads.deadline - Date.now();
    // The first attempt runs whenever any budget is left; a retry needs a useful slice of it.
    if (remaining <= 0 || (attempt > 1 && remaining < MIN_ATTEMPT_MS)) break;
    let response: Response;
    let body: Uint8Array | undefined;
    try {
      response = await fetch(url, {
        method: init.method ?? 'GET',
        headers,
        body: init.body,
        // With the owner's token attached, a redirect is refused rather than followed, so the
        // token can never be carried anywhere but the fixed URL (a 3xx is a plain refusal).
        redirect: authenticated ? 'manual' : 'follow',
        signal: AbortSignal.timeout(Math.min(ATTEMPT_TIMEOUT_MS, remaining)),
      });
      if (response.ok && bodyLimit !== undefined)
        body = await boundedBody(response, bodyLimit, check);
    } catch (error) {
      // An oversized or unreadable body is an answer, not a transient fault.
      if (error instanceof ReadFailure) throw error;
      const name = (error as { name?: unknown } | null)?.name;
      last = {
        check,
        cause: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
      };
      const again = attempt < reads.attempts && reads.deadline - Date.now() >= MIN_ATTEMPT_MS;
      logFailure(last, attempt, authenticated, {}, again);
      if (!again) break;
      await backoff(reads, attempt);
      continue;
    }
    if (response.ok) return { response, body };
    const status = response.status;
    const limited = await rateLimited(response);
    // Not awaited: a refusal's body is discarded, and waiting on its cancellation gains nothing.
    void response.body?.cancel().catch(() => undefined);
    if (status === 404) {
      // Not logged as a fault: a missing file or commit is an answer.
      throw new ReadFailure({ check, cause: 'missing', status });
    }
    last = {
      check,
      cause: limited ? 'rate-limited' : status >= 500 ? 'server-error' : 'refused',
      status,
      ...(limited && resetAt(response) ? { resetAt: resetAt(response) } : {}),
    };
    const retryable = limited || status >= 500;
    const wait = limited ? requestedWait(response, Date.now()) : undefined;
    // A wait GitHub asks for that does not fit the budget cannot succeed: stop now.
    const fits = wait === undefined || Date.now() + wait + MIN_ATTEMPT_MS <= reads.deadline;
    const again = retryable && fits && attempt < reads.attempts;
    logFailure(last, attempt, authenticated, rateLimitHeaders(response.headers), again);
    if (!again) break;
    if (wait !== undefined && wait > 0) await sleep(wait);
    else if (wait === undefined) await backoff(reads, attempt);
  }
  throw new ReadFailure(last);
}

async function backoff(reads: GithubReads, attempt: number): Promise<void> {
  const delay = Math.min(
    reads.backoffMs * 2 ** (attempt - 1),
    reads.deadline - Date.now() - MIN_ATTEMPT_MS
  );
  if (delay > 0) await sleep(delay);
}

/**
 * One structured line per failed attempt. Never the token, the URL's query or the body.
 * `authenticated`: whether the owner's GitHub read token was sent (always false for Artifacts).
 */
export function logFailure(
  info: ReadFailureInfo,
  attempt: number,
  authenticated: boolean,
  rateLimit: Record<string, string>,
  willRetry: boolean
): void {
  console.warn('Source read failed', {
    check: info.check,
    cause: info.cause,
    ...(info.status !== undefined ? { status: info.status } : {}),
    attempt,
    willRetry,
    authenticated,
    ...(Object.keys(rateLimit).length ? { rateLimit } : {}),
  });
}

/** Reads a bounded body. Throws ReadFailure('invalid') when it is larger than `limit`. */
export async function boundedBody(
  response: Response,
  limit: number,
  check: ReadCheck
): Promise<Uint8Array> {
  if (Number(response.headers.get('Content-Length') || 0) > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new ReadFailure({ check, cause: 'invalid' });
  }
  const reader = response.body?.getReader();
  if (!reader) throw new ReadFailure({ check, cause: 'invalid' });
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new ReadFailure({ check, cause: 'invalid' });
    }
    parts.push(part.value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** Bounded JSON from GitHub's API or raw host. The caller's type describes the shape only. */
export async function githubJson<T>(
  check: ReadCheck,
  url: string,
  reads: GithubReads,
  limit = 65536
): Promise<T> {
  const text = new TextDecoder().decode(await githubBytes(check, url, reads, limit));
  try {
    // The caller's type describes the expected shape only; callers check every field they use.
    const value: T = JSON.parse(text);
    return value;
  } catch {
    throw new ReadFailure({ check, cause: 'invalid' });
  }
}

// --- The latest release, over git's smart-HTTP protocol (v2 `ls-refs`) ---
//
// One POST lists every release tag with its peeled commit (about 8 KB in December 2026, growing
// by about 40 KB a year). git's protocol is not counted by the REST quota.
// Condition: "the newest published release". Signal: "the newest vYYYY.MM.DD[.N] tag", which
// release.yml pushes immediately before creating the release. They differ only between that push
// and `gh release create`, or when a release is deleted and its tag kept. Either way the commit
// is pinned, shown to the owner for approval, and passes the same forward-only and protocol checks.

const RELEASE_TAG = /^refs\/tags\/(v(\d{4})\.(\d{2})\.(\d{2})(?:\.(\d{1,4}))?)$/;
/** Largest ls-refs answer read: decades of daily tags. */
const LS_REFS_LIMIT = 4 * 1024 * 1024;

function pktLine(text: string): string {
  return (new TextEncoder().encode(text).byteLength + 4).toString(16).padStart(4, '0') + text;
}
const LS_REFS_REQUEST =
  pktLine('command=ls-refs\n') +
  pktLine('object-format=sha1\n') +
  '0001' +
  pktLine('peel\n') +
  pktLine('ref-prefix refs/tags/v\n') +
  '0000';

/** Parses a protocol v2 ls-refs answer into ref -> commit (peeled when the tag is annotated). */
export function parseLsRefs(bytes: Uint8Array): Map<string, string> {
  // Packet lengths count bytes, so the cursor moves over bytes and each payload is decoded on
  // its own: a ref name with non-ASCII characters must not shift the next packet.
  const decoder = new TextDecoder();
  const invalid = () => new ReadFailure({ check: 'release', cause: 'invalid' });
  const refs = new Map<string, string>();
  let at = 0;
  for (;;) {
    if (at + 4 > bytes.byteLength) throw invalid();
    const header = decoder.decode(bytes.subarray(at, at + 4));
    if (!/^[0-9a-f]{4}$/.test(header)) throw invalid();
    const length = Number.parseInt(header, 16);
    if (length === 0) return refs; // flush-pkt: the end of the list
    if (length < 4 || at + length > bytes.byteLength) throw invalid();
    const line = decoder.decode(bytes.subarray(at + 4, at + length)).replace(/\n$/, '');
    at += length;
    const match = /^([0-9a-f]{40}) (\S+)(?: peeled:([0-9a-f]{40}))?$/.exec(line);
    const [, sha, ref, peeled] = match ?? [];
    if (sha && ref) refs.set(ref, peeled ?? sha);
  }
}

/** Whether release key `a` (year, month, day, suffix) sorts after `b`. */
function newer(a: number[], b: number[]): boolean {
  for (let index = 0; index < a.length; index++)
    if (a[index] !== b[index]) return (a[index] ?? 0) > (b[index] ?? 0);
  return false;
}

/** The newest release tag and its commit, or throws ReadFailure('release'). */
export async function latestRelease(reads: GithubReads): Promise<{ tag: string; commit: string }> {
  const answer = await githubBytes('release', GIT_UPLOAD_PACK, reads, LS_REFS_LIMIT, {
    method: 'POST',
    headers: {
      'Git-Protocol': 'version=2',
      'Content-Type': 'application/x-git-upload-pack-request',
      Accept: 'application/x-git-upload-pack-result',
    },
    body: LS_REFS_REQUEST,
  });
  const refs = parseLsRefs(answer);
  let best: { tag: string; commit: string; key: number[] } | undefined;
  for (const [ref, commit] of refs) {
    const [, tag, year, month, day, suffix] = RELEASE_TAG.exec(ref) ?? [];
    if (!tag) continue;
    const key = [year, month, day, suffix ?? '0'].map(Number);
    if (!best || newer(key, best.key)) best = { tag, commit, key };
  }
  if (!best) throw new ReadFailure({ check: 'release', cause: 'invalid' });
  return { tag: best.tag, commit: best.commit };
}

// --- What the owner reads ---

const ACTIVITY: Record<ReadCheck, string> = {
  release: 'looking up the latest release',
  compare: 'checking that the release is newer than your installed source',
  commit: 'confirming the release commit on GitHub',
  raw: "reading the release's installer files",
  artifacts: "reading this installation's internal repo",
};

/** A fixed, escaped-safe sentence naming the failed check and what to do. */
export function readFailureSentence(info: ReadFailureInfo | undefined, tokenSet: boolean): string {
  if (!info) return 'Source compatibility could not be checked. Retry later.';
  const where = ACTIVITY[info.check];
  const source = info.check === 'artifacts' ? 'Cloudflare' : 'GitHub';
  const status = info.status !== undefined ? ' (HTTP ' + info.status + ')' : '';
  switch (info.cause) {
    case 'rate-limited': {
      const reset =
        info.resetAt && info.resetAt > Date.now()
          ? " GitHub's limit resets at " +
            new Date(info.resetAt).toISOString().slice(11, 16) +
            ' UTC.'
          : '';
      return (
        'GitHub refused the request (rate limited) while ' +
        where +
        '. Retry in a few minutes.' +
        reset +
        // The token reaches GitHub's API and raw hosts only: it cannot help the release lookup,
        // which reads github.com over git.
        (tokenSet || info.check === 'release'
          ? ''
          : ' A GitHub read token raises the limit: return to maintenance and add one under GitHub read token.')
      );
    }
    case 'server-error':
      return source + ' answered with an error' + status + ' while ' + where + '. Retry later.';
    case 'timeout':
      return source + ' did not answer in time while ' + where + '. Retry later.';
    case 'network':
      return source + ' could not be reached while ' + where + '. Retry later.';
    case 'refused':
      return (
        source +
        ' refused the request' +
        status +
        ' while ' +
        where +
        '.' +
        (tokenSet && info.status === 401
          ? ' Check the GitHub read token on the maintenance page.'
          : ' Retry later.')
      );
    case 'missing':
      return source + ' does not have what it needs while ' + where + '.';
    case 'invalid':
      return source + ' answered unexpectedly while ' + where + '. Retry later.';
  }
}
