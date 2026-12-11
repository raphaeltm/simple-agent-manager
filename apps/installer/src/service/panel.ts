// The owner's installation controls: build status, stages, and the next action.
import { escape } from './html';
import { maintenanceManifest, maintenanceReconcile } from './jobs';
import { internalRepoSection, refreshInternalRepo } from './repo-sync';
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

export async function maintenanceDeploymentPanel(service: ServiceContext): Promise<string> {
  const manifest = await maintenanceManifest(service);
  if (!manifest) return '';
  // Reconciling also records a success and runs the service's own update (jobs.ts).
  const job = await maintenanceReconcile(service, manifest);
  const active = ACTIVE.includes(job.status),
    retry = RETRYABLE.includes(job.status);
  const config = manifest.config;
  const adopted = !!config.adoption;
  const notice = serviceUpdateNotice(manifest.serviceUpdate);
  const repo = internalRepoSection(await refreshInternalRepo(service));
  if (!active && !retry && manifest.lastSuccessfulCommit)
    return readyPanel(config, adopted, notice + repo + detailsBlock(config, adopted, job));
  const failure = retry ? failureText(job.failure) : '';
  const detail =
    failure ||
    (job.checkpoint?.activePhase
      ? phaseLabel(job.checkpoint.activePhase) || 'Working on your installation'
      : '');
  const idleStatus = adopted ? 'Ready to take over' : 'Ready to install';
  const status = job.status === 'idle' ? idleStatus : statusLabels[job.status] || 'Checking status';
  const current = job.checkpoint?.activePhase || (active || retry ? 'source' : '');
  const position = Math.max(0, order.indexOf(conditionalPhases[current]?.after ?? current));
  const attention = job.status === 'failed';
  const bodyText = active ? '' : idleText(retry, adopted);
  return (
    '<section class="deployment"><span class="badge">Your installation</span><h1>' +
    escape(config.baseDomain) +
    '</h1><div class="deployment-status' +
    (attention ? ' deployment-status--attention' : '') +
    '"><strong>' +
    (attention ? '⚠ ' : '') +
    escape(status) +
    '</strong>' +
    (detail && !active && job.status !== 'completed' ? '<p>' + escape(detail) + '</p>' : '') +
    (active ? progressBlock(service, job, current, position) : '') +
    (bodyText ? '<p>' + escape(bodyText) + '</p>' : '') +
    '</div>' +
    notice +
    (active || retry ? stageList(job, current, position, retry) : '') +
    actions(active, retry, adopted) +
    (retry && job.failure?.tail?.length
      ? '<details><summary>Technical details</summary><pre class="build-log">' +
        escape(job.failure.tail.join('\n')) +
        '</pre></details>'
      : '') +
    repo +
    detailsBlock(config, adopted, job) +
    '</section>'
  );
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
  position: number
): string {
  const refresh = Math.min(300, Math.max(5, Number(service.env.PROGRESS_REFRESH_SECONDS) || 15)),
    estimate = Number(service.env.BUILD_ESTIMATE_MINUTES) || 30,
    started = job.startedAt ? new Date(job.startedAt).toISOString().slice(11, 16) + ' UTC' : '';
  const lastChecked = new Date().toISOString().slice(11, 19) + ' UTC';
  return (
    '<p data-auto-refresh="' +
    String(refresh) +
    '">Step ' +
    String(position + 1) +
    ' of ' +
    String(order.length) +
    ': <strong>' +
    escape(labels[current] || 'Starting') +
    '</strong></p><progress class="build-progress" value="' +
    String(position + 1) +
    '" max="' +
    String(order.length) +
    '"></progress><p class="muted">' +
    (started ? 'Started ' + started + '. ' : '') +
    'Usually takes about ' +
    String(estimate) +
    ' minutes. Last checked ' +
    lastChecked +
    ' &middot; updates every ' +
    String(refresh) +
    's.</p>'
  );
}

function detailsBlock(
  config: ServiceInstallationConfig,
  adopted: boolean,
  job: BuilderJobView
): string {
  const origins: Record<string, string> = {
    internal: '<p>The last build cloned it from the internal repo.</p>',
    github: '<p>The last build cloned it from GitHub.</p>',
  };
  const origin = job.sourceOrigin ? origins[job.sourceOrigin] : '';
  return (
    '<details><summary>Installation details</summary><p>' +
    (adopted ? 'Service owner: ' : 'Administrator: ') +
    escape(config.ownerEmail) +
    '</p><p>Approved source</p><code>' +
    escape(config.sourceCommit) +
    '</code>' +
    origin +
    '<p>Account: ' +
    escape(config.accountId) +
    '<br>Zone: ' +
    escape(config.zoneName) +
    '</p></details>'
  );
}

// The finished install gets its own celebratory panel: one action, details tucked away.
function readyPanel(config: ServiceInstallationConfig, adopted: boolean, footer: string): string {
  const update =
    '<div class="quiet-actions"><form method="post" action="/update-preview"><button class="quiet">Check for an update</button></form></div>';
  if (adopted)
    return (
      '<section class="deployment ready"><p class="ready-kicker">' +
      escape(config.baseDomain) +
      '</p><h1 class="ready-title">Takeover complete</h1><p class="ready-lede">This service now builds and updates the SAM that was already running here. Its data, keys and users are as they were. The settings it ran with were kept, except container limits and web app build settings that your old deployment set in GitHub: those are now SAM defaults.</p><p><a class="primary-link" href="https://app.' +
      escape(config.baseDomain) +
      '" rel="noreferrer">Open SAM →</a></p>' +
      update +
      footer +
      '</section>'
    );
  return (
    '<section class="deployment ready"><div class="ready-orb" aria-hidden="true"><span class="ready-ring"></span><span class="ready-ring ready-ring--late"></span>' +
    '<i class="spark"></i>'.repeat(8) +
    '<span class="ready-check">✓</span></div><p class="ready-kicker">' +
    escape(config.baseDomain) +
    '</p><h1 class="ready-title">SAM is live</h1><p class="ready-lede">Built and running in your own Cloudflare account. One last step and it’s yours.</p><form method="post" action="/setup"><button>Finish setting up SAM →</button></form>' +
    update +
    footer +
    '</section>'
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
    return '<details class="secondary-actions"><summary>Stop this build</summary><p>Stopping keeps your installation and what has been built so far. You can start the build again.</p><form method="post" action="/cancel"><label><input name="confirmed" type="checkbox" value="yes" required> Stop the running build</label><button class="secondary">Stop build</button></form></details>';
  if (retry) return '<form method="post" action="/resume"><button>Retry deployment</button></form>';
  // A takeover is never pre-checked: the owner confirms it here, on purpose.
  if (adopted)
    return '<form method="post" action="/deploy"><label><input name="confirmed" type="checkbox" value="yes" required> Check and take over this existing installation.</label><button>Take over SAM</button></form>';
  return '<form method="post" action="/deploy"><label><input name="confirmed" type="checkbox" value="yes" checked required> Build and deploy this approved installation.</label><button>Install SAM</button></form>';
}
