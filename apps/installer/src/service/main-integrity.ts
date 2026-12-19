// Protection of the internal repo's `main` against agents' push tokens.
//
// Artifacts repo tokens are not branch-scoped: a write token handed to an agent
// (agent-api.ts, push-token) can move or rewrite any branch, `main` included. Agents push to
// `refs/heads/agent/...` by convention, and the service does not rely on that convention:
// - before every agent deploy, `checkInternalMain` confirms the internal `main` equals, or is
//   an ancestor of, GitHub `main`. Otherwise the deploy is refused, the page shows it, and a
//   sync is started;
// - the sync job (sync-supervisor.ts) checks the same relationship on every sync and repairs a
//   rewritten `main` by moving it back onto GitHub's line.
import { GITHUB_API, githubJson, type GithubReads, githubReads } from './github-read';
import { internalBranchHead, internalRepoAccess, UPSTREAM_BRANCH } from './internal-repo';
import { refreshInternalRepo, saveInternalRepo, startSync } from './repo-sync';
import type { ServiceContext } from './types';

export type MainIntegrity =
  { state: 'intact'; head: string } | { state: 'rewritten'; head: string } | { state: 'unknown' };

interface Comparison {
  status?: unknown;
}

/**
 * Whether `sha` is GitHub `main` or an earlier point of it. Never throws.
 *
 * An ancestry question, not "does GitHub know this commit": GitHub answers for any commit in
 * the repository's fork network, so a commit from a fork or an unmerged pull request is known
 * to GitHub without being upstream code. Only `main...sha` being `identical` or `ahead` (main
 * is ahead of it) proves `sha` is on main's line.
 */
export async function onUpstreamMain(
  sha: string,
  reads: GithubReads = githubReads()
): Promise<'yes' | 'no' | 'unknown'> {
  if (!/^[a-f0-9]{40}$/.test(sha)) return 'no';
  try {
    const compared = await githubJson<Comparison>(
      'compare',
      GITHUB_API + '/compare/' + sha + '...' + UPSTREAM_BRANCH + '?per_page=1&page=2',
      reads
    );
    if (compared.status === 'identical' || compared.status === 'ahead') return 'yes';
    if (compared.status === 'behind' || compared.status === 'diverged') return 'no';
    return 'unknown';
  } catch (error) {
    // GitHub does not know the commit at all.
    if (error instanceof Error && error.message === 'Source missing') return 'no';
    return 'unknown';
  }
}

/** Compares the internal `main` with GitHub's. Never throws. */
export async function compareInternalMain(
  service: ServiceContext,
  reads: GithubReads = githubReads(service.env)
): Promise<MainIntegrity> {
  const access = internalRepoAccess(service.env);
  if (!access) return { state: 'unknown' };
  const head = await internalBranchHead(access, UPSTREAM_BRANCH);
  if (!head) return { state: 'unknown' };
  const upstream = await onUpstreamMain(head, reads);
  if (upstream === 'yes') return { state: 'intact', head };
  if (upstream === 'no') return { state: 'rewritten', head };
  return { state: 'unknown' };
}

/**
 * Checks the internal `main` and records the outcome on the internal repo record. A rewritten
 * `main` stays recorded (and shown) until a check finds it intact again or a sync repairs it;
 * detecting one starts that sync.
 */
export async function checkInternalMain(
  service: ServiceContext,
  reads: GithubReads = githubReads(service.env)
): Promise<MainIntegrity> {
  const integrity = await compareInternalMain(service, reads);
  if (integrity.state === 'unknown') return integrity;
  const record = await refreshInternalRepo(service);
  if (integrity.state === 'intact') {
    if (record.mainRewritten) {
      delete record.mainRewritten;
      await saveInternalRepo(service, record);
    }
    return integrity;
  }
  record.mainRewritten = {
    detectedAt: record.mainRewritten?.detectedAt ?? Date.now(),
    head: integrity.head,
  };
  await saveInternalRepo(service, record);
  console.error('Internal repo main does not follow GitHub main', { head: integrity.head });
  await startSync(service, record, 'repair').catch(() => null);
  return integrity;
}
