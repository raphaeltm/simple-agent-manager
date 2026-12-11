// The installation service replaces its own Worker script with the service bundle
// of the commit it has just deployed successfully.
//
// Never from a staging-mode agent deploy (RequestedJob.stagingSource): staging mode lets
// trusted agents build any commit in the internal repo, older or agent-written, and that code
// must not become this service, which holds the owner's credentials and the agent trust. The
// service updates itself from production-policy jobs only (owner updates, and agent deploys
// with staging mode off).
//
// Source of the code: only the builder's record of a completed job that matches the
// owner's approved request (jobs.ts checks maintenanceMatches before calling), and
// only bytes the builder captured from that job's container (builder-bundle.ts),
// re-verified here against the builder's SHA-256 and the bundle's self-hash. No
// request field ever names code, a commit or a storage key.
//
// The deploy has already succeeded when this runs. Nothing here can fail it: every
// error becomes a recorded outcome the service page shows (serviceUpdateNotice).
//
// Rollback: Workers keeps the previous versions of this script. In the Cloudflare
// dashboard open Workers & Pages -> this service -> Deployments and roll back to
// the previous version, or run `wrangler rollback --name <service>` with the
// account's credentials. Vars, secrets and bindings are unchanged by either.
import { cloudflare, CloudflareError } from '../cloudflare';
import { serviceBundleKey } from './builder-bundle';
import { escape, positive } from './html';
import { serviceScriptForm, serviceUpdateMetadata } from './script-upload';
import type { BuilderJobView, InstallationManifest, ServiceContext } from './types';
import { SERVICE_BUNDLE_VERSION, sha256Hex, verifyServiceBundle } from './version';

export interface ServiceUpdateRecord {
  jobId: string;
  sourceCommit: string;
  /**
   * uploading: the upload was sent, its outcome not yet confirmed (the upload restarts this
   * Durable Object, so confirmation can come from the new version itself); updated: the
   * deployed commit's bundle is live; current: it was already running; unavailable: that
   * source builds no bundle; skipped: a staging-mode agent deploy, which never updates this
   * service; failed: see reason.
   */
  status: 'uploading' | 'updated' | 'current' | 'unavailable' | 'skipped' | 'failed';
  version?: string;
  reason?: string;
  attempts: number;
  at: number;
}
type Outcome = Pick<ServiceUpdateRecord, 'status' | 'version' | 'reason'>;

const DEFAULT_MAX_ATTEMPTS = 3;

/** Runs at most one self-update per successful job; call only for a matched completed job. */
export async function maintenanceSelfUpdate(
  service: ServiceContext,
  manifest: InstallationManifest,
  job: BuilderJobView
): Promise<void> {
  const { jobId, sourceCommit } = job;
  if (job.status !== 'completed' || !jobId || !sourceCommit) return;
  const previous = manifest.serviceUpdate?.jobId === jobId ? manifest.serviceUpdate : undefined;
  const save = async (outcome: Outcome, attempts: number) => {
    manifest.serviceUpdate = { jobId, sourceCommit, ...outcome, attempts, at: Date.now() };
    await service.state.storage.put('installation', manifest);
    // A final outcome no longer needs the stored bundle (about 1 MB per job).
    if (outcome.status !== 'uploading')
      await service.env.BUILDER_ARTIFACTS?.delete(serviceBundleKey(jobId)).catch(() => undefined);
  };
  if (previous && previous.status !== 'uploading') return;
  if (manifest.requestedJob?.id === jobId && manifest.requestedJob.stagingSource)
    return save({ status: 'skipped', reason: 'A staging-mode agent deploy' }, 0);
  if (previous?.version === SERVICE_BUNDLE_VERSION)
    return save({ status: 'updated', version: previous.version }, previous.attempts);
  const attempts = previous?.attempts ?? 0;
  if (attempts >= positive(service.env.SERVICE_UPDATE_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS, 10))
    return save(
      { status: 'failed', version: previous?.version, reason: 'The upload was not confirmed' },
      attempts
    );
  await save(
    await updateOwnScript(service, job, jobId, sourceCommit, attempts + 1, save),
    attempts + 1
  );
}

async function updateOwnScript(
  service: ServiceContext,
  job: BuilderJobView,
  jobId: string,
  sourceCommit: string,
  attempts: number,
  save: (outcome: Outcome, attempts: number) => Promise<void>
): Promise<Outcome> {
  const bundle = job.serviceBundle;
  if (bundle?.status === 'failed')
    return { status: 'failed', reason: bundle.reason || 'The service bundle could not be built' };
  if (bundle?.status !== 'ready' || !bundle.version || !bundle.sha256)
    return { status: 'unavailable' };
  const version = bundle.version;
  if (version === SERVICE_BUNDLE_VERSION) return { status: 'current', version };
  const env = service.env;
  if (
    !env.CF_API_TOKEN ||
    !env.CF_ACCOUNT_ID ||
    !env.INSTALLATION_ID ||
    !env.SAM_ARTIFACTS_BUCKET ||
    !env.BUILDER_ARTIFACTS
  )
    return { status: 'failed', version, reason: 'This service is missing its Cloudflare access' };
  let sent = false;
  try {
    const stored = await env.BUILDER_ARTIFACTS.get(serviceBundleKey(jobId));
    if (!stored)
      return { status: 'failed', version, reason: 'The service bundle is no longer stored' };
    const bytes = await stored.arrayBuffer();
    if (
      (await sha256Hex(bytes)) !== bundle.sha256 ||
      !(await verifyServiceBundle(new TextDecoder().decode(bytes), version))
    )
      return { status: 'failed', version, reason: 'The stored service bundle did not verify' };
    // Recorded before the upload: a successful upload restarts this object before it returns.
    await save({ status: 'uploading', version }, attempts);
    const body = serviceScriptForm(
      serviceUpdateMetadata({ version, sourceCommit, artifactsBucket: env.SAM_ARTIFACTS_BUCKET }),
      bytes
    );
    sent = true;
    await cloudflare(
      env.CF_API_TOKEN,
      `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${env.INSTALLATION_ID}`,
      { method: 'PUT', body }
    );
    return { status: 'updated', version };
  } catch (error) {
    if (error instanceof CloudflareError) {
      const codes = error.detail.codes?.length ? ', code ' + error.detail.codes.join(', ') : '';
      return {
        status: 'failed',
        version,
        reason: `Cloudflare refused the upload (${error.status}${codes})`,
      };
    }
    // A timeout or lost connection after sending may still have applied the upload: stay
    // `uploading`, so the running version confirms it or a bounded retry follows.
    if (sent) return { status: 'uploading', version };
    return { status: 'failed', version, reason: 'The service bundle could not be read' };
  }
}

/** The service page's line about the last self-update; a failure is shown prominently. */
export function serviceUpdateNotice(record: ServiceUpdateRecord | undefined): string {
  if (record?.status === 'failed')
    return (
      '<div class="deployment-status deployment-status--attention" role="status"><strong>⚠ This service could not update itself</strong><p>Your SAM deployment succeeded. ' +
      escape(record.reason || 'The update failed') +
      '. This service keeps running its current version, and the next successful deployment tries again.</p></div>'
    );
  if (record?.status === 'updated')
    return (
      '<p class="muted">This service updated itself to match this deployment (source ' +
      escape(record.sourceCommit.slice(0, 12)) +
      ').</p>'
    );
  return '';
}
