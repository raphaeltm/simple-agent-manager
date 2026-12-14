// "GitHub history was replaced": the one way past the forward-only update order.
//
// SAM's maintainers may restart the repository's history: a new root commit becomes `main` and
// the old `main` stays reachable under an archive tag. Every installation then runs a commit that
// shares no history with the new `main`, so "the release is ahead of the deployed commit" can
// never hold again, and without this path the service would refuse every update forever.
//
// Condition: the deployed commit's history was replaced on GitHub. Signal, all three from GitHub:
// - the new commit is on GitHub `main` (`onUpstreamMain`);
// - GitHub knows the deployed commit (an archive tag keeps it);
// - GitHub's compare of the two answers 404 "No common ancestor" (GitHub's answer for unrelated
//   histories; it answers a status for any two commits that share one). Since the new commit is
//   on `main`, the deployed commit is then not on `main`'s line either.
// They diverge when GitHub forgets the deployed commit (no archive tag): the answer is then "no",
// and the update stays refused. That fails closed.
//
// Only the owner can cross it, once per update, from the service page (jobs.ts). Agents never can
// (agent-deploy.ts). The builder re-checks the same condition before it builds (builder.ts), and
// the next update compares against the new commit, so the forward-only order resumes at once.
import { GITHUB_API, githubFetch, type GithubReads, ReadFailure } from './github-read';
import { escape, hash, page, random } from './html';
import { onUpstreamMain } from './main-integrity';
import type { InstallationManifest, ServiceContext } from './types';

export type Replaced = 'yes' | 'no' | 'unknown';

/**
 * Whether `commit` is on GitHub main and `previous` belongs to a history GitHub main replaced.
 * A GitHub read that fails (rate limit, 5xx, timeout) is thrown as its ReadFailure, so the caller
 * can name it; `unknown` remains only for the on-main check, which does not say why.
 */
export async function historyReplaced(
  previous: string,
  commit: string,
  reads: GithubReads
): Promise<Replaced> {
  if (!/^[a-f0-9]{40}$/.test(previous) || !/^[a-f0-9]{40}$/.test(commit) || previous === commit)
    return 'no';
  const onMain = await onUpstreamMain(commit, reads);
  if (onMain !== 'yes') return onMain;
  try {
    await githubFetch('commit', GITHUB_API + '/commits/' + previous, reads, {
      method: 'HEAD',
      headers: { Accept: 'application/vnd.github.sha' },
    });
  } catch (error) {
    // GitHub answers an unknown commit SHA with 422 "No commit found", a malformed one with 404.
    if (
      error instanceof ReadFailure &&
      (error.info.cause === 'missing' || error.info.status === 422)
    )
      return 'no';
    throw error;
  }
  try {
    // Any answer is a shared history (ahead, behind or diverged): not a replaced one.
    await githubFetch(
      'compare',
      GITHUB_API + '/compare/' + previous + '...' + commit + '?per_page=1&page=2',
      reads,
      { method: 'HEAD' }
    );
    return 'no';
  } catch (error) {
    if (error instanceof ReadFailure && error.info.cause === 'missing') return 'yes';
    throw error;
  }
}

/**
 * The deployed commit belongs to a history GitHub `main` replaced (history-replaced.ts). The
 * owner may approve this one update, to a release on GitHub `main`; it becomes the new baseline
 * and later updates must be ahead of it again.
 */
export async function historyReplacedPreview(
  service: ServiceContext,
  manifest: InstallationManifest,
  release: { tag: string; commit: string }
): Promise<Response> {
  const approval = random();
  const from = manifest.lastSuccessfulCommit ?? '';
  manifest.pendingUpdate = {
    sourceCommit: release.commit,
    approvalHash: await hash(approval),
    expires: Date.now() + 900000,
    historyReplacedFrom: from,
  };
  await service.state.storage.put('installation', manifest);
  return page(
    // Code renders as a block on these pages: commits get their own labelled lines.
    '<h1>GitHub history was replaced</h1><p>SAM&#39;s GitHub repository has started a new history. The commit your installation runs is no longer on GitHub&#39;s main branch and shares no history with it, so this release cannot be checked as newer than your installation.</p><p>Installed commit</p><code>' +
      escape(from) +
      '</code><p>Release ' +
      escape(release.tag) +
      ', on GitHub&#39;s main branch</p><code>' +
      escape(release.commit) +
      '</code><p>If you expected the history restart, approve this one update. It becomes your new starting point: later updates must be newer than it again. Agents can never approve this. The approval is recorded in the agent access log.</p><p>Databases pass the same migration safety checks. This is a code update, not a database rollback.</p><form method="post" action="/update"><input type="hidden" name="approval" value="' +
      approval +
      '"><button>Approve this update across the new history</button></form><p><a href="/">Keep current version</a></p>'
  );
}
