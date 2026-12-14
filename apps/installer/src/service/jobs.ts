// Installation job actions. Every entrypoint is reached only after
// MaintenanceCoordinator's owner/session and origin checks.
import { recordAudit } from './agent-audit';
import {
  type GithubReads,
  githubReads,
  latestRelease,
  ReadFailure,
  readFailureSentence,
} from './github-read';
import { escape, hash, page, random, seeHome } from './html';
import { selectBuildSource } from './internal-repo';
import { cancelActiveSync, refreshInternalRepo, startSync } from './repo-sync';
import { maintenanceSelfUpdate } from './self-update';
import { type SourceVerification, verifySource } from './source-policy';
import { stagingModeOn } from './staging-mode';
import type {
  BuilderJobConfig,
  BuilderJobView,
  InstallationManifest,
  ServiceAdoption,
  ServiceContext,
  ServiceInstallationConfig,
} from './types';

export async function maintenanceBuilder<T = BuilderJobView>(
  service: ServiceContext,
  path: string,
  body?: unknown,
  // The deployment builder by default; repo-sync.ts names the sync instance.
  instance = 'installation'
): Promise<T> {
  const stub = service.env.BUILDER.get(service.env.BUILDER.idFromName(instance));
  const response = await stub.fetch(
    new Request('https://builder' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + String(service.env.BUILDER_CONTROL_SECRET),
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    })
  );
  const value = await response.json<T>();
  if (!response.ok) throw new Error('Builder request failed');
  return value;
}
export async function maintenanceManifest(
  service: ServiceContext
): Promise<InstallationManifest | null> {
  let manifest = await service.state.storage.get<InstallationManifest>('installation');
  if (manifest) return manifest;
  const config: ServiceInstallationConfig | null = JSON.parse(
    service.env.INSTALLATION_CONFIG || 'null'
  );
  if (!config) return null;
  if (config.accountId !== service.env.CF_ACCOUNT_ID || !/^[a-f0-9]{40}$/.test(config.sourceCommit))
    throw new Error('Invalid installation manifest');
  if (config.adoption !== undefined && !maintenanceValidAdoption(config.adoption))
    throw new Error('Invalid installation manifest');
  manifest = { config, sourceMode: 'upstream', createdAt: Date.now() };
  await service.state.storage.put('installation', manifest);
  return manifest;
}

// An adopted installation took over a deployment it did not create and keeps that deployment's
// names. Its first job is the takeover; later ones are ordinary updates (installer-engine-adoption.ts).
export function maintenanceValidAdoption(value: ServiceAdoption | null | undefined): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof value.prefix === 'string' &&
    /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(value.prefix) &&
    typeof value.environment === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(value.environment) &&
    typeof value.stateBucket === 'string' &&
    /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value.stateBucket)
  );
}
function maintenanceRequiredCapabilities(manifest: InstallationManifest): string[] {
  return manifest.config.adoption ? ['adoption'] : [];
}
export function maintenanceMatches(manifest: InstallationManifest, job: BuilderJobView): boolean {
  return (
    !!manifest.requestedJob &&
    job.jobId === manifest.requestedJob.id &&
    job.sourceCommit === manifest.requestedJob.config.sourceCommit
  );
}
export async function maintenanceReconcile(
  service: ServiceContext,
  manifest: InstallationManifest
): Promise<BuilderJobView> {
  let job = await maintenanceBuilder(service, '/status');
  const request = manifest.requestedJob;
  if (request?.cancelledBeforeStart && !request.accepted)
    return { jobId: request.id, sourceCommit: request.config.sourceCommit, status: 'cancelled' };
  if (request && !request.accepted) {
    if (!maintenanceMatches(manifest, job)) {
      if (['starting', 'running'].includes(job.status))
        throw new Error('Unrelated active builder job');
      await cancelActiveSync(service);
      await maintenanceBuilder(service, '/start', request.config);
      job = await maintenanceBuilder(service, '/status');
    }
    if (!maintenanceMatches(manifest, job)) throw new Error('Builder did not accept approved job');
    request.accepted = true;
    await service.state.storage.put('installation', manifest);
  }
  await recordSuccess(service, manifest, job);
  // A matched completed job is one the owner approved and the builder ran to success.
  // The deploy has already succeeded: a self-update problem must never fail this request.
  if (job.status === 'completed' && maintenanceMatches(manifest, job))
    await maintenanceSelfUpdate(service, manifest, job).catch(() =>
      console.error('Service self-update could not record its outcome', { jobId: job.jobId })
    );
  return job;
}
/** Records a completed approved job as the installation's last successful source. */
export async function recordSuccess(
  service: ServiceContext,
  manifest: InstallationManifest,
  job: BuilderJobView
): Promise<void> {
  if (
    job.status === 'completed' &&
    maintenanceMatches(manifest, job) &&
    manifest.lastSuccessfulCommit !== job.sourceCommit
  ) {
    manifest.lastSuccessfulCommit = job.sourceCommit;
    manifest.updatedAt = Date.now();
    await service.state.storage.put('installation', manifest);
  }
}

