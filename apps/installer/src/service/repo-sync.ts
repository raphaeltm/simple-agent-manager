// The coordinator's view of its internal repo (internal-repo.ts): created once, empty, then
// filled from GitHub main by the sync job in pushes, synced daily and on demand, shown on the
// service page.
//
// Nothing here may fail an install, an update or a page: every Artifacts problem becomes a
// recorded state, and builds then take their source from GitHub (selectBuildSource).
// State is resumable: a fill is a sync job that starts from whatever the internal branch
// holds, so one that stops (deadline, interruption, refusal) continues on the next attempt;
// a sync job runs in the builder's sync instance and is reconciled on later visits.
import { scheduleRepo } from './alarm-schedule';
import { SOURCE_SYNC_INSTANCE_NAME, type SyncFailure, type SyncView } from './builder-sync';
import { positive, random } from './html';
import {
  createInternalRepo,
  internalRepoAccess,
  probeInternalRepo,
  type RepoAccess,
  type RepoState,
  UNAVAILABLE,
} from './internal-repo';
import { maintenanceBuilder } from './jobs';
import type { ServiceContext } from './types';

const KEY = 'internalRepo';
const ACTIVE = ['starting', 'running'];
/** Sync job statuses that mean a job is still running. */
export const ACTIVE_SYNC = ACTIVE;
const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DEFAULT_SYNC_INTERVAL_HOURS = 24;
// A fill or refill that stopped after making progress continues after this; one that made
// none waits FAILED_START_RETRY_MS, so a persistent refusal does not loop.
const DEFAULT_FILL_RETRY_MINUTES = 10;
// How long a non-forced refresh (agent push tokens, builds, integrity checks) trusts the last
// check, by state; these keep frequent callers from turning into Artifacts requests.
const RECHECK_MS: Record<string, number> = {
  ready: HOUR,
  filling: 10 * MINUTE,
  unavailable: 10 * MINUTE,
};
// Alarm cadence while a sync runs, and the re-probe for an unavailable repo (the owner may
// grant the permission later, or Cloudflare may lift a refusal).
const SYNC_POLL_MS = 2 * MINUTE;
const DEPLOY_DEFER_MS = 30 * MINUTE;
// A sync that could not start, or a fill attempt that moved nothing, is retried after this.
export const FAILED_START_RETRY_MS = HOUR;
export const UNAVAILABLE_RECHECK_MS = 6 * HOUR;
const STATUSES = new Set(['unavailable', 'filling', 'ready']);

export interface SyncRecord {
  jobId: string;
  status: string;
  /**
   * `fill`: filling a new repo; `agent`: the agent API; `repair`: a rewritten main was
   * detected (main-integrity.ts).
   */
  trigger: 'scheduled' | 'owner' | 'release' | 'agent' | 'repair' | 'fill';
  requestedAt: number;
  finishedAt?: number;
  error?: string;
}
/** GitHub main's first-parent commits, and how many of them the internal main holds. */
export interface FillProgress {
  done: number;
  total: number;
}
export interface InternalRepoRecord {
  name: string;
  /** `filling`: created, and the sync job has not yet brought it level with GitHub main. */
  status: 'unavailable' | 'filling' | 'ready';
  reason?: string;
  checkedAt: number;
  /** The last sync job started, whatever its outcome. */
  sync?: SyncRecord;
  /** Progress of a fill or refill, while one is unfinished. */
  fill?: FillProgress;
  /**
   * Set while the internal main shares no history with GitHub main and is refilled:
   * `upstream` when GitHub's history was rewritten (the internal main is still the last
   * synced commit), `internal` when the internal main was replaced here.
   */
  refilling?: 'upstream' | 'internal';
  /** The last successful sync: when, and the commit the internal main then pointed at. */
  lastSyncedAt?: number;
  lastSyncedCommit?: string;
  nextSyncAt?: number;
  /** Set while the internal main does not follow GitHub main (main-integrity.ts). */
  mainRewritten?: { detectedAt: number; head: string };
  /** When a sync last moved a rewritten main back onto GitHub main. */
  mainRepairedAt?: number;
}

