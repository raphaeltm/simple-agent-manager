// The installation's internal Cloudflare Artifacts repo: `<service-name>-source` in the
// `default` namespace, created empty, filled from GitHub `main` by the sync job in pushes, and
// kept in sync with it (repo-sync.ts, sync-supervisor.ts).
// Builds clone from it when it holds the approved commit, else from GitHub (selectBuildSource).
//
// Authority: the service's deployment token (CF_API_TOKEN). The installer's token plan asks
// for Artifacts Read/Write only when the account offers them (credentials.ts), so every call
// here must cope with the permission or the product being absent: callers fall back to GitHub.
// Repo tokens returned by Cloudflare are secrets. They are never logged or stored; only their
// IDs are kept, to revoke them.
//
// REST reference: https://developers.cloudflare.com/artifacts/api/rest-api/ (2026-12-10).
import { logFailure } from './github-read';
import type { ServiceEnv } from './types';

export const ARTIFACTS_NAMESPACE = 'default';
/** The public upstream every installation mirrors. Fixed in reviewed source. */
export const UPSTREAM_REMOTE = 'https://github.com/raphaeltm/simple-agent-manager.git';
export const UPSTREAM_BRANCH = 'main';
const REQUEST_TIMEOUT_MS = 10000;
const RESPONSE_LIMIT = 65536;
const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export interface RepoAccess {
  token: string;
  accountId: string;
  name: string;
}
/** The access an installation service has to its internal repo, or null when it has none. */
export function internalRepoAccess(env: ServiceEnv): RepoAccess | null {
  const name = env.INSTALLATION_ID ? env.INSTALLATION_ID + '-source' : '';
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID || !/^[a-f0-9]{32}$/.test(env.CF_ACCOUNT_ID))
    return null;
  if (!NAME.test(name)) return null;
  return { token: env.CF_API_TOKEN, accountId: env.CF_ACCOUNT_ID, name };
}
/** The repo's git remote. Constructed, never taken from a response, so a token goes nowhere else. */
export function internalRemote(access: Pick<RepoAccess, 'accountId' | 'name'>): string {
  return `https://${access.accountId}.artifacts.cloudflare.net/git/${ARTIFACTS_NAMESPACE}/${access.name}.git`;
}
/** The exact remote shape the builder container accepts (installer-source-cache.mjs). */
export const INTERNAL_REMOTE_PATTERN =
  /^https:\/\/[a-f0-9]{32}\.artifacts\.cloudflare\.net\/git\/default\/[a-z0-9][a-z0-9._-]{0,62}\.git$/;

/** Why the internal repo cannot be used. Fixed sentences: shown on the service page. */
export const UNAVAILABLE = {
  noAccess: 'this service has no Cloudflare account access',
  permission: "this service's Cloudflare token lacks the Artifacts permission",
  product: 'this Cloudflare account does not offer Artifacts',
} as const;

export type RepoState =
  | { state: 'ready' }
  /** The repo exists but its branch has no commit yet: the sync job fills it. */
  | { state: 'empty' }
  | { state: 'missing' }
  | { state: 'unavailable'; reason: string }
  | { state: 'error'; reason: string };

interface Envelope {
  success?: boolean;
  errors?: { code?: unknown }[];
  result?: unknown;
}
interface Reply {
  status: number;
  body: Envelope | null;
}

