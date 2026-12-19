// POST /api/agent/deploy {commit, holdMinutes?}: build and deploy a commit present in the
// internal repo, through the owner's deploy path (jobs.ts, requestJob).
//
// The caller must hold the deploy queue's turn (agent-queue.ts); a deploy that starts makes it the
// holder for the expected deploy time plus `holdMinutes` of live checks.
//
// Source policy by mode (staging-mode.ts):
//   production: a commit on GitHub main, newer than the deployed one, with an intact internal main;
//   staging:    any commit the internal repo holds, in any order, the deployed one included.
// Both modes require a full 40-character SHA and the installer protocol at that commit. The
// service adds no other checks (smoke tests, migration guards and audits are the agent's).
import { type Outcome, refused } from './agent-outcome';
import {
  type QueueIdentity,
  queueTiming,
  queueView,
  readQueue,
  take,
  turnOf,
  writeQueue,
} from './agent-queue';
import { type GithubReads, githubReads, readFailureSentence } from './github-read';
import { commitInInternalRepo, internalRepoAccess } from './internal-repo';
import { checkSource, maintenanceManifest, maintenanceReconcile, requestJob } from './jobs';
import { checkInternalMain, onUpstreamMain } from './main-integrity';
import type { SourceVerification } from './source-policy';
import { stagingModeOn } from './staging-mode';
import type { ServiceContext } from './types';

const ACTIVE = ['starting', 'running'];
const COMMIT = /^[a-f0-9]{40}$/;

export async function agentDeploy(
  service: ServiceContext,
  body: Record<string, unknown>,
  identity: QueueIdentity
): Promise<Outcome> {
  const commit = body.commit;
  if (
    Object.keys(body).some((key) => key !== 'commit' && key !== 'holdMinutes') ||
    typeof commit !== 'string' ||
    !COMMIT.test(commit)
  )
    return refused(
      400,
      'INVALID_COMMIT',
      'Send {"commit": "<full 40-character SHA>"} and optionally "holdMinutes", nothing else'
    );
  const timing = queueTiming(service.env);
  const holdMinutes = body.holdMinutes ?? timing.defaultHoldMinutes;
  if (
    typeof holdMinutes !== 'number' ||
    !Number.isSafeInteger(holdMinutes) ||
    holdMinutes < 1 ||
    holdMinutes > timing.maxHoldMinutes
  )
    return {
      ...refused(400, 'INVALID_HOLD', `holdMinutes must be 1-${timing.maxHoldMinutes}`),
      commit,
    };
  const manifest = await maintenanceManifest(service);
  if (!manifest)
    return refused(409, 'NOT_CONFIGURED', 'This service has no installation to deploy', { commit });
  // An agent may update a running installation; the first install or takeover is the owner's.
  if (!manifest.lastSuccessfulCommit)
    return {
      ...refused(409, 'NOT_INSTALLED', 'The owner has not completed the first deployment'),
      commit,
    };
  if (manifest.sourceMode !== 'upstream' || manifest.customSource)
    return {
      ...refused(409, 'CUSTOM_SOURCE', 'This installation keeps custom source changes'),
      commit,
    };
  const now = Date.now();
  const queue = await readQueue(service, now);
  if (turnOf(queue, identity.key, now) === 'waiting') {
    const view = queueView(queue, identity.key, now, timing);
    await writeQueue(service, queue);
    return {
      ...refused(
        409,
        'NOT_YOUR_TURN',
        view.you.position
          ? `You are number ${view.you.position} in the queue; deploy when your turn starts`
          : 'Reserve a place first (POST /api/agent/queue/reserve)',
        { queue: view }
      ),
      commit,
    };
  }
  const job = await maintenanceReconcile(service, manifest);
  if (ACTIVE.includes(job.status))
    return {
      ...refused(409, 'JOB_RUNNING', 'A deployment is already running', { jobId: job.jobId }),
      commit,
      jobId: job.jobId,
    };
  const staging = await stagingModeOn(service);
  // In staging mode a redeploy of the same commit is allowed (any order, any commit).
  if (!staging && commit === manifest.lastSuccessfulCommit)
    return { ...refused(409, 'ALREADY_DEPLOYED', 'This commit is the one deployed'), commit };
  const access = internalRepoAccess(service.env);
  const present = access ? await commitInInternalRepo(access, commit) : 'unusable';
  if (present === 'missing')
    return {
      ...refused(422, 'COMMIT_NOT_IN_INTERNAL_REPO', 'Push the commit to the internal repo first'),
      commit,
    };
  if (present !== 'present')
    return {
      ...refused(409, 'INTERNAL_REPO_UNAVAILABLE', 'The internal repo cannot be read'),
      commit,
    };
  // One GitHub read budget for every check of this deploy (github-read.ts).
  const reads = githubReads(service.env);
  if (!staging) {
    const upstream = await productionLineage(service, commit, reads);
    if (upstream) return { ...upstream, commit };
  }
  const verified = await checkSource(service, manifest, commit, staging, reads);
  if (!verified.ok) {
    const refusal = sourceRefusal(service, verified);
    return { ...refusal, commit };
  }
  const holdMs = timing.expectedDeployMs + holdMinutes * 60000;
  let jobId: string;
  try {
    // A staging-policy job never replaces this service's own code (self-update.ts).
    jobId = await requestJob(service, manifest, commit, { stagingSource: staging });
  } catch {
    // The job is recorded; the next reconcile (the alarm's job watch or a status call) retries the start.
    const recorded = (await maintenanceManifest(service))?.requestedJob?.id;
    if (recorded) await holdSlot(service, identity, holdMs);
    return {
      ...refused(
        502,
        'BUILDER_UNAVAILABLE',
        'The job is recorded but the builder did not accept it yet',
        {
          ...(recorded ? { jobId: recorded } : {}),
        }
      ),
      commit,
      ...(recorded ? { jobId: recorded } : {}),
    };
  }
  const hold = await holdSlot(service, identity, holdMs);
  return {
    status: 202,
    body: { jobId, commit, status: 'starting', holdExpiresAt: hold },
    commit,
    jobId,
  };
}