// What failed, in the owner's words; the Source section (repo-page.ts) adds what happens next.
const SYNC_ERRORS: Record<SyncFailure, string> = {
  tools: 'the sync job could not install git',
  'fetch-internal': 'the internal repo could not be read',
  'fetch-upstream': 'GitHub could not be read',
  'commit-too-large':
    'one file in GitHub main’s history is larger than a single push allows, so the internal repo cannot hold it; builds keep using GitHub',
  'push-rejected': 'the internal repo refused a push',
  'invalid-config': 'the sync job stopped unexpectedly',
  unexpected: 'the sync job stopped unexpectedly',
  'timed-out': 'the sync job reached its time limit',
  interrupted: 'the sync job was interrupted',
};

function syncInterval(service: ServiceContext): number {
  return (
    positive(service.env.SOURCE_SYNC_INTERVAL_HOURS, DEFAULT_SYNC_INTERVAL_HOURS, 24 * 30) * HOUR
  );
}
function fillRetry(service: ServiceContext): number {
  return (
    positive(service.env.INTERNAL_REPO_FILL_RETRY_MINUTES, DEFAULT_FILL_RETRY_MINUTES, 24 * 60) *
    MINUTE
  );
}
/** Whether the repo is being filled or refilled: its syncs retry soon and show progress. */
/** A fill job that has not completed, whatever the repo's status is meanwhile. */
const unfinishedFill = (record: InternalRepoRecord) =>
  !!record.fill || (record.sync?.trigger === 'fill' && record.sync.status !== 'completed');
/**
 * Whether the repo is being filled or refilled: its syncs retry soon and show progress. A
 * fill interrupted by a spell of `unavailable` still counts, so its retry stays short.
 */
const filling = (record: InternalRepoRecord) =>
  record.status === 'filling' ||
  !!record.refilling ||
  (record.status === 'unavailable' && unfinishedFill(record));

/** Whether the stored record is older than its state's recheck interval, or missing. */
export function internalRepoStale(record: InternalRepoRecord | undefined, now: number): boolean {
  return !record || now - record.checkedAt >= (RECHECK_MS[record.status] ?? MINUTE);
}

/** Brings the repo routine forward so a fill starts within a minute, not at the next recheck. */
async function soonAlarm(service: ServiceContext, now: number): Promise<void> {
  if (service.env.INSTALLATION_CONFIG) await scheduleRepo(service, now + MINUTE);
}

export async function saveInternalRepo(
  service: ServiceContext,
  record: InternalRepoRecord
): Promise<void> {
  await service.state.storage.put(KEY, record);
}

/** Applies a probe or creation outcome to the record. */
function applyState(record: InternalRepoRecord, state: RepoState, now: number): void {
  record.checkedAt = now;
  if (state.state === 'ready' || state.state === 'empty') {
    // A repo being filled stays `filling` until a sync completes, whatever its branch holds,
    // also across a spell of `unavailable` (a transient refusal) in the middle of a fill.
    if (record.status === 'unavailable')
      record.status = state.state === 'ready' && !unfinishedFill(record) ? 'ready' : 'filling';
    delete record.reason;
    return;
  }
  if (state.state === 'unavailable') {
    record.status = 'unavailable';
    record.reason = state.reason;
    return;
  }
  // A transient error keeps what was known; a first check without an answer is unavailable.
  if (state.state === 'error' && record.status === 'unavailable') record.reason = state.reason;
}