async function request(access: RepoAccess, path: string, init: RequestInit = {}): Promise<Reply> {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${access.accountId}/artifacts/namespaces/${ARTIFACTS_NAMESPACE}${path}`,
    {
      ...init,
      headers: {
        Authorization: 'Bearer ' + access.token,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }
  );
  const text = await boundedText(response, RESPONSE_LIMIT);
  let parsed: unknown = null;
  try {
    parsed = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    parsed = null;
  }
  return { status: response.status, body: envelope(parsed) };
}

/** The parts of Cloudflare's v4 envelope this module reads, checked at runtime. */
function envelope(value: unknown): Envelope | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  return {
    success: record.success === true,
    errors: Array.isArray(record.errors)
      ? record.errors.map((error: unknown) => ({
          code:
            error && typeof error === 'object'
              ? (error as Record<string, unknown>).code
              : undefined,
        }))
      : [],
    result: record.result,
  };
}

async function boundedText(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '',
    size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return '';
    }
    text += decoder.decode(part.value, { stream: true });
  }
  return text + decoder.decode();
}

const hasCode = (reply: Reply, code: number) =>
  !!reply.body?.errors?.some((error) => error.code === code);
// 10200: "Repository not found" (observed on the staging account, 2026-12-10).
const REPO_NOT_FOUND = 10200;

/** Classifies a refusal that is not about this particular repo or commit. */
function refusal(reply: Reply, action = 'answered'): RepoState {
  if (reply.status === 401 || reply.status === 403)
    return { state: 'unavailable', reason: UNAVAILABLE.permission };
  // An unknown route (Cloudflare code 7000/7003) or a bad-request on the namespace means the
  // account has no Artifacts at all.
  if (reply.status === 404 || reply.status === 400)
    return { state: 'unavailable', reason: UNAVAILABLE.product };
  // Cloudflare's numeric error code says which limit or fault it was; its message is not
  // shown (it is free text from a remote service).
  const code = reply.body?.errors
    ?.map((error) => error.code)
    .find((value): value is number => typeof value === 'number' && Number.isSafeInteger(value));
  return {
    state: 'error',
    reason: `Cloudflare ${action} HTTP ${reply.status}` + (code ? `, error ${code}` : ''),
  };
}

/** Reads whether the repo exists and whether its branch has commits yet. Never throws. */
export async function probeInternalRepo(
  access: RepoAccess,
  // The branch whose commits mark a usable repo (the smoke's fixture uses another).
  branch = UPSTREAM_BRANCH
): Promise<RepoState> {
  try {
    const repo = await request(access, `/repos/${access.name}`);
    if (repo.status === 404 && hasCode(repo, REPO_NOT_FOUND)) return { state: 'missing' };
    if (repo.status !== 200) return refusal(repo);
    // A new repo answers its log with an empty list (or not found) until a push gives the
    // branch a commit.
    const log = await request(access, `/repos/${access.name}/log?ref=${branch}&limit=1`);
    if (log.status === 200) {
      const entries = log.body?.result;
      // An unreadable answer is not evidence of an empty branch.
      if (!Array.isArray(entries))
        return { state: 'error', reason: 'Cloudflare answered unexpectedly' };
      return entries.length > 0 ? { state: 'ready' } : { state: 'empty' };
    }
    if (log.status === 409 || log.status === 404) return { state: 'empty' };
    return refusal(log);
  } catch {
    return { state: 'error', reason: 'Cloudflare could not be reached' };
  }
}

/**
 * Creates the repo, empty, with `main` as its default branch. The sync job then fills it from
 * GitHub main in pushes under Artifacts' per-push caps (sync-supervisor.ts).
 *
 * Why not Cloudflare's import: it refuses any source over 40 MB (HTTP 413, error 10402,
 * observed 2026-12-13), and SAM main is about 500 MB at every depth that builds can use; even
 * `depth: 1` is over the limit. Builds also need the full, non-shallow history (the builder's
 * source restore, installer-source-cache.mjs, refuses a shallow clone), which a fill from the
 * root commit gives. The VM-agent release itself needs no history (it hashes one tree).
 * The token in the response is discarded. An existing repo (409) counts as created.
 */
export async function createInternalRepo(access: RepoAccess): Promise<RepoState> {
  try {
    const reply = await request(access, '/repos', {
      method: 'POST',
      body: JSON.stringify({ name: access.name, default_branch: UPSTREAM_BRANCH }),
    });
    if (reply.status === 200 || reply.status === 201 || reply.status === 409)
      return { state: 'empty' };
    return refusal(reply, 'refused to create it:');
  } catch {
    return { state: 'error', reason: 'Cloudflare could not be reached' };
  }
}

/** Deletes the repo (the staging smoke's throwaway repos). */
export async function deleteInternalRepo(access: RepoAccess): Promise<boolean> {
  try {
    const reply = await request(access, `/repos/${access.name}`, { method: 'DELETE' });
    return reply.status === 200 || reply.status === 202 || reply.status === 404;
  } catch {
    return false;
  }
}

/**
 * The commit a branch of the internal repo points at, or null when it cannot be read. Never
 * throws. Reads the newest entry of the branch's log; Artifacts names a commit `hash`.
 */
export async function internalBranchHead(
  access: RepoAccess,
  branch = UPSTREAM_BRANCH
): Promise<string | null> {
  try {
    const reply = await request(
      access,
      `/repos/${access.name}/log?ref=${encodeURIComponent(branch)}&limit=1`
    );
    if (reply.status !== 200 || !Array.isArray(reply.body?.result)) return null;
    const first = (reply.body.result as unknown[])[0];
    const hash =
      first && typeof first === 'object' ? (first as Record<string, unknown>).hash : undefined;
    return typeof hash === 'string' && /^[a-f0-9]{40}$/.test(hash) ? hash : null;
  } catch {
    return null;
  }
}

export type CommitState = 'present' | 'missing' | 'no-repo' | 'unusable';
/** Whether a full commit hash exists in the internal repo. Never throws. */
export async function commitInInternalRepo(
  access: RepoAccess,
  commit: string,
  branch = UPSTREAM_BRANCH
): Promise<CommitState> {
  if (!/^[a-f0-9]{40}$/.test(commit)) return 'unusable';
  try {
    const reply = await request(access, `/repos/${access.name}/commit/${commit}`);
    if (reply.status === 200) return 'present';
    if (reply.status !== 404 && reply.status !== 422) return 'unusable';
    // Code 10200 is Cloudflare's generic not-found, for a commit as much as a repo: only
    // the repo probe tells them apart, and only a repo with commits can lack one.
    const repo = await probeInternalRepo(access, branch);
    if (repo.state === 'missing') return 'no-repo';
    return repo.state === 'ready' ? 'missing' : 'unusable';
  } catch {
    return 'unusable';
  }
}

/** A file at a commit, read with a size bound. Throws 'Source missing' on 404. */
export async function internalRepoFile(
  access: RepoAccess,
  commit: string,
  path: string,
  limit: number
): Promise<string> {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${access.accountId}/artifacts/namespaces/${ARTIFACTS_NAMESPACE}/repos/${access.name}/file?ref=${commit}&path=${encodeURIComponent(path)}`,
    {
      headers: { Authorization: 'Bearer ' + access.token },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }
  );
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Source missing');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    // The caller falls back to GitHub; the log says why it had to.
    logFailure(
      {
        check: 'artifacts',
        cause: response.status >= 500 ? 'server-error' : 'refused',
        status: response.status,
      },
      1,
      false,
      {},
      false
    );
    throw new Error('Source unavailable');
  }
  if (limit === 0) {
    await response.body?.cancel().catch(() => undefined);
    return '';
  }
  const text = await boundedText(response, limit);
  if (!text) throw new Error('Invalid source metadata');
  return text;
}

