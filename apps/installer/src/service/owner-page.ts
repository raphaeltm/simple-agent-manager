// The owner's dashboard: a shell that renders at once, and four sections the page's script loads
// as HTML fragments (`GET /sections/<name>` with `X-SAM-Section: 1`). Without that header the same
// URL renders the whole page with that section filled in, which is the no-JavaScript path.
//
// Everything here reads stored state: no container probe, no Artifacts or GitHub request. That is
// what lets the coordinator serve these GETs outside its request queue (coordinator.ts). The
// queue exists for handlers that read storage, call out (builder, Cloudflare, GitHub), then write
// what they read before the call. A view's only writes are self-contained storage updates with
// no outbound call between their read and their write (bringing the alarm forward, the audit
// log's expiry pruning in readAudit), which Durable Object input gates already run atomically.
// So a view cannot break a queued handler's read-modify-write; it can only observe committed
// values, at worst one write older than the next view. The live work views used to trigger runs
// in the alarm (job-watch.ts).
import { agentAccessSection } from './agent-page';
import { bringAlarmForward, jobWatchMs } from './alarm-schedule';
import { githubTokenSection } from './github-token';
import { accessPane, dashboardPage, escape, fragment } from './html';
import { JOB_WATCH_FAILURES_KEY, jobUnsettled } from './job-watch';
import { builderSnapshot, maintenanceMatches } from './jobs';
import { overviewSection } from './panel';
import { type UpdateChannel, updateChannel, updateChannelSection } from './release-channels';
import { sourceSection } from './repo-page';
import type { InternalRepoRecord } from './repo-sync';
import { ensureInternalRepoAlarm, internalRepoStale } from './repo-sync';
import { type Section, sectionWrapper } from './section';
import { stagingModeBanner, stagingModeSection } from './staging-mode';
import type {
  BuilderJobView,
  InstallationManifest,
  ServiceContext,
  ServiceInstallationConfig,
} from './types';

export const SECTIONS = ['overview', 'source', 'agents', 'settings'] as const;
export type SectionName = (typeof SECTIONS)[number];
const LABELS: Record<SectionName, string> = {
  overview: 'Overview',
  source: 'Source',
  agents: 'Agents',
  settings: 'Settings',
};
export const SECTION_PATH = '/sections/';
/** How soon the alarm re-checks a stale internal repo record after an owner's visit. */
const REPO_RECHECK_DELAY_MS = 5000;

export function sectionName(value: string | null | undefined): SectionName | null {
  return (SECTIONS as readonly string[]).includes(value ?? '') ? (value as SectionName) : null;
}

/** The stored manifest, or the one the configuration describes; never persisted here. */
async function readManifest(service: ServiceContext): Promise<InstallationManifest | null> {
  const stored = await service.state.storage.get<InstallationManifest>('installation');
  if (stored) return stored;
  const config: ServiceInstallationConfig | null = JSON.parse(
    service.env.INSTALLATION_CONFIG || 'null'
  );
  return config ? { config, sourceMode: 'upstream', createdAt: 0 } : null;
}

/** What the overview shows: the stored manifest and the builder's stored job. */
export interface OverviewState {
  manifest: InstallationManifest;
  job: BuilderJobView;
  /** The builder could not be read; the page says so and keeps refreshing. */
  unreachable: boolean;
  /** The owner's update channel (release-channels.ts), shown with the update check. */
  channel: UpdateChannel;
}

async function overviewState(service: ServiceContext): Promise<OverviewState | null> {
  const manifest = await readManifest(service);
  if (!manifest) return null;
  let job: BuilderJobView = { status: 'idle' },
    unreachable = false;
  try {
    job = await builderSnapshot(service);
  } catch {
    unreachable = true;
  }
  // A request the builder has not taken yet, or one it ended before it began, reads as its own.
  const request = manifest.requestedJob;
  if (request && !request.accepted && !maintenanceMatches(manifest, job))
    job = request.cancelledBeforeStart
      ? { jobId: request.id, sourceCommit: request.config.sourceCommit, status: 'cancelled' }
      : { jobId: request.id, sourceCommit: request.config.sourceCommit, status: 'starting' };
  // An outcome the alarm has not recorded yet is checked within seconds, not at the next alarm.
  // Not while the job watch backs off from failures: an open tab must not undo the backoff.
  if (
    jobUnsettled(manifest, job) &&
    !(await service.state.storage.get<number>(JOB_WATCH_FAILURES_KEY))
  )
    await bringAlarmForward(service.state.storage, Date.now() + jobWatchMs(service));
  return { manifest, job, unreachable, channel: await updateChannel(service) };
}

