// Upstream source compatibility checks shared by the coordinator (update preview)
// and the builder (job start/resume). No browser-supplied origins, executable
// paths or credentials enter these public-source reads.
//
// When a build takes its source from the installation's internal repo (internal-repo.ts),
// the protocol file and entrypoints are read at that commit in the internal repo, and so is the
// forward-only order (its log). GitHub is still asked whether it knows the commit: the internal
// repo mirrors GitHub `main`, but agents can push their own commits to it.
//
// Staging mode (staging-mode.ts) drops the order: any commit the internal repo holds may be
// built, backwards and from `agent/*` branches included, so neither the comparison nor GitHub's
// knowledge of the commit is asked. The installer protocol at the commit is still required.
//
// GitHub history replaced (history-replaced.ts): when the order fails because the deployed commit
// belongs to a history GitHub `main` replaced, the refusal is `history-replaced`, and only a check
// that carries the owner's approval for it (`historyReplacement`) passes it, as a new baseline.
//
// Reads (github-read.ts): the forward-only order comes from the internal repo's log when it holds
// the commit, else from GitHub's compare. Every GitHub read retries transient refusals inside the
// action's budget, and a failure names the check that failed (`failure`).
import {
  GITHUB_API,
  GITHUB_RAW,
  githubFetch,
  githubJson,
  type GithubReads,
  githubReads,
  ReadFailure,
  type ReadFailureInfo,
} from './github-read';
import { historyReplaced } from './history-replaced';
import { internalAncestry, internalRepoFile, type RepoAccess } from './internal-repo';

const paths: Record<string, string> = {
  bootstrap: 'scripts/deploy/installer-builder-bootstrap.sh',
  engine: 'scripts/deploy/installer-engine-cli.ts',
};
const capabilities = ['source-build', 'durable-maintenance', 'owner-binding', 'resumable-deploy'];

export interface SourceProof {
  protocolVersion: 1;
  sourceCommit: string;
  previousSourceCommit?: string;
  /** The owner approved crossing a replaced GitHub history (history-replaced.ts). */
  historyReplaced?: true;
}
export type SourceVerification =
  | { ok: true; proof: SourceProof }
  | { ok: false; reason: 'unsupported-source' }
  | { ok: false; reason: 'not-forward' }
  /** The deployed commit's history was replaced on GitHub; only the owner may approve crossing it. */
  | { ok: false; reason: 'history-replaced' }
  /** `failure`: which read failed and why, when a read failed (absent for other errors). */
  | { ok: false; reason: 'source-unavailable'; failure?: ReadFailureInfo };

interface Comparison {
  status: unknown;
  ahead_by: number;
  behind_by: unknown;
}
interface Protocol {
  schemaVersion: unknown;
  protocolVersion: unknown;
  capabilities: unknown;
  entrypoints: Record<string, unknown> | null | undefined;
}

// required: capabilities this job needs beyond the base set ('adoption' for a takeover and every
// update of an adopted installation: an older engine would ignore adoption settings and install a
// second SAM over the existing one).
// stagingMode: skip the forward-only comparison and the GitHub-knows-it check (see above).
// reads: the action's GitHub read budget and token (github-read.ts); a fresh default otherwise.
// historyReplacement: the owner approved crossing a replaced GitHub history (jobs.ts); never set
// for an agent. It passes only a `history-replaced` refusal, never any other order refusal.
export async function verifySource(
  sourceCommit: string,
  previousSourceCommit: string | undefined,
  required: string[] = [],
  internal?: RepoAccess,
  stagingMode = false,
  reads: GithubReads = githubReads(),
  historyReplacement = false
): Promise<SourceVerification> {
  const verified = await verifyAt(
    sourceCommit,
    previousSourceCommit,
    required,
    internal,
    stagingMode,
    reads,
    historyReplacement
  );
  // The internal repo is optional: when it cannot be read, GitHub verifies the same pinned
  // commit (the build's clone falls back the same way, installer-source-cache.mjs).
  // A GitHub read that failed is not retried this way: it would fail the same way again.
  if (
    internal &&
    !verified.ok &&
    verified.reason === 'source-unavailable' &&
    verified.failure?.check !== 'compare' &&
    verified.failure?.check !== 'commit'
  )
    return verifyAt(
      sourceCommit,
      previousSourceCommit,
      required,
      undefined,
      stagingMode,
      reads,
      historyReplacement
    );
  return verified;
}

