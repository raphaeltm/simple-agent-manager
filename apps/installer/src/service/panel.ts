// The dashboard's Overview section: the installation's build status, its next action, the
// deployed version and the installation details. Rendered from stored state (owner-page.ts).
import { escape } from './html';
import { maintenanceMatches } from './jobs';
import type { OverviewState } from './owner-page';
import { CHANNEL_NAMES, type UpdateChannel } from './release-channels';
import type { Section } from './section';
import { serviceUpdateNotice } from './self-update';
import type {
  BuilderJobView,
  BuildFailure,
  ServiceContext,
  ServiceInstallationConfig,
} from './types';

export const phases: Record<string, string> = {
  preflight: 'Checking source and account',
  'codex-source-build': 'Building the agent runtime',
  state: 'Preparing persistent state',
  infrastructure: 'Creating your infrastructure',
  'configure-services': 'Configuring Cloudflare services',
  build: 'Building SAM',
  migrations: 'Checking database migrations',
  'publish-agent-artifacts': 'Publishing agent artifacts',
  'bootstrap-api-tail': 'Starting the control plane',
  'publish-application': 'Publishing SAM',
  'publish-cli': 'Publishing the CLI',
  health: 'Checking your installation',
};
const steps: Record<string, string> = {
  tools: 'installing build tools',
  source: 'preparing the approved source',
  bootstrap: 'setting up the build',
};
const ACTIVE = ['starting', 'running'];
const RETRYABLE = ['failed', 'interrupted', 'timed_out', 'cancelled'];

const statusLabels: Record<string, string> = {
  starting: 'Starting your build',
  running: 'Installation in progress',
  completed: 'SAM is ready',
  failed: 'Installation needs attention',
  interrupted: 'Build interrupted',
  timed_out: 'Build reached its time limit',
  cancelled: 'Build cancelled',
};
// One ordered list of stages, so the owner always sees done, current and next.
// Engine phases that run only for some installations: labelled, but not counted as stages, and
// shown at the position of the stage they follow.
const conditionalPhases: Record<string, { label: string; after: string }> = {
  // Staging stacks only (scripts/deploy/installer-engine-fake-ai.ts).
  'fake-ai-upstream': {
    label: 'Deploying the staging test AI upstream',
    after: 'publish-application',
  },
};
const order = ['source', ...Object.keys(phases)];
const labels: Record<string, string> = {
  source: 'Preparing the approved source',
  ...phases,
  ...Object.fromEntries(
    Object.entries(conditionalPhases).map(([key, value]) => [key, value.label])
  ),
};
/** The label of an engine phase, or null for a phase the page does not name. */
export function phaseLabel(phase: string): string | null {
  return phase === 'source' ? null : (labels[phase] ?? null);
}

const time = (at: number, seconds = false) =>
  new Date(at).toISOString().slice(11, seconds ? 19 : 16) + ' UTC';
const day = (at: number) => new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const short = (commit: string | undefined) => (commit ? escape(commit.slice(0, 12)) : '');

function refreshSeconds(service: ServiceContext): number {
  return Math.min(300, Math.max(5, Number(service.env.PROGRESS_REFRESH_SECONDS) || 15));
}

export function overviewSection(service: ServiceContext, state: OverviewState): Section {
  const { manifest, job } = state;
  const config = manifest.config;
  const adopted = !!config.adoption;
  const active = ACTIVE.includes(job.status),
    retry = RETRYABLE.includes(job.status);
  // A matched completed job counts as deployed before the alarm records it.
  const deployed =
    manifest.lastSuccessfulCommit ??
    (job.status === 'completed' && maintenanceMatches(manifest, job)
      ? job.sourceCommit
      : undefined);
  const refresh = refreshSeconds(service);
  const notice = serviceUpdateNotice(manifest.serviceUpdate);
  const unreachable = state.unreachable
    ? '<p class="svc-notice svc-notice--warn" role="status">The builder did not answer just now. This page tries again shortly.</p>'
    : '';
  const tail =
    unreachable +
    versionPane(deployed, notice, active || retry, state.channel) +
    detailsPane(config, adopted, job);
  if (!active && !retry && deployed)
    return {
      html: readyPane(config, adopted) + tail,
      refresh: refresh * 4,
      attention: manifest.serviceUpdate?.status === 'failed',
      status: { label: 'Live', tone: 'ok' },
    };
  const current = job.checkpoint?.activePhase || (active || retry ? 'source' : '');
  const position = Math.max(0, order.indexOf(conditionalPhases[current]?.after ?? current));
  const attention = job.status === 'failed';
  const status =
    job.status === 'idle'
      ? adopted
        ? 'Ready to take over'
        : 'Ready to install'
      : statusLabels[job.status] || 'Checking status';
  const detail = retry ? failureText(job.failure) : '';
  const body = active ? '' : idleText(retry, adopted);
  const html =
    '<section class="svc-pane sam-glass sam-glass-rim deployment"><div class="deployment-status' +
    (retry ? ' deployment-status--attention' : '') +
    '"><h2 class="svc-status-title">' +
    escape(status) +
    '</h2>' +
    (detail ? '<p>' + escape(detail) + '</p>' : '') +
    (active ? progressBlock(service, job, current, position, refresh) : '') +
    (body ? '<p>' + escape(body) + '</p>' : '') +
    '</div>' +
    // A stopped build's one action comes before its details, which can be long.
    (retry ? actions(active, retry, adopted) : '') +
    (active || retry ? stageList(job, current, position, retry) : '') +
    (retry && job.failure?.tail?.length
      ? '<details class="svc-log"><summary>Technical details</summary><pre class="build-log">' +
        escape(job.failure.tail.join('\n')) +
        '</pre></details>'
      : '') +
    (retry ? '' : actions(active, retry, adopted)) +
    '</section>' +
    tail;
  return {
    html,
    refresh: active || state.unreachable ? refresh : refresh * 4,
    attention: retry,
    status: headerStatus(active, retry, attention, adopted, position),
  };
}

