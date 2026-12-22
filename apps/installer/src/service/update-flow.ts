// The owner's update flow: `/update-preview` checks the newest release on the owner's channel
// (release-channels.ts) and asks for approval, `/update` re-checks the approved release and
// requests the job (jobs.ts requestJob). Every channel passes the same checks.
import { recordAudit } from './agent-audit';
import { type GithubReads, githubReads, ReadFailure, readFailureSentence } from './github-read';
import { historyReplacedPreview } from './history-replaced';
import { escape, hash, page, random, seeHome } from './html';
import { checkSource, maintenanceMatches, requestJob } from './jobs';
import { onUpstreamMain } from './main-integrity';
import {
  CHANNEL_NAMES,
  type ChannelRelease,
  installedAhead,
  latestOnChannel,
  releaseLabel,
  updateChannel,
} from './release-channels';
import type { SourceVerification } from './source-policy';
import type { BuilderJobView, InstallationManifest, ServiceContext } from './types';

/** The owner-facing sentence for a source check that could not be completed. */
function unavailableText(service: ServiceContext, verified: SourceVerification): string {
  return readFailureSentence(
    !verified.ok && verified.reason === 'source-unavailable' ? verified.failure : undefined,
    !!service.env.GITHUB_READ_TOKEN
  );
}

/**
 * Edge is a branch and a version a hand-cut tag: unlike release.yml's Daily tags, nothing but a
 * repository rule keeps them on main, so the commit must be shown to be upstream code. GitHub
 * knowing it is not enough (a fork's commit is known too). Daily is unchanged: undefined.
 */
async function notOnMain(
  release: ChannelRelease,
  reads: GithubReads
): Promise<Response | undefined> {
  if (release.channel === 'daily') return undefined;
  const onMain = await onUpstreamMain(release.commit, reads);
  if (onMain === 'yes') return undefined;
  const name = CHANNEL_NAMES[release.channel];
  const reason =
    onMain === 'no'
      ? 'The newest ' + name + " release is not on SAM's main branch, so it is not offered."
      : 'GitHub could not confirm that the newest ' +
        name +
        " release is on SAM's main branch. Retry later.";
  return page(
    '<h1>Update unavailable</h1><p>' +
      reason +
      ' Your installation is unchanged.</p><p><a href="/">Return to maintenance</a></p>',
    onMain === 'no' ? 409 : 502
  );
}

/** The installation runs something newer than the channel's newest release (a slower channel). */
function aheadPage(release: ChannelRelease): Response {
  const name = CHANNEL_NAMES[release.channel];
  return page(
    '<h1>You are ahead of ' +
      name +
      '</h1><p>Your installation runs a newer version than the newest ' +
      name +
      ' release (' +
      escape(releaseLabel(release)) +
      '). Updates never move backwards, so nothing is offered now: you will be offered the next ' +
      name +
      ' release that contains your current version. Your installation is unchanged.</p><p><a href="/">Return to maintenance</a></p>'
  );
}