/** A stored record, with states from before the fill (an import) read as unknown. */
function storedRecord(stored: InternalRepoRecord | undefined, name: string): InternalRepoRecord {
  if (stored?.name !== name) return { name, status: 'unavailable', checkedAt: 0 };
  if (!STATUSES.has(stored.status)) {
    // `importing` and `failed` came from Cloudflare's import, which never finishes for SAM.
    stored.status = 'unavailable';
    stored.checkedAt = 0;
    delete stored.reason;
  }
  delete (stored as { importStartedAt?: number }).importStartedAt;
  return stored;
}

/** Probes the repo, creating it when Cloudflare reports it absent, and applies the outcome. */
async function checkRepo(
  service: ServiceContext,
  access: RepoAccess,
  record: InternalRepoRecord,
  now: number
): Promise<void> {
  const was = record.status;
  let state = await probeInternalRepo(access);
  // Created when Cloudflare reports it absent: first use, or deleted by the owner.
  if (state.state === 'missing') {
    state = await createInternalRepo(access);
    if (state.state === 'empty') await startOver(service, record);
  }
  applyState(record, state, now);
  // The fill starts on the next alarm: bring it forward when it is far off (an
  // unavailable repo is rechecked only every few hours).
  if (record.status === 'filling' && was !== 'filling') await soonAlarm(service, now);
}

/** A new, empty repo is filled from scratch; nothing about the deleted one carries over. */
async function startOver(service: ServiceContext, record: InternalRepoRecord): Promise<void> {
  // A job of the deleted repo must not answer for the new one: stop it if it still runs,
  // and forget it, so its completion cannot mark the empty repo ready.
  if (record.sync && ACTIVE.includes(record.sync.status))
    await maintenanceBuilder(service, '/sync/cancel', {}, SOURCE_SYNC_INSTANCE_NAME).catch(
      () => undefined
    );
  delete record.sync;
  record.status = 'filling';
  delete record.fill;
  delete record.refilling;
  delete record.nextSyncAt;
}

/**
 * Brings the record up to date: creates the repo once (empty), starts or continues its fill,
 * and reconciles a running sync job. Never throws.
 */
