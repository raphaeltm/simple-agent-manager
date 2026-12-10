// The coordinator's view of its internal repo (internal-repo.ts): created once, imported
// asynchronously, synced from GitHub main daily and on demand, shown on the service page.
//
// Nothing here may fail an install, an update or a page: every Artifacts problem becomes a
// recorded state, and builds then take their source from GitHub (selectBuildSource).
// State is resumable: an import in progress is `importing` until a later check sees it
// ready; a sync job runs in the builder's sync instance and is reconciled on later visits.
import { SOURCE_SYNC_INSTANCE_NAME, type SyncFailure, type SyncView } from './builder-sync';
import { escape, positive, random } from './html';
import {
  deleteInternalRepo,
  importInternalRepo,
  internalRepoAccess,
  probeInternalRepo,
  type RepoState,
  UNAVAILABLE,
} from './internal-repo';
import { maintenanceBuilder } from './jobs';
import type { ServiceContext } from './types';

const KEY = 'internalRepo';
const ACTIVE = ['starting', 'running'];
const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DEFAULT_SYNC_INTERVAL_HOURS = 24;
const DEFAULT_IMPORT_TIMEOUT_MINUTES = 120;
// How long a page view trusts the last check, by state. A page refreshes every 15 s
// during a build; these keep that from turning into Artifacts requests.
const RECHECK_MS: Record<string, number> = {
  ready: HOUR,
  importing: MINUTE,
  failed: 10 * MINUTE,
  unavailable: 10 * MINUTE,
};
// Alarm cadence while something is in flight, and the re-probe for an unavailable repo
// (the owner may grant the permission later).
const IMPORT_POLL_MS = 5 * MINUTE;
const SYNC_POLL_MS = 2 * MINUTE;
const DEPLOY_DEFER_MS = 30 * MINUTE;
// A sync that could not start is retried after this, never on every alarm.
const FAILED_START_RETRY_MS = HOUR;
const UNAVAILABLE_RECHECK_MS = 6 * HOUR;

export interface SyncRecord {
  jobId: string;
  status: string;
  /** `agent`: the agent API; `repair`: a rewritten main was detected (main-integrity.ts). */
  trigger: 'scheduled' | 'owner' | 'release' | 'agent' | 'repair';
  requestedAt: number;
  finishedAt?: number;
  error?: string;
}
export interface InternalRepoRecord {
  name: string;
  status: 'unavailable' | 'importing' | 'ready' | 'failed';
  reason?: string;
  checkedAt: number;
  importStartedAt?: number;
  /** The last sync job started, whatever its outcome. */
  sync?: SyncRecord;
  /** The last successful sync: when, and the commit the internal main then pointed at. */
  lastSyncedAt?: number;
  lastSyncedCommit?: string;
  nextSyncAt?: number;
  /** Set while the internal main does not follow GitHub main (main-integrity.ts). */
  mainRewritten?: { detectedAt: number; head: string };
  /** When a sync last moved a rewritten main back onto GitHub's line. */
  mainRepairedAt?: number;
}

const SYNC_ERRORS: Record<SyncFailure, string> = {
  tools: 'the sync job could not install git',
  'fetch-internal': 'the internal repo could not be read',
  'fetch-upstream': 'GitHub could not be read',
  'not-fast-forward':
    "the internal repo's main shares no history with GitHub main and could not be replaced in one push; delete the repo in the Cloudflare dashboard and this service imports it again",
  'commit-too-large':
    'one commit is larger than a single push allows (64 MiB or 50,000 objects); delete the repo in the Cloudflare dashboard and this service imports it again',
  'push-rejected': 'the internal repo refused the push',
  'invalid-config': 'the sync job stopped unexpectedly',
  unexpected: 'the sync job stopped unexpectedly',
  'timed-out': 'the sync job reached its time limit; the next sync continues from where it stopped',
  interrupted: 'the sync job was interrupted',
};

function syncInterval(service: ServiceContext): number {
  return (
    positive(service.env.SOURCE_SYNC_INTERVAL_HOURS, DEFAULT_SYNC_INTERVAL_HOURS, 24 * 30) * HOUR
  );
}

export async function saveInternalRepo(
  service: ServiceContext,
  record: InternalRepoRecord
): Promise<void> {
  await service.state.storage.put(KEY, record);
}