export interface RepoToken {
  id: string;
  /** Secret: hand it to git through an environment-only header, never a URL or argv. */
  token: string;
}
/** Mints a repo-scoped git token. Returns null on any refusal. */
export async function mintRepoToken(
  access: RepoAccess,
  scope: 'read' | 'write',
  ttlSeconds: number
): Promise<RepoToken | null> {
  try {
    const reply = await request(access, '/tokens', {
      method: 'POST',
      body: JSON.stringify({
        repo: access.name,
        scope,
        ttl: Math.min(31536000, Math.max(60, Math.floor(ttlSeconds))),
      }),
    });
    const result = reply.body?.result as { id?: unknown; plaintext?: unknown } | undefined;
    // Token IDs are documented as strings; a numeric ID is accepted in its decimal form.
    const id = typeof result?.id === 'number' ? String(result.id) : result?.id;
    const plaintext = result?.plaintext;
    // Which check refused, by name only: never the token or the response body.
    const refused =
      reply.status < 200 || reply.status > 299
        ? `HTTP ${reply.status}`
        : typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)
          ? 'unexpected token id'
          : typeof plaintext !== 'string' || plaintext.length > 512 || /[\s"'\\]/.test(plaintext)
            ? 'unexpected token value'
            : '';
    if (refused || typeof id !== 'string' || typeof plaintext !== 'string') {
      console.error('Internal repo token was not issued', { scope, refused });
      return null;
    }
    return { id, token: plaintext };
  } catch {
    console.error('Internal repo token was not issued', { scope, refused: 'request failed' });
    return null;
  }
}
/**
 * Revokes a repo token by ID. Returns false when Cloudflare did not confirm it, so the
 * caller keeps the ID and tries again; the token's TTL bounds it meanwhile.
 */
export async function revokeRepoToken(access: RepoAccess, id: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return true;
  try {
    const reply = await request(access, `/tokens/${id}`, { method: 'DELETE' });
    if (reply.status === 200 || reply.status === 404) return true;
    console.error('Internal repo token revocation refused', { tokenId: id, status: reply.status });
  } catch {
    console.error('Internal repo token revocation failed', { tokenId: id });
  }
  return false;
}