export async function maintenanceJobAction(
  service: ServiceContext,
  path: string,
  body: URLSearchParams
): Promise<Response> {
  const manifest = await maintenanceManifest(service);
  if (!manifest) return page('<h1>Deployment is not configured</h1>', 409);
  // Cancellation must never reconcile a queued request by starting paid compute.
  if (path === '/cancel') return cancel(service, manifest);
  if (
    path === '/resume' &&
    manifest.requestedJob?.cancelledBeforeStart &&
    !manifest.requestedJob.accepted
  ) {
    delete manifest.requestedJob.cancelledBeforeStart;
    await service.state.storage.put('installation', manifest);
    await maintenanceReconcile(service, manifest);
    return seeHome();
  }
  const job = await maintenanceReconcile(service, manifest);
  if (path === '/setup') return setup(service, manifest, job);
  if (path === '/resume') {
    if (!maintenanceMatches(manifest, job))
      return page('<h1>Job does not match this installation approval</h1>', 409);
    await cancelActiveSync(service);
    await maintenanceBuilder(service, '/resume', { jobId: job.jobId });
    return seeHome();
  }
  if (path === '/update-preview') return updatePreview(service, manifest, job);
  if (path === '/deploy' || path === '/update') return startJob(service, manifest, job, path, body);
  return page('<h1>Not found</h1>', 404);
}

async function cancel(service: ServiceContext, manifest: InstallationManifest): Promise<Response> {
  const observed = await maintenanceBuilder(service, '/status'),
    request = manifest.requestedJob;
  if (request && !request.accepted && !maintenanceMatches(manifest, observed)) {
    request.cancelledBeforeStart = true;
    await service.state.storage.put('installation', manifest);
    return seeHome();
  }
  if (!maintenanceMatches(manifest, observed) || !request)
    return page('<h1>Job does not match this installation approval</h1>', 409);
  if (!['starting', 'running'].includes(observed.status))
    return page('<h1>No active deployment to cancel</h1>', 409);
  if (!request.accepted) {
    request.accepted = true;
    await service.state.storage.put('installation', manifest);
  }
  await maintenanceBuilder(service, '/cancel', {});
  return seeHome();
}

async function setup(
  service: ServiceContext,
  manifest: InstallationManifest,
  job: BuilderJobView
): Promise<Response> {
  if (manifest.config.adoption)
    return page(
      '<h1>Nothing to set up</h1><p>This installation already had its administrators when this service took it over. Sign in to SAM as usual.</p><p><a href="/">Return to maintenance</a></p>',
      409
    );
  if (job.status !== 'completed' || !maintenanceMatches(manifest, job))
    return page('<h1>Finish the approved deployment first</h1>', 409);
  const result = await maintenanceBuilder<{ setupToken?: unknown; appUrl?: unknown }>(
    service,
    '/result'
  );
  if (
    typeof result.setupToken !== 'string' ||
    result.appUrl !== 'https://app.' + manifest.config.baseDomain
  )
    return page('<h1>Setup handoff unavailable</h1>', 409);
  // The link carries the token in its fragment, which never reaches a server; the setup page
  // fills it in and strips it from the address bar. The token stays visible to copy by hand.
  return page(
    '<span class="badge">Last step</span><h1>Finish setting up SAM</h1><div class="handoff"><p class="handoff-instruction">Open your instance and enter this setup token.</p><div class="recovery-row"><span id="setup-token-value"><code>' +
      escape(result.setupToken) +
      '</code></span><button type="button" class="secondary" data-copy="setup-token-value" aria-live="polite">Copy</button></div><a class="primary-link" href="' +
      escape(result.appUrl) +
      '/setup#token=' +
      encodeURIComponent(result.setupToken) +
      '" rel="noreferrer">Open SAM setup →</a><p class="handoff-note">The button fills the token in for you. Then sign in as <strong>' +
      escape(manifest.config.ownerEmail) +
      '</strong>; only that email can become the administrator.</p></div><p class="handoff-back"><a href="/">Return to maintenance</a></p>'
  );
}

/**
 * Checks a commit the way the builder will build it: from the internal repo when that holds
 * the commit, from GitHub otherwise. A ready internal repo that lacks it starts a sync.
 * `stagingMode` (agent deploys while staging mode is on) drops the forward-only order.
 * `historyReplacement`: the owner approved crossing a replaced GitHub history (history-replaced.ts).
 * Only the owner's update path sets it; agent deploys never do.
 */
export async function checkSource(
  service: ServiceContext,
  manifest: InstallationManifest,
  commit: string,
  stagingMode = false,
  reads: GithubReads = githubReads(service.env),
  historyReplacement = false
): Promise<SourceVerification> {
  const source = await selectBuildSource(service.env, commit);
  if (source.kind === 'github' && source.lagging) {
    const record = await refreshInternalRepo(service);
    await startSync(service, record, 'release').catch(() => null);
  }
  return verifySource(
    commit,
    manifest.lastSuccessfulCommit,
    maintenanceRequiredCapabilities(manifest),
    source.kind === 'internal' ? source.access : undefined,
    stagingMode,
    reads,
    historyReplacement
  );
}