/** The header chip while SAM is not (or no longer) simply live. */
function headerStatus(
  active: boolean,
  retry: boolean,
  attention: boolean,
  adopted: boolean,
  position: number
): NonNullable<Section['status']> {
  if (active)
    return { label: 'Building · step ' + (position + 1) + ' of ' + order.length, tone: 'busy' };
  if (retry) return { label: attention ? 'Needs attention' : 'Stopped', tone: 'warn' };
  return { label: adopted ? 'Ready to take over' : 'Not installed', tone: 'neutral' };
}

function failureText(failure: BuildFailure | undefined): string {
  if (!failure) return '';
  const suffix = failure.reason
    ? ': ' + failure.reason
    : failure.code !== undefined
      ? ' (exit ' + String(failure.code) + ')'
      : '';
  return 'Stopped while ' + (steps[failure.step] || 'building') + suffix + '.';
}

function stageList(job: BuilderJobView, current: string, position: number, retry: boolean): string {
  const completed = new Set(job.checkpoint?.completed || []);
  if (job.checkpoint) completed.add('source');
  const icons: Record<string, string> = { done: '✓', current: '●', stopped: '!', next: '○' };
  const stateOf = (key: string, index: number) => {
    if (completed.has(key) || (current && index < position)) return 'done';
    if (key !== current) return 'next';
    return retry ? 'stopped' : 'current';
  };
  return (
    '<details class="stage-list"><summary>Show all stages</summary><ol class="build-steps">' +
    order
      .map((key, index) => {
        const state = stateOf(key, index);
        return (
          '<li class="build-step build-step--' +
          state +
          '"><span aria-hidden="true">' +
          icons[state] +
          '</span> ' +
          escape(labels[key]) +
          (state === 'current' ? ' <em>in progress</em>' : '') +
          '</li>'
        );
      })
      .join('') +
    '</ol></details>'
  );
}

function progressBlock(
  service: ServiceContext,
  job: BuilderJobView,
  current: string,
  position: number,
  refresh: number
): string {
  const estimate = Number(service.env.BUILD_ESTIMATE_MINUTES) || 30;
  return (
    '<p>Step ' +
    String(position + 1) +
    ' of ' +
    String(order.length) +
    ': <strong>' +
    escape(labels[current] || 'Starting') +
    '</strong></p><progress class="build-progress" aria-label="Build progress" value="' +
    String(position + 1) +
    '" max="' +
    String(order.length) +
    '"></progress><p class="muted">' +
    (job.startedAt ? 'Started ' + time(job.startedAt) + '. ' : '') +
    'Usually takes about ' +
    String(estimate) +
    ' minutes. ' +
    (job.observedAt
      ? 'Last report from the build ' + time(job.observedAt, true) + ' &middot; '
      : '') +
    'updates every ' +
    String(refresh) +
    's.</p>'
  );
}

/** The deployed source, the update check and the service's own update. */
function versionPane(
  deployed: string | undefined,
  notice: string,
  busy: boolean,
  channel: UpdateChannel
): string {
  if (!deployed && !notice) return '';
  return (
    '<section class="svc-pane sam-glass sam-glass-rim"><div class="svc-pane-head"><h2>Version</h2></div>' +
    (deployed
      ? '<div class="svc-row"><div><p class="svc-row-label">Deployed source</p><p class="svc-mono">' +
        short(deployed) +
        '</p><p class="svc-meta">' +
        CHANNEL_NAMES[channel] +
        ' channel &middot; <a href="/?tab=settings">change</a></p></div>' +
        (busy
          ? ''
          : '<form method="post" action="/update-preview"><button class="svc-btn sam-raised">Check for an update</button></form>') +
        '</div>'
      : '') +
    notice +
    '</section>'
  );
}