async function renderSection(
  service: ServiceContext,
  name: SectionName,
  origin: string
): Promise<Section> {
  if (name === 'overview') {
    const state = await overviewState(service);
    return state ? overviewSection(service, state) : { html: '' };
  }
  if (name === 'source')
    return sourceSection(await service.state.storage.get<InternalRepoRecord>('internalRepo'));
  if (name === 'agents') return agentAccessSection(service, origin);
  return {
    html:
      (await updateChannelSection(service)) +
      (await stagingModeSection(service)) +
      githubTokenSection(service) +
      accessPane(),
  };
}

function shell(
  config: ServiceInstallationConfig | null,
  active: SectionName,
  banner: string,
  inline: string | null
): string {
  const tabs = SECTIONS.map(
    (name) =>
      '<a class="svc-tab" href="' +
      SECTION_PATH +
      name +
      '" data-tab="' +
      name +
      '"' +
      (name === active ? ' aria-current="page"' : '') +
      '>' +
      LABELS[name] +
      '<span class="svc-dot" title="Needs attention" hidden><span class="sr-only">needs attention</span></span></a>'
  ).join('');
  const panels = SECTIONS.map((name) => {
    const filled = name === active && inline !== null;
    return (
      '<div class="svc-panel" id="svc-' +
      name +
      '" data-section="' +
      name +
      '" data-src="' +
      SECTION_PATH +
      name +
      '"' +
      (filled ? ' data-loaded="1"' : '') +
      ' role="region" aria-label="' +
      LABELS[name] +
      '"' +
      (name === active ? '' : ' hidden') +
      '>' +
      (filled ? inline : skeleton()) +
      '</div>'
    );
  }).join('');
  return (
    '<div class="svc">' +
    '<header class="svc-head sam-glass sam-glass--slab sam-glass-rim"><p class="svc-kicker">Installation service</p><div class="svc-head-row"><h1>' +
    // A line may break after each dot of a long domain, never inside a label.
    escape(config?.baseDomain ?? 'Your installation').replaceAll('.', '.<wbr>') +
    '</h1><span class="svc-chip svc-chip--neutral" data-svc-status role="status" hidden></span></div>' +
    '<nav class="svc-tabs sam-well" aria-label="Sections">' +
    tabs +
    '</nav></header>' +
    banner +
    // Without JavaScript the tabs are links to whole pages; the skeletons would never fill.
    (inline === null
      ? '<noscript><style>.svc-pane--loading{display:none}</style><p class="svc-notice">Choose a tab above to open that section.</p></noscript>'
      : '') +
    panels +
    '</div>'
  );
}

function skeleton(): string {
  return (
    '<section class="svc-pane svc-pane--loading sam-glass sam-glass-rim" aria-busy="true"><p class="svc-loading" role="status">Loading…</p>' +
    '<span class="svc-bone"></span><span class="svc-bone svc-bone--short"></span></section>'
  );
}

/**
 * The read-only owner GETs: `/` (the shell) and `/sections/<name>`. The caller has already
 * checked the owner session.
 */
export async function ownerRead(
  service: ServiceContext,
  request: Request,
  url: URL
): Promise<Response> {
  // The daily repo routine is armed by an owner's visit; later alarms re-arm themselves. A stale
  // record is re-checked by the alarm within seconds, as a page view used to do itself.
  await ensureInternalRepoAlarm(service).catch(() => undefined);
  const now = Date.now();
  if (internalRepoStale(await service.state.storage.get<InternalRepoRecord>('internalRepo'), now))
    await bringAlarmForward(service.state.storage, now + REPO_RECHECK_DELAY_MS);
  const config: ServiceInstallationConfig | null = JSON.parse(
    service.env.INSTALLATION_CONFIG || 'null'
  );
  const banner = await stagingModeBanner(service);
  if (url.pathname.startsWith(SECTION_PATH)) {
    const name = sectionName(url.pathname.slice(SECTION_PATH.length));
    if (!name) return fragment('<p>Unknown section.</p>', 404);
    const html = sectionWrapper(await renderSection(service, name, url.origin));
    if (request.headers.get('X-SAM-Section') === '1') return fragment(html);
    return dashboardPage(shell(config, name, banner, html));
  }
  return dashboardPage(
    shell(config, sectionName(url.searchParams.get('tab')) ?? 'overview', banner, null)
  );
}
