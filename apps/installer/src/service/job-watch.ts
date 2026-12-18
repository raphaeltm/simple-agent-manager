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
import { FAILED_START_RETRY_MS, internalRepoAlarm, refreshInternalRepo } from './repo-sync';
import type { BuilderJobView, InstallationManifest, ServiceContext } from './types';

const ACTIVE = ['starting', 'running'];
const message = (error: unknown) => (error instanceof Error ? error.message : 'unknown');
const MIN_GAP_MS = 5000;
/** Consecutive failed job checks; each doubles the next delay, up to MAX_WATCH_BACKOFF_MS. */
export const JOB_WATCH_FAILURES_KEY = 'jobWatchFailures';
const FAILURES_KEY = JOB_WATCH_FAILURES_KEY;
const MAX_WATCH_BACKOFF_MS = FAILED_START_RETRY_MS;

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

type Watch = 'settled' | 'watching' | 'failed';

/** Reconciles the requested job; says whether it still needs watching. Never throws. */
async function watchJob(service: ServiceContext): Promise<Watch> {
  let manifest: InstallationManifest | undefined;
  try {
    // Also pins the manifest from the configuration on the first alarm (page views never write).
    manifest = (await maintenanceManifest(service)) ?? undefined;
    if (!manifest || !jobUnsettled(manifest, undefined)) return 'settled';
    const job = await maintenanceReconcile(service, manifest, { live: false });
    return jobUnsettled(manifest, job) ? 'watching' : 'settled';
  } catch (error) {
    console.error('Job watch could not reconcile the requested job', {
      jobId: manifest?.requestedJob?.id,
      error: error instanceof Error ? error.message : 'unknown',
    });
    return manifest?.requestedJob ? 'failed' : 'settled';
  }
}

/** When to check again: the watch interval, doubled per consecutive failure, capped. */
async function nextWatch(service: ServiceContext, watch: Watch, now: number): Promise<number> {
  const storage = service.state.storage;
  const failures = watch === 'failed' ? ((await storage.get<number>(FAILURES_KEY)) ?? 0) + 1 : 0;
  if (failures) await storage.put(FAILURES_KEY, failures);
  else await storage.delete(FAILURES_KEY);
  if (watch === 'settled') return Infinity;
  return now + Math.min(MAX_WATCH_BACKOFF_MS, jobWatchMs(service) * 2 ** Math.min(failures, 20));
}

export async function maintenanceAlarm(service: ServiceContext): Promise<void> {
  const storage = service.state.storage;
  if (!service.env.INSTALLATION_CONFIG) return;
  const now = Date.now();
  const watch = now + jobWatchMs(service);
  // Armed first: a self-update restarts this object mid-alarm, and the next check confirms it.
  const pending = await storage.get<InstallationManifest>('installation');
  if (jobUnsettled(pending, undefined)) await storage.setAlarm?.(watch);
  const watchAt = await nextWatch(service, await watchJob(service), now);
  let repoAt = await storage.get<number>(REPO_ALARM_KEY);
  if (repoAt === undefined || now >= repoAt) {
    try {
      repoAt = await internalRepoAlarm(service);
    } catch (error) {
      console.error('Internal repo routine failed', {
        failedSteps: ['internal-repo'],
        error: message(error),
      });
      repoAt = now + FAILED_START_RETRY_MS;
    }
    await storage.put(REPO_ALARM_KEY, repoAt);
  } else {
    try {
      await refreshInternalRepo(service);
    } catch (error) {
      console.error('Internal repo refresh failed', {
        failedSteps: ['internal-repo-refresh'],
        error: message(error),
      });
    }
  }
  // Re-read: a step above may have brought the repo routine forward (a fill starting, a sync).
  repoAt = Math.min(repoAt, (await storage.get<number>(REPO_ALARM_KEY)) ?? repoAt);
  const next = Math.min(watchAt, repoAt);
  await storage.setAlarm?.(Math.max(next, Date.now() + MIN_GAP_MS));
}
