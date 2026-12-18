// The dashboard's Source section: the installation's internal repo (repo-sync.ts), rendered
// from its stored record. The alarm keeps the record current; this never probes Artifacts.
import { escape } from './html';
import { ACTIVE_SYNC, type InternalRepoRecord, UNAVAILABLE_RECHECK_MS } from './repo-sync';
import { chip, type Section } from './section';

const HOUR = 3600000;
const ACTIVE = ACTIVE_SYNC;

const when = (time: number) => new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const count = (value: number) => value.toLocaleString('en-US');

/** "Filling …: N of M commits", or the same without numbers before the first report. */
function progress(record: InternalRepoRecord, label: string): string {
  return (
    escape(label) +
    (record.fill
      ? ': ' +
        escape(count(record.fill.done)) +
        ' of ' +
        escape(count(record.fill.total)) +
        ' commits'
      : '') +
    '.'
  );
}
function fillBar(record: InternalRepoRecord): string {
  const fill = record.fill;
  if (!fill || !(fill.total > 0)) return '';
  return (
    '<progress class="build-progress" aria-label="Fill progress" value="' +
    String(Math.min(fill.done, fill.total)) +
    '" max="' +
    String(fill.total) +
    '"></progress>'
  );
}
/** What failed last and what happens next, for a fill that has not finished. */
function fillStopped(record: InternalRepoRecord, running: boolean): string {
  const sync = record.sync;
  if (running || !sync?.error) return '';
  return (
    '<p class="svc-notice svc-notice--warn">The last attempt (' +
    escape(when(sync.finishedAt ?? sync.requestedAt)) +
    ') stopped: ' +
    escape(sync.error) +
    '. ' +
    (record.nextSyncAt
      ? 'It continues from where it stopped around ' +
        escape(when(record.nextSyncAt)) +
        ', or now with Check again.'
      : 'It continues from where it stopped with Check again.') +
    '</p>'
  );
}

const REFILL_CAUSE: Record<NonNullable<InternalRepoRecord['refilling']>, string> = {
  upstream: 'GitHub main’s history was rewritten; refilling. ',
  internal: 'The internal main was replaced with history GitHub main does not share; refilling. ',
};

/** The Source section; `undefined` before the alarm first checked the repo. */
export function sourceSection(stored: InternalRepoRecord | undefined): Section {
  const record: InternalRepoRecord = stored ?? { name: '', status: 'unavailable', checkedAt: 0 };
  const button = (label: string) =>
    '<form method="post" action="/sync"><button class="svc-btn sam-raised">' +
    label +
    '</button></form>';
  const sync = record.sync;
  const running = !!sync && ACTIVE.includes(sync.status);
  let body: string;
  if (!stored)
    body =
      '<p>This service checks its internal repo within a minute of your first visit. Builds use GitHub meanwhile.</p>';
  else if (record.status === 'unavailable')
    body =
      '<p><strong>Internal repo unavailable: ' +
      escape(record.reason || 'not checked yet') +
      '.</strong> Builds use GitHub meanwhile. This service checks again every ' +
      escape(String(UNAVAILABLE_RECHECK_MS / HOUR)) +
      ' hours, or now with Check again.</p>' +
      button('Check again');
  else if (record.status === 'filling')
    body =
      '<p><strong>' +
      progress(record, 'Filling internal repo') +
      '</strong> Builds use GitHub until it is full.' +
      (running ? ' A fill is running.' : '') +
      '</p>' +
      fillBar(record) +
      '<p>GitHub main’s full history goes into this installation’s own repo in pushes:</p><code>' +
      escape(record.name) +
      '</code>' +
      fillStopped(record, running) +
      (running ? '' : button('Check again'));
  else {
    body =
      (record.mainRewritten
        ? '<p class="svc-notice svc-notice--warn"><strong>The internal main was rewritten.</strong> Since ' +
          escape(when(record.mainRewritten.detectedAt)) +
          ' it points at <code>' +
          escape(record.mainRewritten.head.slice(0, 12)) +
          '</code>, which GitHub main does not contain. Agent deploys are refused until the next sync moves it back onto GitHub main.</p>'
        : '') +
      (record.refilling
        ? '<div class="svc-notice svc-notice--warn"><p><strong>' +
          REFILL_CAUSE[record.refilling] +
          progress(record, 'Refilled so far') +
          '</strong> Builds of commits the internal repo does not hold yet use GitHub.</p>' +
          fillBar(record) +
          '</div>' +
          fillStopped(record, running)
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
        : 'Not synced yet.') +
      (running ? ' A sync is running.' : '') +
      '</p>' +
      (sync?.error && !running && !record.refilling
        ? '<p class="svc-notice svc-notice--warn">Last sync (' +
          escape(when(sync.finishedAt ?? sync.requestedAt)) +
          ') failed: ' +
          escape(sync.error) +
          '. The next sync continues from where it stopped.</p>'
        : '') +
      (running ? '' : button('Sync now'));
  }
  const rewritten = !!record.mainRewritten;
  const failed = !running && !!sync?.error;
  const [label, tone]: [string, 'ok' | 'busy' | 'warn' | 'neutral'] =
    record.status === 'unavailable'
      ? [stored ? 'Unavailable' : 'Not checked yet', stored ? 'warn' : 'neutral']
      : rewritten
        ? ['Main rewritten', 'warn']
        : record.status === 'filling' || record.refilling
          ? [record.refilling ? 'Refilling' : 'Filling', 'busy']
          : running
            ? ['Syncing', 'busy']
            : failed
              ? ['Last sync failed', 'warn']
              : ['Ready', 'ok'];
  return {
    html:
      '<section class="svc-pane sam-glass sam-glass-rim internal-repo"><div class="svc-pane-head"><h2>Internal repo</h2>' +
      chip(label, tone) +
      '</div>' +
      body +
      '</section>',
    refresh: running || !stored ? 30 : 120,
    attention: (record.status === 'unavailable' && !!stored) || rewritten || failed,
  };
}