/** The owner-facing sentence for a source check that could not be completed. */
function unavailableText(service: ServiceContext, verified: SourceVerification): string {
  return readFailureSentence(
    !verified.ok && verified.reason === 'source-unavailable' ? verified.failure : undefined,
    !!service.env.GITHUB_READ_TOKEN
  );
}

async function updatePreview(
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

/**
 * The deployed commit belongs to a history GitHub `main` replaced (history-replaced.ts). The
 * owner may approve this one update, to a release on GitHub `main`; it becomes the new baseline
 * and later updates must be ahead of it again.
 */
async function historyReplacedPreview(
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
    '<h1>GitHub history was replaced</h1><p>Your installation runs <code>' +
      escape(from) +
      '</code>. SAM&#39;s GitHub repository has since started a new history: that commit is no longer on GitHub <code>main</code> and shares no history with it, so this release cannot be checked as newer than your installation.</p><p>Release ' +
      escape(release.tag) +
      ' <code>' +
      escape(release.commit) +
      '</code> is on GitHub <code>main</code>. If you expected the history restart, approve this one update. It becomes your new starting point: later updates must be newer than it again. Agents can never approve this. The approval is recorded in the agent access log.</p><p>Databases pass the same migration safety checks. This is a code update, not a database rollback.</p><form method="post" action="/update"><input type="hidden" name="approval" value="' +
      approval +
      '"><button>Approve this update across the new history</button></form><p><a href="/">Keep current version</a></p>'
  );
}

async function startJob(
  service: ServiceContext,
  manifest: InstallationManifest,
  job: BuilderJobView,
  path: string,
  body: URLSearchParams
): Promise<Response> {
  if (['starting', 'running'].includes(job.status))
    return page('<h1>A deployment is already running</h1>', 409);
  let source = manifest.config.sourceCommit;
  if (path === '/deploy' && (body.get('confirmed') !== 'yes' || manifest.lastSuccessfulCommit))
    return page('<h1>Confirm the first installation</h1>', 409);
  if (path === '/update') {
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
    const crossing =
      pending.historyReplacedFrom !== undefined &&
      pending.historyReplacedFrom === manifest.lastSuccessfulCommit;
    if (pending.historyReplacedFrom !== undefined && !crossing)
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
    source = pending.sourceCommit;
    delete manifest.pendingUpdate;
    if (verified.proof.historyReplaced) {
      const previousCommit = manifest.lastSuccessfulCommit ?? '';
      const jobId = await requestJob(service, manifest, source, { historyReplaced: true });
      await recordAudit(service, {
        at: Date.now(),
        actor: 'owner',
        action: 'history-replaced-approved',
        result: 'ok',
        status: 303,
        commit: source,
        previousCommit,
        jobId,
      }).catch(() =>
        console.error('History replacement approval not recorded in the audit log', {
          commit: source,
          previousCommit,
        })
      );
      console.log('Owner approved an update across replaced GitHub history', {
        commit: source,
        previousCommit,
        jobId,
      });
      return seeHome();
    }
  }
  await requestJob(service, manifest, source);
  return seeHome();
}

/**
 * Records a job for `source` (already verified by the caller) and hands it to the builder.
 * Shared by the owner's install and update and by the agent API's deploy. Returns the job ID.
 */
export async function requestJob(
  service: ServiceContext,
  manifest: InstallationManifest,
  source: string,
  options: { stagingSource?: boolean; historyReplaced?: boolean } = {}
): Promise<string> {
  const adopted = manifest.config.adoption,
    jobId = random().slice(0, 32);
  const prefix = adopted
    ? adopted.prefix
    : 's' + (await hash(manifest.config.baseDomain)).slice(0, 6);
  const base: Omit<ServiceInstallationConfig, 'adoption'> = { ...manifest.config };
  delete (base as { adoption?: unknown }).adoption;
  // The first job of an adopted installation is the takeover, which refuses any change to the
  // deployment's resources or a rollback of its database; later updates may add resources.
  const config: BuilderJobConfig = {
    ...base,
    sourceCommit: source,
    prefix,
    environment: adopted ? adopted.environment : 'production',
    jobId,
    ...(manifest.lastSuccessfulCommit
      ? { previousSourceCommit: manifest.lastSuccessfulCommit }
      : {}),
    ...(adopted
      ? { adoption: { stateBucket: adopted.stateBucket, takeover: !manifest.lastSuccessfulCommit } }
      : {}),
    // Every job requested while staging mode is on, the owner's included (staging-mode.ts).
    ...((await stagingModeOn(service)) ? { stagingMode: true as const } : {}),
    // The owner approved crossing a replaced history (startJob); the builder re-checks it.
    ...(options.historyReplaced && manifest.lastSuccessfulCommit
      ? { historyReplaced: true as const }
      : {}),
  };
  manifest.config.sourceCommit = source;
  manifest.requestedJobId = jobId;
  manifest.requestedJob = {
    id: jobId,
    config,
    accepted: false,
    ...(options.stagingSource ? { stagingSource: true as const } : {}),
  };
  await service.state.storage.put('installation', manifest);
  await maintenanceReconcile(service, manifest);
  return jobId;
}