function detailsPane(
  config: ServiceInstallationConfig,
  adopted: boolean,
  job: BuilderJobView
): string {
  const origins: Record<string, string> = {
    internal: 'The last build cloned it from the internal repo.',
    github: 'The last build cloned it from GitHub.',
  };
  const row = (label: string, value: string, mono = false) =>
    '<div class="svc-row"><p class="svc-row-label">' +
    label +
    '</p><p class="svc-row-value' +
    (mono ? ' svc-mono' : '') +
    '">' +
    value +
    '</p></div>';
  return (
    '<details class="svc-pane svc-pane--disclosure sam-glass sam-glass-rim"><summary>Installation details</summary>' +
    row(adopted ? 'Service owner' : 'Administrator', escape(config.ownerEmail)) +
    row(
      'Approved source',
      escape(config.sourceCommit) +
        (job.sourceOrigin
          ? '<br><span class="muted">' + origins[job.sourceOrigin] + '</span>'
          : ''),
      true
    ) +
    row('Account', escape(config.accountId), true) +
    row('Zone', escape(config.zoneName)) +
    (job.finishedAt ? row('Last build finished', escape(day(job.finishedAt))) : '') +
    '</details>'
  );
}

// The finished install: one action, the rest in the panes below.
function readyPane(config: ServiceInstallationConfig, adopted: boolean): string {
  const open =
    '<a class="sam-btn sam-btn--primary" href="https://app.' +
    escape(config.baseDomain) +
    '" rel="noreferrer">Open SAM →</a>';
  if (adopted)
    return (
      '<section class="svc-pane sam-glass sam-glass-rim deployment ready"><h2 class="ready-title">Takeover complete</h2><p class="ready-lede">This service now builds and updates the SAM that was already running here. Its data, keys and users are as they were. The settings it ran with were kept, except container limits and web app build settings that your old deployment set in GitHub: those are now SAM defaults.</p><p>' +
      open +
      '</p></section>'
    );
  return (
    '<section class="svc-pane sam-glass sam-glass-rim deployment ready"><div class="ready-orb" aria-hidden="true"><span class="ready-ring"></span><span class="ready-ring ready-ring--late"></span>' +
    '<i class="spark"></i>'.repeat(8) +
    '<span class="ready-check">✓</span></div><h2 class="ready-title">SAM is live</h2><p class="ready-lede">Built and running in your own Cloudflare account.</p><p>' +
    open +
    '</p><form method="post" action="/setup" class="ready-setup"><button class="sam-link-quiet">Finish setting up SAM →</button><span class="muted"> shows your setup token again.</span></form></section>'
  );
}

function idleText(retry: boolean, adopted: boolean): string {
  if (retry) return 'Your installation and what has been built so far are kept.';
  if (adopted)
    return 'Take over the SAM already running here: the build deploys the approved source over it. First it checks the database and resources of your SAM. If the database is newer than that source, or any resource would be created, replaced, deleted or reconfigured, it stops before changing your deployment. The deploy also applies settings the source needs: the upload rule on its storage bucket, and an AI Gateway if your account has none. Container limits and web app build settings that your old deployment set in GitHub are not carried over and return to SAM defaults. Workers Paid and usage charges apply.';
  return 'Build SAM in your account, then open your own instance. This creates databases, storage, application images and the DNS records you reviewed. Workers Paid and usage charges apply.';
}

// The first-install checkbox is pre-checked: the installer's own Review
// screen already presented and recorded the same "Workers Paid and usage
// charges apply" consent before this service could even be created. The
// owner can still untick it; /deploy keeps requiring confirmed==='yes'.
function actions(active: boolean, retry: boolean, adopted: boolean): string {
  if (active)
    return '<details class="secondary-actions"><summary>Stop this build</summary><p>Stopping keeps your installation and what has been built so far. You can start the build again.</p><form method="post" action="/cancel"><label><input name="confirmed" type="checkbox" value="yes" required> Stop the running build</label><button class="svc-btn svc-btn--danger sam-raised">Stop build</button></form></details>';
  if (retry)
    return '<form method="post" action="/resume"><button class="sam-btn sam-btn--primary">Retry deployment</button></form>';
  // A takeover is never pre-checked: the owner confirms it here, on purpose.
  if (adopted)
    return '<form method="post" action="/deploy"><label><input name="confirmed" type="checkbox" value="yes" required> Check and take over this existing installation.</label><button class="sam-btn sam-btn--primary">Take over SAM</button></form>';
  return '<form method="post" action="/deploy"><label><input name="confirmed" type="checkbox" value="yes" checked required> Build and deploy this approved installation.</label><button class="sam-btn sam-btn--primary">Install SAM</button></form>';
}