export async function refreshInternalRepo(
  service: ServiceContext,
  force = false
): Promise<InternalRepoRecord> {
  const now = Date.now();
  const access = internalRepoAccess(service.env);
  const stored = await service.state.storage.get<InternalRepoRecord>(KEY);
  if (!access) {
    const record: InternalRepoRecord = {
      name: '',
      status: 'unavailable',
      reason: UNAVAILABLE.noAccess,
      checkedAt: now,
    };
    await saveInternalRepo(service, record);
    return record;
  }
  const record = storedRecord(stored, access.name);
  try {
    if (force || now - record.checkedAt >= (RECHECK_MS[record.status] ?? MINUTE))
      await checkRepo(service, access, record, now);
    if (record.sync && ACTIVE.includes(record.sync.status)) await reconcileSync(service, record);
  } catch (error) {
    // Recorded state stands; the page and builds carry on. The attempt counts as a check, so a
    // probe that keeps failing is retried on its state's interval, not on every view.
    record.checkedAt = now;
    console.error('Internal repo check failed', {
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
  await saveInternalRepo(service, record);
  return record;
}

async function reconcileSync(service: ServiceContext, record: InternalRepoRecord): Promise<void> {
  const sync = record.sync;
  if (!sync) return;
  const view = await maintenanceBuilder<SyncView>(
    service,
    '/sync/status',
    undefined,
    SOURCE_SYNC_INSTANCE_NAME
  );
  if (view.jobId !== sync.jobId) {
    // The builder has no record of this job (it never started): stop waiting for it.
    if (view.status === 'idle') {
      sync.status = 'failed';
      sync.finishedAt = Date.now();
      sync.error = 'the sync job did not start';
      record.nextSyncAt = Date.now() + FAILED_START_RETRY_MS;
    }
    return;
  }
  sync.status = view.status;
  recordProgress(record, view.result);
  if (ACTIVE.includes(view.status)) return;
  sync.finishedAt = view.finishedAt ?? Date.now();
  if (view.status === 'completed') completed(record, sync.finishedAt, view.result);
  else stopped(service, record, sync, view);
}

/** What a running or finished job reported: a refill's cause and a fill's progress. */
function recordProgress(record: InternalRepoRecord, result: SyncView['result']): void {
  if (result?.refilled && !record.refilling)
    record.refilling =
      result.before && result.before === record.lastSyncedCommit ? 'upstream' : 'internal';
  if (result?.total !== undefined && result.done !== undefined && filling(record))
    record.fill = { done: result.done, total: result.total };
}

/**
 * A finished sync leaves the internal main on GitHub's line, filled, repaired or
 * fast-forwarded: the repo is ready from here.
 */
function completed(
  record: InternalRepoRecord,
  finishedAt: number,
  result: SyncView['result']
): void {
  delete record.sync?.error;
  record.lastSyncedAt = finishedAt;
  record.status = 'ready';
  if (result?.repaired || record.refilling === 'internal') record.mainRepairedAt = finishedAt;
  delete record.fill;
  delete record.refilling;
  delete record.mainRewritten;
  const commit = result?.after ?? result?.before;
  if (commit) record.lastSyncedCommit = commit;
}

/** A job that failed or was cancelled: what it moved, what went wrong, when it continues. */
function stopped(
  service: ServiceContext,
  record: InternalRepoRecord,
  sync: SyncRecord,
  view: SyncView
): void {
  const result = view.result;
  const finishedAt = sync.finishedAt ?? Date.now();
  // A partial sync still moved the internal main forward.
  const moved = result?.after && result.pushes ? result.after : undefined;
  if (moved && !filling(record)) record.lastSyncedCommit = moved;
  sync.error =
    view.status === 'cancelled'
      ? 'the sync was stopped for a deployment'
      : (SYNC_ERRORS[view.failure ?? 'unexpected'] ?? SYNC_ERRORS.unexpected);
  if (!filling(record)) return;
  // A fill continues soon after an attempt that moved it forward (batches carried ahead of
  // an oversized step count, and so does a deployment stopping it); one that moved nothing
  // waits an hour, so a fill that cannot advance does not run a container every few minutes.
  const progressed = !!moved || !!result?.carried || view.status === 'cancelled';
  record.nextSyncAt = finishedAt + (progressed ? fillRetry(service) : FAILED_START_RETRY_MS);
}

/**
 * Starts a sync job unless one is running or a deployment is (one container at a time).
 * A sync of a repo being filled is its fill. Returns a sentence for the owner when it did
 * not start.
 */
export async function startSync(
  service: ServiceContext,
  record: InternalRepoRecord,
  trigger: SyncRecord['trigger']
): Promise<string | null> {
  const now = Date.now();
  if (record.status === 'unavailable') return 'the internal repo is not available';
  if (record.sync && ACTIVE.includes(record.sync.status)) return null;
  // A fill or refill keeps its own retry schedule: builds, integrity checks and agents do
  // not restart one early (the owner's Check again and the alarm do).
  if (
    filling(record) &&
    trigger !== 'owner' &&
    trigger !== 'scheduled' &&
    record.nextSyncAt &&
    record.nextSyncAt > now
  )
    return 'the internal repo is being filled; the fill continues on its own';
  let build: { status: string };
  try {
    build = await maintenanceBuilder(service, '/status');
  } catch {
    record.nextSyncAt = now + FAILED_START_RETRY_MS;
    await saveInternalRepo(service, record);
    return 'the builder could not be reached; the sync is retried later';
  }
  if (ACTIVE.includes(build.status)) {
    record.nextSyncAt = now + DEPLOY_DEFER_MS;
    await saveInternalRepo(service, record);
    await scheduleRepo(service, record.nextSyncAt);
    return 'a deployment is running; the sync starts after it';
  }
  const jobId = random().slice(0, 32);
  record.sync = {
    jobId,
    status: 'running',
    trigger: record.status === 'filling' ? 'fill' : trigger,
    requestedAt: now,
  };
  try {
    await maintenanceBuilder(service, '/sync/start', { jobId }, SOURCE_SYNC_INSTANCE_NAME);
  } catch {
    record.sync.status = 'failed';
    record.sync.finishedAt = now;
    record.sync.error = 'the sync job could not start';
  }
  record.nextSyncAt =
    now + (record.sync.status === 'failed' ? FAILED_START_RETRY_MS : syncInterval(service));
  await saveInternalRepo(service, record);
  // Whoever started it (the owner, an agent, a build), the alarm follows the job to its end.
  if (record.sync.status !== 'failed') await scheduleRepo(service, now + SYNC_POLL_MS);
  return record.sync.status === 'failed' ? (record.sync.error ?? null) : null;
}

/** Stops a running sync before a deployment starts, so only one container ever runs. */
export async function cancelActiveSync(service: ServiceContext): Promise<void> {
  const record = await service.state.storage.get<InternalRepoRecord>(KEY);
  if (!record?.sync || !ACTIVE.includes(record.sync.status)) return;
  try {
    await maintenanceBuilder(service, '/sync/cancel', {}, SOURCE_SYNC_INSTANCE_NAME);
    record.sync.status = 'cancelled';
    record.sync.finishedAt = Date.now();
    record.sync.error = 'the sync was stopped for a deployment';
    // A fill continues after the deployment.
    if (filling(record)) record.nextSyncAt = record.sync.finishedAt + DEPLOY_DEFER_MS;
    await saveInternalRepo(service, record);
  } catch {
    /* The deployment goes ahead; the sync job's deadline still stops its container. */
  }
}

/**
 * The owner's "Sync now" and "Check again": checks the repo now (creating it when absent)
 * and starts a sync, which for a repo being filled continues the fill.
 */
export async function ownerSync(service: ServiceContext): Promise<void> {
  const record = await refreshInternalRepo(service, true);
  if (record.status !== 'unavailable') await startSync(service, record, 'owner');
}

/** The agent API's sync: starts one when the repo exists. Returns why it did not start. */
export async function agentSync(
  service: ServiceContext
): Promise<{ started: boolean; reason?: string; sync?: SyncRecord }> {
  const record = await refreshInternalRepo(service, true);
  const refused = await startSync(service, record, 'agent');
  const sync = record.sync;
  if (refused || !sync || !ACTIVE.includes(sync.status))
    return { started: false, reason: refused ?? 'the sync did not start' };
  return { started: true, sync };
}

/**
 * The internal repo routine of the coordinator alarm (job-watch.ts): fills, runs the scheduled
 * sync. Returns when it is next due.
 */
export async function internalRepoAlarm(service: ServiceContext): Promise<number> {
  const now = Date.now();
  const record = await refreshInternalRepo(service, true);
  if (record.status !== 'unavailable' && (!record.nextSyncAt || now >= record.nextSyncAt))
    await startSync(service, record, 'scheduled').catch(() => {
      // An unexpected failure (storage) must not leave the sync due on every alarm.
      record.nextSyncAt = now + FAILED_START_RETRY_MS;
    });
  let next = record.nextSyncAt ?? now + syncInterval(service);
  if (record.status === 'unavailable') next = now + UNAVAILABLE_RECHECK_MS;
  if (record.sync && ACTIVE.includes(record.sync.status)) next = Math.min(next, now + SYNC_POLL_MS);
  return Math.max(next, now + MINUTE);
}

/** Arms the alarm once for a configured installation; later alarms re-arm themselves. */
export async function ensureInternalRepoAlarm(service: ServiceContext): Promise<void> {
  const storage = service.state.storage;
  if (!service.env.INSTALLATION_CONFIG || !storage.getAlarm || !storage.setAlarm) return;
  if ((await storage.getAlarm()) === null) await scheduleRepo(service, Date.now() + MINUTE);
}
