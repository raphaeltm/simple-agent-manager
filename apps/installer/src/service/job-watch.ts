// The coordinator alarm. Live work happens here, never in a page view: the page renders stored
// state (owner-page.ts), so it never waits on a busy build container or a queued mutation.
//
// 1. Job watch: while the requested job is unsettled (not yet accepted, running, completed but
//    not yet recorded, or its self-update unconfirmed), reconcile it from the builder's stored
//    job every JOB_WATCH_SECONDS. This records a success and runs the service's self-update with
//    nobody watching the page.
// 2. Internal repo routine (repo-sync.ts) when it is due (`repoAlarmAt`): a forced check, the
//    scheduled sync. On other firings, the light refresh page views used to do: it reconciles a
//    running sync and re-probes Artifacts only when the last check is stale (RECHECK_MS).
// Each step is isolated: one failing never skips the other or leaves the alarm unarmed.
import { jobWatchMs, REPO_ALARM_KEY } from './alarm-schedule';
import { maintenanceManifest, maintenanceMatches, maintenanceReconcile } from './jobs';
import { internalRepoAlarm, refreshInternalRepo } from './repo-sync';
import type { BuilderJobView, InstallationManifest, ServiceContext } from './types';

const ACTIVE = ['starting', 'running'];
const MINUTE = 60000;
const MIN_GAP_MS = 5000;

/** Whether the alarm must keep checking this job, judged from stored state only. */
export function jobUnsettled(
  manifest: InstallationManifest | undefined,
  job: BuilderJobView | undefined
): boolean {
  const request = manifest?.requestedJob;
  if (!manifest || !request) return false;
  if (request.cancelledBeforeStart && !request.accepted) return false;
  if (!request.accepted || !job) return true;
  if (!maintenanceMatches(manifest, job)) return false;
  if (ACTIVE.includes(job.status)) return true;
  if (job.status !== 'completed') return false;
  const update = manifest.serviceUpdate;
  return (
    manifest.lastSuccessfulCommit !== job.sourceCommit ||
    update?.jobId !== job.jobId ||
    update?.status === 'uploading'
  );
}

/** Reconciles the requested job; returns whether it still needs watching. Never throws. */
async function watchJob(service: ServiceContext): Promise<boolean> {
  let manifest: InstallationManifest | undefined;
  try {
    // Also pins the manifest from the configuration on the first alarm (page views never write).
    manifest = (await maintenanceManifest(service)) ?? undefined;
    if (!manifest || !jobUnsettled(manifest, undefined)) return false;
    const job = await maintenanceReconcile(service, manifest, { live: false });
    return jobUnsettled(manifest, job);
  } catch (error) {
    console.error('Job watch could not reconcile the requested job', {
      jobId: manifest?.requestedJob?.id,
      error: error instanceof Error ? error.message : 'unknown',
    });
    return !!manifest?.requestedJob;
  }
}

export async function maintenanceAlarm(service: ServiceContext): Promise<void> {
  const storage = service.state.storage;
  if (!service.env.INSTALLATION_CONFIG) return;
  const now = Date.now();
  const watch = now + jobWatchMs(service);
  // Armed first: a self-update restarts this object mid-alarm, and the next check confirms it.
  const pending = await storage.get<InstallationManifest>('installation');
  if (jobUnsettled(pending, undefined)) await storage.setAlarm?.(watch);
  const watching = await watchJob(service);
  let repoAt = await storage.get<number>(REPO_ALARM_KEY);
  if (repoAt === undefined || now >= repoAt) {
    try {
      repoAt = await internalRepoAlarm(service);
    } catch {
      repoAt = now + 60 * MINUTE;
    }
    await storage.put(REPO_ALARM_KEY, repoAt);
  } else await refreshInternalRepo(service);
  const next = watching ? Math.min(watch, repoAt) : repoAt;
  await storage.setAlarm?.(Math.max(next, Date.now() + MIN_GAP_MS));
}