/** Applies a probe or import outcome to the record. */
function applyState(
  service: ServiceContext,
  record: InternalRepoRecord,
  state: RepoState,
  now: number
): void {
  record.checkedAt = now;
  if (state.state === 'ready') {
    record.status = 'ready';
    delete record.reason;
    delete record.importStartedAt;
    return;
  }
  if (state.state === 'importing') {
    record.importStartedAt ??= now;
    const timeout =
      positive(
        service.env.INTERNAL_REPO_IMPORT_TIMEOUT_MINUTES,
        DEFAULT_IMPORT_TIMEOUT_MINUTES,
        24 * 60
      ) * MINUTE;
    if (now - record.importStartedAt > timeout) {
      record.status = 'failed';
      record.reason = 'the import from GitHub did not finish';
    } else {
      record.status = 'importing';
      delete record.reason;
    }
    return;
  }
  if (state.state === 'unavailable') {
    record.status = 'unavailable';
    record.reason = state.reason;
    return;
  }
  // A transient error keeps what was known; a first check without an answer is unavailable.
  if (state.state === 'error' && record.status === 'unavailable' && !record.reason)
    record.reason = state.reason;
}

/**
 * Brings the record up to date: creates the repo once (an import of GitHub main), follows
 * an import in progress, and reconciles a running sync job. Never throws.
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
  const record: InternalRepoRecord =
    stored?.name === access.name
      ? stored
      : { name: access.name, status: 'unavailable', checkedAt: 0 };
  try {
    if (force || now - record.checkedAt >= (RECHECK_MS[record.status] ?? MINUTE)) {
      let state = await probeInternalRepo(access);
      // Created once: only a repo Cloudflare reports as absent is imported.
      if (state.state === 'missing') {
        state = await importInternalRepo(access);
        if (state.state === 'importing') record.importStartedAt = now;
      }
      applyState(service, record, state, now);
    }
    if (record.sync && ACTIVE.includes(record.sync.status)) await reconcileSync(service, record);
  } catch {
    /* Recorded state stands; the page and builds carry on. */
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
      sync.error = 'the sync job did not start';
    }
    return;
  }
  sync.status = view.status;
  if (ACTIVE.includes(view.status)) return;
  sync.finishedAt = view.finishedAt ?? Date.now();
  if (view.status === 'completed') {
    delete sync.error;
    record.lastSyncedAt = sync.finishedAt;
    // A finished sync leaves the internal main on GitHub's line, repaired or fast-forwarded.
    delete record.mainRewritten;
    if (view.result?.repaired) record.mainRepairedAt = sync.finishedAt;
    const commit = view.result?.after ?? view.result?.before;
    if (commit) record.lastSyncedCommit = commit;
  } else if (view.status === 'cancelled') {
    sync.error = 'the sync was stopped for a deployment';
  } else {
    // A partial sync still moved the internal main forward.
    if (view.result?.after && view.result.pushes) record.lastSyncedCommit = view.result.after;
    sync.error = SYNC_ERRORS[view.failure ?? 'unexpected'] ?? SYNC_ERRORS.unexpected;
  }
}

/**
 * Starts a sync job unless one is running or a deployment is (one container at a time).
 * Returns a sentence for the owner when it did not start.
 */
export async function startSync(
  service: ServiceContext,
  record: InternalRepoRecord,
  trigger: SyncRecord['trigger']
): Promise<string | null> {
  const now = Date.now();
  if (record.status !== 'ready') return 'the internal repo is not ready yet';
  if (record.sync && ACTIVE.includes(record.sync.status)) return null;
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
    return 'a deployment is running; the sync starts after it';
  }
  const jobId = random().slice(0, 32);
  record.sync = { jobId, status: 'running', trigger, requestedAt: now };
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
    await saveInternalRepo(service, record);
  } catch {
    /* The deployment goes ahead; the sync job's deadline still stops its container. */
  }
}

/** The owner's "Sync now" (and "Retry import" / "Check again"). */
export async function ownerSync(service: ServiceContext): Promise<void> {
  const record = await refreshInternalRepo(service, true);
  const access = internalRepoAccess(service.env);
  if (record.status === 'failed' && access && (await deleteInternalRepo(access))) {
    // The unfinished import is discarded and requested again.
    const now = Date.now();
    record.importStartedAt = now;
    applyState(service, record, await importInternalRepo(access), now);
    await saveInternalRepo(service, record);
  }
  if (record.status === 'ready') await startSync(service, record, 'owner');
}

