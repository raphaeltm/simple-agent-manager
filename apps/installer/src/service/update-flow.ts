// The owner's update flow: `/update-preview` checks the latest release and asks for approval,
// `/update` re-checks the approved release and requests the job (jobs.ts requestJob).
import { recordAudit } from './agent-audit';
import { githubReads, latestRelease, ReadFailure, readFailureSentence } from './github-read';
import { historyReplacedPreview } from './history-replaced';
import { escape, hash, page, random, seeHome } from './html';
import { checkSource, maintenanceMatches, requestJob } from './jobs';
import type { SourceVerification } from './source-policy';
import type { BuilderJobView, InstallationManifest, ServiceContext } from './types';

/** The owner-facing sentence for a source check that could not be completed. */
function unavailableText(service: ServiceContext, verified: SourceVerification): string {
  return readFailureSentence(
    !verified.ok && verified.reason === 'source-unavailable' ? verified.failure : undefined,
    !!service.env.GITHUB_READ_TOKEN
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
  let release: { tag: string; commit: string };
  try {
    release = await latestRelease(reads);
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
  const commit = { sha: release.commit };
  if (commit.sha === manifest.lastSuccessfulCommit)
    return page('<h1>You are up to date</h1><p><a href="/">Return to maintenance</a></p>');
  const verified = await checkSource(service, manifest, commit.sha, false, reads);
  if (!verified.ok && verified.reason === 'history-replaced' && manifest.lastSuccessfulCommit)
    return historyReplacedPreview(service, manifest, release);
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
    '<h1>Review your update</h1><p>Release ' +
      escape(release.tag) +
      '<code>' +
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