export async function updatePreview(
  service: ServiceContext,
  manifest: InstallationManifest,
  job: BuilderJobView
): Promise<Response> {
  if (
    job.status !== 'completed' ||
    !maintenanceMatches(manifest, job) ||
    manifest.sourceMode !== 'upstream' ||
    manifest.customSource
  )
    return page(
      '<h1>Update unavailable</h1><p>Finish the existing deployment or preserve custom source changes before updating.</p>',
      409
    );
  // One budget for every GitHub read of this check (github-read.ts).
  const reads = githubReads(service.env);
  const channel = await updateChannel(service);
  const name = CHANNEL_NAMES[channel];
  let release: ChannelRelease | undefined;
  try {
    release = await latestOnChannel(reads, channel);
  } catch (error) {
    return page(
      '<h1>Could not check releases</h1><p>' +
        escape(
          readFailureSentence(
            error instanceof ReadFailure ? error.info : undefined,
            !!service.env.GITHUB_READ_TOKEN
          )
        ) +
        ' Your current installation has not changed.</p><p><a href="/">Return to maintenance</a></p>',
      502
    );
  }
  if (!release)
    return page(
      '<h1>No ' +
        name +
        ' release yet</h1><p>The ' +
        name +
        ' channel has no release yet. Your installation is unchanged. Check again later, or choose another channel under Settings.</p><p><a href="/">Return to maintenance</a></p>'
    );
  const commit = { sha: release.commit };
  if (commit.sha === manifest.lastSuccessfulCommit)
    return page(
      '<h1>You are up to date</h1><p>You run the newest ' +
        name +
        ' release.</p><p><a href="/">Return to maintenance</a></p>'
    );
  const offMain = await notOnMain(release, reads);
  if (offMain) return offMain;
  const verified = await checkSource(service, manifest, commit.sha, false, reads);
  if (!verified.ok && verified.reason === 'history-replaced' && manifest.lastSuccessfulCommit)
    return historyReplacedPreview(service, manifest, release);
  // A slower channel than the one the installation was updated from: never a step back.
  if (
    !verified.ok &&
    verified.reason === 'not-forward' &&
    manifest.lastSuccessfulCommit &&
    (await installedAhead(commit.sha, manifest.lastSuccessfulCommit, reads))
  )
    return aheadPage(release);
  if (!verified.ok)
    return page(
      '<h1>Update unavailable</h1><p>' +
        (verified.reason === 'not-forward'
          ? 'This release is older than or diverges from your installed source. Your installation is unchanged.'
          : verified.reason === 'unsupported-source'
            ? 'This release does not support this installer protocol. Your installation is unchanged.'
            : escape(unavailableText(service, verified)) + ' Your installation is unchanged.') +
        '</p><p><a href="/">Return to maintenance</a></p>',
      verified.reason === 'source-unavailable' ? 502 : 409
    );
  const approval = random();
  manifest.pendingUpdate = {
    sourceCommit: commit.sha,
    approvalHash: await hash(approval),
    expires: Date.now() + 900000,
  };
  await service.state.storage.put('installation', manifest);
  return page(
    '<h1>Review your update</h1><p>' +
      escape(releaseLabel(release)) +
      ' on the ' +
      name +
      ' channel <code>' +
      escape(commit.sha) +
      '</code> will be built in your account. Databases pass the same migration safety checks. This is a code update, not a database rollback.</p><form method="post" action="/update"><input type="hidden" name="approval" value="' +
      approval +
      '"><button>Approve and deploy this version</button></form><p><a href="/">Keep current version</a></p>'
  );
}

/** The owner's approved update (`/update`): re-checks the pending release, then requests it. */
export async function approvedUpdate(
  service: ServiceContext,
  manifest: InstallationManifest,
  body: URLSearchParams
): Promise<Response> {
  const pending = manifest.pendingUpdate;
  if (
    !pending ||
    pending.expires <= Date.now() ||
    (await hash(body.get('approval') || '')) !== pending.approvalHash ||
    manifest.sourceMode !== 'upstream' ||
    manifest.customSource
  )
    return page('<h1>Review the update again</h1>', 409);
  // An approval to cross a replaced history is for exactly the commit it was shown for.
  const crossing = pending.historyReplacedFrom !== undefined;
  if (crossing && pending.historyReplacedFrom !== manifest.lastSuccessfulCommit)
    return page('<h1>Review the update again</h1>', 409);
  const verified = await checkSource(
    service,
    manifest,
    pending.sourceCommit,
    false,
    githubReads(service.env),
    crossing
  );
  if (!verified.ok && verified.reason === 'history-replaced')
    return page(
      '<h1>Review the update again</h1><p>GitHub history was replaced since you reviewed this update. Check for updates again to see the explanation. Your installation is unchanged.</p>',
      409
    );
  if (!verified.ok)
    return page(
      '<h1>Update validation failed</h1><p>' +
        (verified.reason === 'source-unavailable'
          ? escape(unavailableText(service, verified))
          : 'The release must be newer than your installation and support this installer protocol.') +
        ' Your approval and installation are unchanged.</p>',
      verified.reason === 'source-unavailable' ? 502 : 409
    );
  const source = pending.sourceCommit;
  delete manifest.pendingUpdate;
  if (!verified.proof.historyReplaced) {
    await requestJob(service, manifest, source);
    return seeHome();
  }
  // The approval is recorded before anything starts: no audit entry, no update.
  const previousCommit = manifest.lastSuccessfulCommit ?? '';
  try {
    await recordAudit(service, {
      at: Date.now(),
      actor: 'owner',
      action: 'history-replaced-approved',
      result: 'ok',
      status: 303,
      commit: source,
      previousCommit,
    });
  } catch {
    console.error('History replacement approval not recorded in the audit log', {
      commit: source,
      previousCommit,
    });
    return page(
      '<h1>Approval not recorded</h1><p>The approval could not be written to the audit log, so nothing was started. Your installation is unchanged. Check for an update again.</p>',
      503
    );
  }
  const jobId = await requestJob(service, manifest, source, { historyReplaced: true });
  console.log('Owner approved an update across replaced GitHub history', {
    commit: source,
    previousCommit,
    jobId,
  });
  return seeHome();
}
