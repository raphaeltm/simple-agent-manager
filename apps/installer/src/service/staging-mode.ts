// Staging mode: an owner-only policy setting of this installation service.
//
// Off (the default): production behaviour. Agent deploys need a commit on GitHub main, forward of
// the deployed one, and the owner updates to the latest release.
// On: an agent deploy may build any commit the internal repo holds, `agent/*` branches and older
// commits included, and a takeover accepts a database ahead of the code
// (scripts/deploy/installer-engine-adoption.ts, refuseRollback). Every deploy rolls new container
// images out in one step instead of two (scripts/deploy/installer-engine-deploy.ts), and may keep an
// image for a day after its full build although its outside packages moved
// (scripts/deploy/container-image-staging.ts). Destructive-SQL migration gates still run: they are
// part of deploying, not of this policy. The service adds no checks either way.
//
// Written only by the owner route `/staging-mode` (coordinator.ts), behind the recovery-credential
// session and the same-origin check. No agent route writes it; agent answers report it as `mode`.
// Every change is kept in a bounded change log shown on the page.
import { escape } from './html';
import { chip } from './section';
import type { ServiceContext } from './types';

const KEY = 'stagingMode';
const LOG_KEY = 'stagingModeLog';
/** Changes the page keeps and shows; a change is one small object. */
export const STAGING_MODE_LOG_ENTRIES = 20;

export type ServiceMode = 'staging' | 'production';
interface StoredStagingMode {
  enabled: boolean;
  changedAt: number;
}
export interface StagingModeChange {
  at: number;
  enabled: boolean;
}

/** Whether staging mode is on. Anything but an explicit stored `true` is off. */
export async function stagingModeOn(service: ServiceContext): Promise<boolean> {
  const stored = await service.state.storage.get<StoredStagingMode>(KEY);
  return stored?.enabled === true;
}

export async function serviceMode(service: ServiceContext): Promise<ServiceMode> {
  return (await stagingModeOn(service)) ? 'staging' : 'production';
}

/** Sets the mode (owner route only). A change to the same value records nothing. */
export async function saveStagingMode(service: ServiceContext, enabled: boolean): Promise<void> {
  if ((await stagingModeOn(service)) === enabled) return;
  const at = Date.now();
  await service.state.storage.put(KEY, { enabled, changedAt: at } satisfies StoredStagingMode);
  const log = (await service.state.storage.get<StagingModeChange[]>(LOG_KEY)) ?? [];
  await service.state.storage.put(
    LOG_KEY,
    [{ at, enabled }, ...log].slice(0, STAGING_MODE_LOG_ENTRIES)
  );
  console.log('Staging mode changed by the owner', { enabled });
}

const when = (time: number) => new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

/** A banner for the top of the owner page while staging mode is on, else empty. */
export async function stagingModeBanner(service: ServiceContext): Promise<string> {
  return (await stagingModeOn(service))
    ? '<p class="svc-notice svc-notice--warn svc-banner staging-mode-banner" role="status"><strong>Staging mode is on.</strong> Trusted agents may deploy any commit in the internal repo without your approval, with this installation&#39;s Cloudflare credentials.</p>'
    : '';
}

/** The owner's staging mode control (the Settings section). */
export async function stagingModeSection(service: ServiceContext): Promise<string> {
  const on = await stagingModeOn(service);
  const log = (await service.state.storage.get<StagingModeChange[]>(LOG_KEY)) ?? [];
  const changes = log.length
    ? '<details class="svc-more"><summary>Change history (' +
      String(log.length) +
      ')</summary><ul class="svc-list">' +
      log
        .map(
          (change) =>
            '<li><p>Turned ' +
            (change.enabled ? 'on' : 'off') +
            ' <span class="svc-meta">' +
            escape(when(change.at)) +
            '</span></p></li>'
        )
        .join('') +
      '</ul></details>'
    : '';
  return (
    '<section class="svc-pane sam-glass sam-glass-rim staging-mode"><div class="svc-pane-head"><h2>Staging mode</h2>' +
    chip(on ? 'On' : 'Off', on ? 'warn' : 'neutral') +
    '</div>' +
    (on
      ? '<p>Agent deploys may build any commit in the internal repo, in any order, and a database ahead of the code is accepted. New container images replace the running ones in one step. Migration safety checks still run.</p>'
      : '<p>Agent deploys need a commit on GitHub main that is newer than the deployed one.</p>') +
    '<form method="post" action="/staging-mode"><input type="hidden" name="mode" value="' +
    (on ? 'off' : 'on') +
    '">' +
    (on
      ? ''
      : '<label><input type="checkbox" name="understood" value="yes" required> Trusted agents may then deploy code they wrote with this installation&#39;s Cloudflare credentials. Use it for test installations only.</label>') +
    '<button class="svc-btn sam-raised">' +
    (on ? 'Turn staging mode off' : 'Turn staging mode on') +
    '</button></form>' +
    changes +
    '</section>'
  );
}