/** The refusal an agent gets for a source check that failed. */
function sourceRefusal(
  service: ServiceContext,
  verified: Exclude<SourceVerification, { ok: true }>
): Outcome {
  switch (verified.reason) {
    case 'not-forward':
      return refused(409, 'SOURCE_NOT_FORWARD', 'The commit must be ahead of the deployed commit');
    case 'history-replaced':
      // Never crossed for an agent: only the owner can approve it, on the service page.
      return refused(
        409,
        'HISTORY_REPLACED',
        'GitHub history was replaced since the deployed commit; the owner must approve the first update on the service page'
      );
    case 'unsupported-source':
      return refused(
        409,
        'SOURCE_UNSUPPORTED',
        'The commit does not support this installer protocol'
      );
    default:
      return refused(
        503,
        'SOURCE_UNAVAILABLE',
        readFailureSentence(verified.failure, !!service.env.GITHUB_READ_TOKEN)
      );
  }
}

/** Makes the caller the queue's holder; returns the hold's expiry. */
async function holdSlot(
  service: ServiceContext,
  identity: QueueIdentity,
  holdMs: number
): Promise<string> {
  const now = Date.now();
  const queue = await readQueue(service, now);
  take(queue, identity, now, holdMs);
  await writeQueue(service, queue);
  return new Date(now + holdMs).toISOString();
}

/**
 * Production mode only: agents deploy upstream code, so the commit must be on GitHub main's line
 * and the internal main must follow GitHub main. "Forward of the deployed commit" alone would
 * accept a commit from a fork or an unmerged pull request, which GitHub also knows.
 */
async function productionLineage(
  service: ServiceContext,
  commit: string,
  reads: GithubReads
): Promise<Outcome | null> {
  const integrity = await checkInternalMain(service, reads);
  if (integrity.state === 'rewritten')
    return refused(
      409,
      'MAIN_REWRITTEN',
      'The internal main does not follow GitHub main; a sync is repairing it. Push to agent/... branches only.'
    );
  if (integrity.state !== 'intact')
    return refused(503, 'MAIN_UNVERIFIED', 'The internal main could not be checked; retry');
  const upstream = await onUpstreamMain(commit, reads);
  if (upstream === 'yes') return null;
  return upstream === 'no'
    ? refused(409, 'NOT_ON_MAIN', 'The commit must be on GitHub main')
    : refused(503, 'SOURCE_UNAVAILABLE', 'GitHub could not be asked about the commit; retry');
}