/** The agent API's sync: starts one when the repo is ready. Returns why it did not start. */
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

/** The coordinator alarm: follows imports, runs the scheduled sync, re-arms itself. */
export async function internalRepoAlarm(service: ServiceContext): Promise<void> {
  const storage = service.state.storage;
  if (!service.env.INSTALLATION_CONFIG) return;
  const now = Date.now();
  const record = await refreshInternalRepo(service, true);
  if (record.status === 'ready' && (!record.nextSyncAt || now >= record.nextSyncAt))
    await startSync(service, record, 'scheduled').catch(() => null);
  let next = record.nextSyncAt ?? now + syncInterval(service);
  if (record.status === 'importing') next = Math.min(next, now + IMPORT_POLL_MS);
  if (record.status === 'unavailable' || record.status === 'failed')
    next = now + UNAVAILABLE_RECHECK_MS;
  if (record.sync && ACTIVE.includes(record.sync.status)) next = Math.min(next, now + SYNC_POLL_MS);
  await storage.setAlarm?.(Math.max(next, now + MINUTE));
}

/** Arms the alarm once for a configured installation; later alarms re-arm themselves. */
export async function ensureInternalRepoAlarm(service: ServiceContext): Promise<void> {
  const storage = service.state.storage;
  if (!service.env.INSTALLATION_CONFIG || !storage.getAlarm || !storage.setAlarm) return;
  if ((await storage.getAlarm()) === null) await storage.setAlarm(Date.now() + MINUTE);
}

const when = (time: number) => new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

/** The service page's internal repo section. */
export function internalRepoSection(record: InternalRepoRecord): string {
  const button = (label: string) =>
    '<form method="post" action="/sync"><button class="quiet">' + label + '</button></form>';
  let body: string;
  if (record.status === 'unavailable')
    body =
      '<p><strong>Internal repo unavailable: ' +
      escape(record.reason || 'unknown reason') +
      '.</strong> Builds use GitHub, as before.</p>' +
      button('Check again');
  else if (record.status === 'importing')
    body =
      '<p>Importing GitHub main into <code>' +
      escape(record.name) +
      '</code>. Builds use GitHub until the import finishes.</p>';
  else if (record.status === 'failed')
    body =
      '<p><strong>Internal repo unavailable: ' +
      escape(record.reason || 'the import failed') +
      '.</strong> Builds use GitHub, as before.</p>' +
      button('Retry import');
  else {
    const sync = record.sync;
    const running = sync && ACTIVE.includes(sync.status);
    body =
      (record.mainRewritten
        ? '<p class="deployment-status--attention"><strong>The internal main was rewritten.</strong> Since ' +
          escape(when(record.mainRewritten.detectedAt)) +
          ' it points at <code>' +
          escape(record.mainRewritten.head.slice(0, 12)) +
          '</code>, which GitHub main does not contain. Agent deploys are refused until the next sync moves it back onto GitHub main.</p>'
        : '') +
      (record.mainRepairedAt && !record.mainRewritten
        ? '<p>A sync on ' +
          escape(when(record.mainRepairedAt)) +
          ' moved a rewritten main back onto GitHub main.</p>'
        : '') +
      '<p>Builds use <code>' +
      escape(record.name) +
      '</code>, this installation’s own copy of GitHub main.</p><p>' +
      (record.lastSyncedAt
        ? 'Last synced ' +
          escape(when(record.lastSyncedAt)) +
          (record.lastSyncedCommit
            ? ' at <code>' + escape(record.lastSyncedCommit.slice(0, 12)) + '</code>'
            : '') +
          '.'
        : 'Not synced since it was imported.') +
      (running ? ' A sync is running.' : '') +
      '</p>' +
      (sync?.error && !running
        ? '<p class="deployment-status--attention">Last sync (' +
          escape(when(sync.finishedAt ?? sync.requestedAt)) +
          ') failed: ' +
          escape(sync.error) +
          '.</p>'
        : '') +
      (running ? '' : button('Sync now'));
  }
  return '<section class="internal-repo"><h2>Internal repo</h2>' + body + '</section>';
}