async function verifyAt(
  sourceCommit: string,
  previousSourceCommit: string | undefined,
  required: string[],
  internal: RepoAccess | undefined,
  stagingMode: boolean,
  reads: GithubReads,
  historyReplacement: boolean
): Promise<SourceVerification> {
  if (
    !/^[a-f0-9]{40}$/.test(sourceCommit) ||
    (previousSourceCommit !== undefined && !/^[a-f0-9]{40}$/.test(previousSourceCommit))
  )
    return { ok: false, reason: 'unsupported-source' };
  try {
    // Whether GitHub itself has confirmed this commit (its compare answers only for commits it has).
    let githubConfirmed = false;
    let replacedHistory = false;
    if (previousSourceCommit !== undefined && !stagingMode) {
      // The internal repo answers first when it holds the commit: no GitHub quota is spent. It
      // gets at most half of the remaining budget, so GitHub can still be asked in time.
      const order = internal
        ? await internalAncestry(
            internal,
            previousSourceCommit,
            sourceCommit,
            Date.now() + (reads.deadline - Date.now()) / 2
          )
        : 'unknown';
      let forward = order === 'ahead';
      // GitHub's compare answers 404 for an unknown base and for unrelated histories alike: only
      // then can the history have been replaced. Any other answer proves a shared history.
      let noCommonHistory = false;
      if (order === 'not-ahead' && previousSourceCommit !== sourceCommit) {
        // The internal log cannot tell an older commit from an unrelated one. Asking GitHub may
        // only turn this refusal into `history-replaced`: any failure keeps it `not-forward`.
        noCommonHistory = await compareMissing(previousSourceCommit, sourceCommit, reads);
      }
      if (order === 'unknown') {
        let compared: Comparison | undefined;
        try {
          compared = await githubJson<Comparison>(
            'compare',
            compareUrl(previousSourceCommit, sourceCommit),
            reads
          );
        } catch (error) {
          if (!(error instanceof ReadFailure && error.info.cause === 'missing')) throw error;
          noCommonHistory = true;
        }
        if (
          compared &&
          compared.status === 'ahead' &&
          Number.isSafeInteger(compared.ahead_by) &&
          compared.ahead_by >= 1 &&
          compared.behind_by === 0
        ) {
          forward = true;
          githubConfirmed = true;
        }
      }
      if (!forward) {
        if (!noCommonHistory) return { ok: false, reason: 'not-forward' };
        const replaced = await historyReplaced(previousSourceCommit, sourceCommit, reads);
        if (replaced === 'unknown') return { ok: false, reason: 'source-unavailable' };
        // An unknown base (GitHub's compare 404 from the GitHub path) stays unsupported.
        if (replaced === 'no')
          return order === 'unknown'
            ? { ok: false, reason: 'unsupported-source' }
            : { ok: false, reason: 'not-forward' };
        if (!historyReplacement) return { ok: false, reason: 'history-replaced' };
        // historyReplaced proved the commit is on GitHub main.
        githubConfirmed = true;
        replacedHistory = true;
      }
    }
    // Outside staging mode the internal repo is a mirror of GitHub: a commit GitHub does not
    // know is refused there too (agents can push their own commits to the internal repo). So a
    // commit GitHub's compare above did not already confirm is asked about. In staging mode the
    // internal repo is the source of record.
    // "GitHub knows it" means the repository's fork network (raw and compare both answer for a
    // fork's or a pull request's commit), the same strength the compare always had. That the
    // commit is upstream code comes from the caller: owner updates take it from a release tag
    // and show it for approval (jobs.ts), agent deploys check it is on GitHub main
    // (agent-deploy.ts, onUpstreamMain), and the builder re-verifies what the coordinator sent.
    const protocolPath = 'scripts/deploy/installer-protocol.json';
    if (internal && !githubConfirmed && !stagingMode)
      await githubFetch('commit', GITHUB_RAW + sourceCommit + '/' + protocolPath, reads, {
        method: 'HEAD',
      });
    const protocol: Protocol = internal
      ? JSON.parse(await internalRepoFile(internal, sourceCommit, protocolPath, 65536))
      : await githubJson<Protocol>('raw', GITHUB_RAW + sourceCommit + '/' + protocolPath, reads);
    const entrypoints = protocol.entrypoints;
    if (
      protocol.schemaVersion !== 1 ||
      protocol.protocolVersion !== 1 ||
      !Array.isArray(protocol.capabilities) ||
      [...capabilities, ...required].some(
        (value) => !(protocol.capabilities as unknown[]).includes(value)
      ) ||
      !entrypoints ||
      Object.entries(paths).some(([key, value]) => entrypoints[key] !== value)
    )
      return { ok: false, reason: 'unsupported-source' };
    for (const path of Object.values(paths)) {
      if (internal) {
        await internalRepoFile(internal, sourceCommit, path, 0);
        continue;
      }
      await githubFetch('raw', GITHUB_RAW + sourceCommit + '/' + path, reads, { method: 'HEAD' });
    }
    return {
      ok: true,
      proof: {
        protocolVersion: 1,
        sourceCommit,
        ...(previousSourceCommit ? { previousSourceCommit } : {}),
        ...(replacedHistory ? { historyReplaced: true as const } : {}),
      },
    };
  } catch (error) {
    if (error instanceof ReadFailure) {
      // A missing compare base, commit or file: the release cannot be built this way.
      if (error.info.cause === 'missing') return { ok: false, reason: 'unsupported-source' };
      return { ok: false, reason: 'source-unavailable', failure: error.info };
    }
    return {
      ok: false,
      reason: messageOf(error) === 'Source missing' ? 'unsupported-source' : 'source-unavailable',
    };
  }
}

function compareUrl(base: string, head: string): string {
  return GITHUB_API + '/compare/' + base + '...' + head + '?per_page=1&page=2';
}

/** Whether GitHub's compare answers 404 (no common history, or an unknown commit). Never throws. */
async function compareMissing(base: string, head: string, reads: GithubReads): Promise<boolean> {
  try {
    await githubFetch('compare', compareUrl(base, head), reads, { method: 'HEAD' });
    return false;
  } catch (error) {
    return error instanceof ReadFailure && error.info.cause === 'missing';
  }
}

function messageOf(error: unknown): unknown {
  return error !== null && error !== undefined
    ? (error as { message?: unknown }).message
    : undefined;
}

/** Whether a stored proof was issued for exactly this job's source and predecessor. */
export function proofMatches(
  proof: SourceProof | undefined,
  config: { sourceCommit: string; previousSourceCommit?: string; historyReplaced?: true }
): boolean {
  return (
    proof?.protocolVersion === 1 &&
    proof.sourceCommit === config.sourceCommit &&
    proof.previousSourceCommit === config.previousSourceCommit &&
    (proof.historyReplaced === true) === (config.historyReplaced === true)
  );
}