// --- Ancestry from the internal repo (the forward-only check, source-policy.ts) ---
//
// Artifacts has no compare or merge-base route, so the log of the newer commit is walked for the
// older one. Every entry of a commit's log is one of its ancestors, so finding the older commit
// proves the newer one is ahead. The walk can prove nothing else: Artifacts' log follows FIRST
// PARENTS only (observed 2026-12-13 on the staging account: from SAM main at ba3ba01 the log ends
// at the root after the 3,399 first-parent commits, while git counts 4,743 ancestors, and
// 4904d9f, an ancestor reached through a merge's second parent, never appears). An installed
// commit on a merged side branch (an agent deploy may install one) is therefore missing from the
// log although it is an ancestor. So the end of the log, a deadline, an unreadable page or a log
// that does not start at the commit all answer `unknown`, and the caller asks GitHub's compare.
//
// Throughput (staging account, 2026-12-13): a 200-entry page is about 450 KB and 0.2-0.4 s. SAM
// main gains about 26 commits a day, so a release a month newer is found within 4 pages (~1.5 s).
// A walk that does not find the commit reads the whole first-parent history (17 pages, ~3.5 s
// measured, growing with it) before GitHub is asked. The walk is bounded by its deadline (half the
// check's remaining budget, source-policy.ts), not by a count.

/** Entries per log page. */
export const ANCESTRY_PAGE_ENTRIES = 200;
/** Largest log page read: 200 entries measured about 450 KB; a larger page answers `unknown`. */
const ANCESTRY_PAGE_LIMIT = 2 * 1024 * 1024;

/** `not-ahead` only for the same commit: the first-parent log cannot prove anything else. */
export type Ancestry = 'ahead' | 'not-ahead' | 'unknown';
/** Whether `descendant` is strictly ahead of `ancestor` in the internal repo. Never throws. */
export async function internalAncestry(
  access: RepoAccess,
  ancestor: string,
  descendant: string,
  deadline: number,
  pageEntries = ANCESTRY_PAGE_ENTRIES
): Promise<Ancestry> {
  if (!/^[a-f0-9]{40}$/.test(ancestor) || !/^[a-f0-9]{40}$/.test(descendant)) return 'unknown';
  if (ancestor === descendant) return 'not-ahead';
  for (let offset = 0; ;) {
    const remaining = deadline - Date.now();
    if (remaining < 1000) return 'unknown';
    let entries: unknown[];
    try {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${access.accountId}/artifacts/namespaces/${ARTIFACTS_NAMESPACE}/repos/${access.name}/log?ref=${descendant}&limit=${pageEntries}&offset=${offset}`,
        {
          headers: { Authorization: 'Bearer ' + access.token },
          signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remaining)),
        }
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        logFailure(
          {
            check: 'artifacts',
            cause: response.status >= 500 ? 'server-error' : 'refused',
            status: response.status,
          },
          1,
          false,
          {},
          false
        );
        return 'unknown';
      }
      const text = await boundedText(response, ANCESTRY_PAGE_LIMIT);
      const parsed = JSON.parse(text) as unknown;
      const result =
        parsed && typeof parsed === 'object'
          ? (parsed as Record<string, unknown>).result
          : undefined;
      if (!Array.isArray(result)) return 'unknown';
      entries = result;
    } catch (error) {
      const name = (error as { name?: unknown } | null)?.name;
      const cause =
        name === 'TimeoutError' ? 'timeout' : name === 'SyntaxError' ? 'invalid' : 'network';
      logFailure({ check: 'artifacts', cause }, 1, false, {}, false);
      return 'unknown';
    }
    const hashes = entries.map((entry) =>
      entry && typeof entry === 'object' ? (entry as Record<string, unknown>).hash : undefined
    );
    // The log must start at the commit itself, or it is not the history asked about.
    if (offset === 0 && hashes[0] !== descendant) return 'unknown';
    const found = hashes.indexOf(ancestor);
    if (found >= 0) return 'ahead';
    // The end of the first-parent log without the older commit decides nothing (see above).
    if (entries.length < pageEntries) return 'unknown';
    offset += entries.length;
  }
}

/** Where a build of one commit takes its source from. */
export type BuildSource =
  | { kind: 'internal'; access: RepoAccess }
  /** `lagging`: the internal repo is ready but does not hold this commit yet. */
  | { kind: 'github'; reason: string; lagging?: boolean };

/**
 * Builds use the internal repo when it holds the commit, and GitHub otherwise: no usable
 * internal repo, or one that lags (a release newer than the last sync, or a commit off
 * GitHub main, such as a staging installer's pinned branch commit). Nothing is refused:
 * the commit is pinned either way, and the coordinator starts a sync for a lagging repo.
 */
export async function selectBuildSource(env: ServiceEnv, commit: string): Promise<BuildSource> {
  const access = internalRepoAccess(env);
  if (!access) return { kind: 'github', reason: UNAVAILABLE.noAccess };
  const state = await commitInInternalRepo(access, commit);
  if (state === 'present') return { kind: 'internal', access };
  if (state === 'missing')
    return { kind: 'github', reason: 'commit not in the internal repo yet', lagging: true };
  return {
    kind: 'github',
    reason: state === 'no-repo' ? 'no internal repo' : 'internal repo not usable',
  };
}
