// The installation service's owner dashboard under stress data: the real bundled service code
// (src/maintenance-service.generated.ts), its storage seeded with what a busy account produces.
// Every scenario is checked at 375, 320 and 1280 px in both themes, for page overflow and for
// content clipped inside a pane (rule 56), and screenshotted.
//
// Run alone: INSTALLER_AUDIT_DASHBOARD_ONLY=1 pnpm --filter @simple-agent-manager/installer test:browser
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Browser, expect, type Page } from '@playwright/test';

import { maintenanceServiceSource } from '../src/maintenance-service.generated';
import { digest } from '../src/security';

const output = '../../.codex/tmp/playwright-screenshots';
const ACCOUNT = 'a'.repeat(32);
const COMMIT = 'c'.repeat(40);
const LATER = 'd'.repeat(40);
const LONG_DOMAIN = 'a-really-quite-long-subdomain-label-for-testing.' + 'sam.example.com';
const HOSTILE = '<img src=x onerror=alert(1)>"\'&';

type Values = Map<string, unknown>;
type Job = Record<string, unknown>;

export interface World {
  values: Values;
  env: Record<string, unknown>;
  setJob(job: Job): void;
  target: string;
  close(): Promise<void>;
}

/** The real bundled service over HTTPS, claimed, with a stand-in builder. */
export async function serve(baseDomain = LONG_DOMAIN): Promise<World> {
  const temp = await mkdtemp(join(tmpdir(), 'sam-dashboard-audit-'));
  execFileSync(
    '/usr/bin/openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(temp, 'key.pem'),
      '-out',
      join(temp, 'cert.pem'),
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
    ],
    { stdio: 'ignore' }
  );
  const tls = {
    key: await readFile(join(temp, 'key.pem')),
    cert: await readFile(join(temp, 'cert.pem')),
  };
  const { MaintenanceCoordinator: Coordinator } = await import(
    'data:text/javascript;base64,' + Buffer.from(maintenanceServiceSource).toString('base64')
  );
  const values: Values = new Map();
  let alarm: number | null = null;
  const storage = {
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string, value: unknown) => {
      values.set(key, structuredClone(value));
    },
    delete: async (key: string) => values.delete(key),
    transaction: async (work: (s: unknown) => Promise<unknown>) => work(storage),
    getAlarm: async () => alarm,
    setAlarm: async (time: number) => {
      alarm = time;
    },
  };
  let job: Job = { status: 'idle' };
  const env: Record<string, unknown> = {
    INSTALLER_ORIGIN: 'https://install.example.com',
    OWNER_KEY_HASH: await digest('dashboard-key'),
    CLAIM_EXPIRES: String(Date.now() + 60000),
    CF_ACCOUNT_ID: ACCOUNT,
    BUILDER_CONTROL_SECRET: 'synthetic-builder-control',
    INSTALLATION_CONFIG: JSON.stringify({
      accountId: ACCOUNT,
      zoneId: 'b'.repeat(32),
      zoneName: 'example.com',
      baseDomain,
      ownerEmail: 'owner.with.a.long.mailbox.name@example.com',
      sourceCommit: COMMIT,
    }),
    BUILDER: {
      idFromName: () => 'installation',
      get: () => ({ fetch: async () => Response.json(job) }),
    },
  };
  const coordinator = new Coordinator({ storage }, env);
  let target = '';
  const server = createServer(tls, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    // A caller may name the origin the service is reached at (the docs images use a workers.dev one).
    const origin = (req.headers['x-sam-origin'] as string | undefined) ?? target;
    const response = await coordinator.fetch(
      new Request(origin + req.url, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
      })
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  target = 'https://127.0.0.1:' + (server.address() as { port: number }).port;
  const claim = await coordinator.fetch(
    new Request(target + '/claim', {
      method: 'POST',
      headers: { Origin: 'https://install.example.com' },
      body: new URLSearchParams({ key: 'dashboard-key' }),
    })
  );
  env.SESSION_COOKIE = claim.headers.get('Set-Cookie')!.split(';')[0];
  return {
    values,
    env,
    target,
    setJob: (next) => (job = next),
    close: async () => {
      server.close();
      await rm(temp, { recursive: true, force: true });
    },
  };
}

const minutesAgo = (n: number) => Date.now() - n * 60000;
const STAGES = [
  'preflight',
  'codex-source-build',
  'state',
  'infrastructure',
  'configure-services',
  'build',
  'migrations',
  'publish-agent-artifacts',
  'bootstrap-api-tail',
];

/** Hundreds of agent calls, long task names and a hostile label, as a busy staging service has. */
function busyAgents(values: Values, now = Date.now()) {
  const actions = ['deploy', 'push-token', 'job-status', 'sync', 'queue-reserve', 'queue-release'];
  values.set('agentAudit', [
    // The owner's own approval row, with long commits, leads the list.
    {
      at: now,
      actor: 'owner',
      action: 'history-replaced-approved',
      result: 'ok',
      status: 303,
      commit: 'e'.repeat(40),
      previousCommit: 'f'.repeat(40),
    },
    ...Array.from({ length: 239 }, (_, i) => ({
      at: now - i * 90000,
      action: actions[i % actions.length],
      result: i % 7 === 3 ? 'refused' : 'ok',
      status: i % 7 === 3 ? 409 : 200,
      ...(i % 7 === 3 ? { reason: 'INTERNAL_REPO_NOT_READY' } : {}),
      issuer: 'https://api.sammy.party/oidc',
      projectId: '01KHRJGANBBWGDY1NZ0KVF0D4J',
      userId: 'user-' + (i % 3) + '-with-a-long-identifier-that-wraps',
      taskId: '01MA3958041BRWPDJNXTH29FQV' + (i % 5),
      ...(i % 6 === 0 ? { commit: (i % 2 ? 'e' : 'f').repeat(40), jobId: 'f'.repeat(32) } : {}),
    })),
  ]);
  values.set('agentUnverified', { count: 1873, lastAt: now - 60000, lastReason: 'unknown-source' });
  values.set('agentTrust', {
    raw: JSON.stringify(
      {
        issuer: 'https://api.sammy.party/oidc',
        allowedSources: [{ projectId: '01KHRJGANBBWGDY1NZ0KVF0D4J' }],
      },
      null,
      2
    ),
    audience: 'https://elsewhere.example.workers.dev',
    savedAt: now,
  });
  const who = (i: number) => ({
    key: 'k' + i,
    projectId: '01KHRJGANBBWGDY1NZ0KVF0D4J',
    userId: 'user-' + i,
    taskId: 'task-' + i,
    label:
      i === 0
        ? HOSTILE +
          ' fix the login redirect for every installation that uses a custom domain and an unusually long label'
        : 'sam/' + 'branch-name-that-is-long-'.repeat(2) + i,
  });
  values.set('agentQueue', {
    holder: { ...who(0), acquiredAt: now - 600000, expiresAt: now + 1800000 },
    freeSince: 0,
    promisedUntil: 0,
    queue: Array.from({ length: 14 }, (_, i) => ({
      ...who(i + 1),
      reservedAt: now - i * 60000,
      expiresAt: now + 3600000,
    })),
  });
}

function manifest(extra: Record<string, unknown> = {}) {
  const config = JSON.parse(LONG_CONFIG());
  return { config, sourceMode: 'upstream', createdAt: Date.now(), ...extra };
}
function LONG_CONFIG() {
  return JSON.stringify({
    accountId: ACCOUNT,
    zoneId: 'b'.repeat(32),
    zoneName: 'example.com',
    baseDomain: LONG_DOMAIN,
    ownerEmail: 'owner.with.a.long.mailbox.name@example.com',
    sourceCommit: COMMIT,
  });
}
function requested(id: string, commit = COMMIT) {
  return { id, accepted: true, config: { sourceCommit: commit } };
}

interface Scenario {
  name: string;
  tab: 'overview' | 'source' | 'agents' | 'settings';
  seed(world: World): void;
  check?(page: Page): Promise<void>;
}

const SCENARIOS: Scenario[] = [
  {
    name: 'running',
    tab: 'overview',
    seed(w) {
      w.values.set(
        'installation',
        manifest({ lastSuccessfulCommit: COMMIT, requestedJob: requested('j1', LATER) })
      );
      w.setJob({
        jobId: 'j1',
        sourceCommit: LATER,
        status: 'running',
        startedAt: minutesAgo(12),
        observedAt: Date.now() - 4000,
        checkpoint: {
          schemaVersion: 1,
          fingerprint: 'x',
          status: 'running',
          completed: STAGES,
          activePhase: 'publish-application',
        },
      });
    },
    async check(page) {
      await expect(page.locator('[data-svc-status]')).toHaveText(/Building · step \d+ of \d+/);
      await expect(
        page.getByText(/Last report from the build \d{2}:\d{2}:\d{2} UTC/)
      ).toBeVisible();
      await expect(page.locator('.build-steps li').first()).toBeHidden();
    },
  },
  {
    name: 'failed',
    tab: 'overview',
    seed(w) {
      w.values.set(
        'installation',
        manifest({ lastSuccessfulCommit: COMMIT, requestedJob: requested('j2', LATER) })
      );
      w.setJob({
        jobId: 'j2',
        sourceCommit: LATER,
        status: 'failed',
        startedAt: minutesAgo(40),
        finishedAt: minutesAgo(3),
        checkpoint: {
          schemaVersion: 1,
          fingerprint: 'x',
          status: 'failed',
          completed: STAGES.slice(0, 5),
          activePhase: 'build',
        },
        failure: {
          step: 'bootstrap',
          code: 1,
          tail: Array.from(
            { length: 40 },
            (_, i) =>
              (i === 3 ? HOSTILE : '') +
              'error TS2304: Cannot find name ' +
              'x'.repeat(i * 9) +
              ' at packages/some/really/long/path/to/a/file-' +
              i +
              '.ts:' +
              i
          ),
        },
      });
    },
    async check(page) {
      await expect(page.locator('[data-svc-status]')).toHaveText('Needs attention');
      await expect(page.locator('[data-tab="overview"] .svc-dot')).toBeVisible();
      await page.locator('summary', { hasText: 'Technical details' }).click();
      await expect(page.getByText(HOSTILE).first()).toBeVisible();
      // Escaped: the hostile tail renders as text, never as an element.
      expect(await page.locator('.build-log img').count()).toBe(0);
    },
  },
  {
    name: 'live-self-update-failed',
    tab: 'overview',
    seed(w) {
      w.values.set(
        'installation',
        manifest({
          lastSuccessfulCommit: LATER,
          requestedJob: requested('j3', LATER),
          serviceUpdate: {
            jobId: 'j3',
            sourceCommit: LATER,
            status: 'failed',
            reason: 'Cloudflare refused the upload (400, code 10021)',
            attempts: 3,
            at: Date.now(),
          },
        })
      );
      w.setJob({
        jobId: 'j3',
        sourceCommit: LATER,
        status: 'completed',
        finishedAt: minutesAgo(30),
        sourceOrigin: 'internal',
      });
    },
    async check(page) {
      await expect(page.getByRole('heading', { name: 'SAM is live' })).toBeVisible();
      await expect(page.getByText('This service could not update itself')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Check for an update' })).toBeVisible();
      await expect(page.getByText('Daily channel')).toBeVisible();
    },
  },
  {
    name: 'repo-filling',
    tab: 'source',
    seed(w) {
      w.values.set('installation', manifest({ lastSuccessfulCommit: COMMIT }));
      w.values.set('internalRepo', {
        name: 'sam-maintenance-f527641966b5e77c-source-with-a-long-name',
        status: 'filling',
        checkedAt: Date.now(),
        fill: { done: 41234, total: 98765 },
        sync: {
          jobId: 's1',
          status: 'failed',
          trigger: 'fill',
          requestedAt: minutesAgo(30),
          finishedAt: minutesAgo(20),
          error: 'the internal repo refused a push',
        },
        nextSyncAt: Date.now() + 600000,
      });
    },
    async check(page) {
      await expect(page.getByText(/Filling internal repo: 41,234 of 98,765 commits/)).toBeVisible();
      await expect(page.locator('#svc-source progress')).toBeVisible();
    },
  },
  {
    name: 'repo-rewritten',
    tab: 'source',
    seed(w) {
      w.values.set('installation', manifest({ lastSuccessfulCommit: COMMIT }));
      w.values.set('internalRepo', {
        name: 'sam-maintenance-source',
        status: 'ready',
        checkedAt: Date.now(),
        refilling: 'upstream',
        fill: { done: 12, total: 4096 },
        lastSyncedAt: minutesAgo(600),
        lastSyncedCommit: COMMIT,
        mainRewritten: { detectedAt: minutesAgo(90), head: LATER },
        sync: {
          jobId: 's2',
          status: 'failed',
          trigger: 'repair',
          requestedAt: minutesAgo(30),
          finishedAt: minutesAgo(25),
          error: 'GitHub could not be read',
        },
      });
    },
    async check(page) {
      await expect(page.getByText('The internal main was rewritten.')).toBeVisible();
      await expect(page.locator('[data-tab="source"] .svc-dot')).toBeVisible();
    },
  },
  {
    name: 'repo-unavailable',
    tab: 'source',
    seed(w) {
      w.values.set('installation', manifest({ lastSuccessfulCommit: COMMIT }));
      w.values.set('internalRepo', {
        name: '',
        status: 'unavailable',
        reason: 'this service has no Cloudflare account access',
        checkedAt: Date.now(),
      });
    },
  },
  {
    name: 'agents-busy',
    tab: 'agents',
    seed(w) {
      w.values.set('installation', manifest({ lastSuccessfulCommit: COMMIT }));
      busyAgents(w.values);
    },
    async check(page) {
      // Bounded: eight calls in view, the rest folded away, and a hostile label escaped.
      await expect(
        page.locator('#svc-agents .svc-pane').nth(2).locator('> .svc-list > li')
      ).toHaveCount(8);
      await expect(page.getByText(/Show 42 older/)).toBeVisible();
      await expect(page.getByText(/Show 9 more waiting/)).toBeVisible();
      expect(await page.locator('#svc-agents img').count()).toBe(0);
      await expect(page.locator('[data-tab="agents"] .svc-dot')).toBeVisible();
    },
  },
  {
    name: 'settings-staging-on',
    tab: 'settings',
    seed(w) {
      w.values.set('installation', manifest({ lastSuccessfulCommit: COMMIT }));
      w.values.set('stagingMode', { enabled: true, changedAt: Date.now() });
      w.values.set(
        'stagingModeLog',
        Array.from({ length: 20 }, (_, i) => ({ at: minutesAgo(i * 300), enabled: i % 2 === 0 }))
      );
    },
    async check(page) {
      await expect(page.getByText('Staging mode is on.')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Turn staging mode off' })).toBeVisible();
      await expect(page.locator('.staging-mode .svc-list li').first()).toBeHidden();
    },
  },
  {
    name: 'settings-staging-off',
    tab: 'settings',
    seed(w) {
      w.values.set('installation', manifest({ lastSuccessfulCommit: COMMIT }));
      w.values.delete('stagingMode');
      w.values.delete('stagingModeLog');
    },
    async check(page) {
      await expect(page.getByRole('button', { name: 'Turn staging mode on' })).toBeDisabled();
      // No stored channel: Daily, the default.
      await expect(page.getByRole('radio', { name: /^Daily/ })).toBeChecked();
    },
  },
  {
    name: 'settings-channel-edge',
    tab: 'settings',
    seed(w) {
      w.values.set('installation', manifest({ lastSuccessfulCommit: COMMIT }));
      w.values.set('updateChannel', { channel: 'edge', changedAt: Date.now() });
    },
    async check(page) {
      await expect(page.getByRole('radio', { name: /^Edge/ })).toBeChecked();
      await expect(page.locator('.update-channel .svc-chip')).toHaveText('Edge');
      await expect(page.getByRole('button', { name: 'Save channel' })).toBeVisible();
      await expect(page.locator('#svc-overview')).toContainText('Edge channel');
    },
  },
  {
    name: 'not-installed',
    tab: 'overview',
    seed(w) {
      w.values.delete('installation');
      w.setJob({ status: 'idle' });
    },
    async check(page) {
      await expect(page.getByRole('button', { name: 'Install SAM', exact: true })).toBeEnabled();
    },
  },
];

const VIEWPORTS = [
  ['mobile', 375, 667],
  ['narrow', 320, 700],
  ['desktop', 1280, 800],
] as const;

/** Every element inside a pane stays inside it: the page-level check cannot see clipping. */
async function assertInsidePanes(page: Page, label: string) {
  const escaped = await page.evaluate(() => {
    const bad: string[] = [];
    document.querySelectorAll('.svc-pane:not([hidden]), .svc-head').forEach((pane) => {
      const box = pane.getBoundingClientRect();
      if (box.width === 0) return;
      pane
        .querySelectorAll('p, li, h1, h2, code, button, a, label, summary, pre, .svc-chip')
        .forEach((el) => {
          const r = el.getBoundingClientRect();
          if (r.width && (r.left < box.left - 1 || r.right > box.right + 1))
            bad.push(el.tagName + ':' + (el.textContent || '').slice(0, 40));
        });
    });
    return bad;
  });
  if (escaped.length)
    throw new Error(label + ' content outside its pane: ' + escaped.slice(0, 3).join(' | '));
  // Tabs never overlap, and no label is cut short (320 px is the tightest).
  const tabs = await page.evaluate(() =>
    [...document.querySelectorAll('.svc-tab')].map((tab) => {
      const r = tab.getBoundingClientRect();
      return { left: r.left, right: r.right, clipped: tab.scrollWidth > tab.clientWidth + 1 };
    })
  );
  tabs.forEach((tab, i) => {
    if (tab.clipped) throw new Error(label + ' tab label cut short');
    if (i && tab.left < tabs[i - 1]!.right - 1) throw new Error(label + ' tabs overlap');
  });
  const wide = await page.evaluate(() => {
    if (document.documentElement.scrollWidth <= innerWidth) return null;
    const offenders = [...document.querySelectorAll('body *')]
      .filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
      .map(
        (el) => el.tagName + '.' + el.className + ' ' + Math.round(el.getBoundingClientRect().right)
      );
    return offenders.slice(0, 8).join(' | ');
  });
  if (wide !== null) throw new Error(label + ' overflow: ' + wide);
}

export async function auditDashboard(browser: Browser): Promise<number> {
  const world = await serve();
  const context = await browser.newContext({ ignoreHTTPSErrors: true, reducedMotion: 'reduce' });
  const [name, value] = String(world.env.SESSION_COOKIE).split('=');
  await context.addCookies([
    {
      name: name!,
      value: value!,
      url: world.target,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  let screenshots = 0;
  try {
    for (const scenario of SCENARIOS) {
      scenario.seed(world);
      for (const theme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        for (const [device, width, height] of VIEWPORTS) {
          await page.setViewportSize({ width, height });
          await page.goto(world.target + '/?tab=' + scenario.tab);
          await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
          await expect(page.locator('#svc-' + scenario.tab + ' .svc-section')).toBeVisible();
          // The other sections load in the background; wait so their tab marks are settled.
          await expect(page.locator('.svc-panel[data-loaded]')).toHaveCount(4);
          await scenario.check?.(page);
          await page.evaluate(() => document.fonts.ready);
          const label = 'dashboard-' + scenario.name + '-' + device + '-' + theme;
          await assertInsidePanes(page, label);
          if (width <= 375) await assertMobileControls(page, label);
          await page.screenshot({ path: output + '/installer-' + label + '.png', fullPage: true });
          screenshots++;
        }
      }
    }
    screenshots += await auditBehaviour(page, world, errors);
    if (errors.length) throw new Error('Browser errors on the dashboard: ' + errors.join(' | '));
  } finally {
    await context.close();
    await world.close();
  }
  return screenshots;
}

/** What a person does with the page: keyboard focus across refreshes, tab switches, no JavaScript. */
async function auditBehaviour(page: Page, world: World, errors: string[]): Promise<number> {
  await page.setViewportSize({ width: 1280, height: 800 });
  // A running build refreshes its section; a focused control keeps focus through it.
  SCENARIOS[0]!.seed(world);
  world.env.PROGRESS_REFRESH_SECONDS = '5';
  await page.goto(world.target + '/?tab=overview');
  const stages = page.locator('#svc-overview summary', { hasText: 'Show all stages' });
  await stages.focus();
  await page.keyboard.press('Enter');
  await page.waitForResponse((r) => r.url() === world.target + '/sections/overview', {
    timeout: 15000,
  });
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Show all stages');
  await expect(page.locator('.build-steps li').first()).toBeVisible();
  delete world.env.PROGRESS_REFRESH_SECONDS;
  // Switching to a tab shows what is stored now, not what it loaded first.
  world.values.set('agentAudit', [
    {
      at: Date.now(),
      action: 'sync',
      result: 'ok',
      status: 202,
      issuer: 'i',
      projectId: 'P-fresh',
      userId: 'U',
    },
  ]);
  await page.locator('[data-tab="agents"]').click();
  await expect(page.locator('#svc-agents')).toContainText('project P-fresh');
  await expect(page).toHaveURL(/\?tab=agents$/);
  // A section that failed to load recovers on Try again, and refreshes on its interval after.
  world.env.PROGRESS_REFRESH_SECONDS = '5';
  SCENARIOS[0]!.seed(world);
  let failNext = true;
  await page.route(world.target + '/sections/overview', (route) =>
    failNext ? ((failNext = false), route.abort()) : route.continue()
  );
  const before = errors.length;
  await page.goto(world.target + '/?tab=overview');
  await page.getByRole('button', { name: 'Try again' }).click();
  // The one aborted request logs a load error; nothing else may.
  expect(errors.slice(before)).toEqual(['Failed to load resource: net::ERR_FAILED']);
  errors.length = before;
  await expect(page.locator('#svc-overview .svc-section')).toBeVisible();
  await page.waitForResponse((r) => r.url() === world.target + '/sections/overview', {
    timeout: 15000,
  });
  await page.unroute(world.target + '/sections/overview');
  delete world.env.PROGRESS_REFRESH_SECONDS;
  // Without JavaScript the tabs are links to whole pages.
  const context = await page
    .context()
    .browser()!
    .newContext({ ignoreHTTPSErrors: true, javaScriptEnabled: false });
  const [name, value] = String(world.env.SESSION_COOKIE).split('=');
  await context.addCookies([
    {
      name: name!,
      value: value!,
      url: world.target,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  const plain = await context.newPage();
  await plain.goto(world.target + '/');
  // Playwright's text locators skip <noscript>; the rendered text does not.
  expect(await plain.evaluate(() => document.body.innerText)).toContain(
    'Choose a tab above to open that section.'
  );
  await expect(plain.locator('.svc-pane--loading').first()).toBeHidden();
  await plain.locator('.svc-tab', { hasText: 'Agents' }).click();
  await expect(plain.getByRole('heading', { name: 'Agent access' })).toBeVisible();
  await plain.screenshot({
    path: output + '/installer-dashboard-no-javascript-desktop-dark.png',
    fullPage: true,
  });
  await context.close();
  return 1;
}

/** On phones the primary action spans its form, and inputs are large enough not to zoom. */
async function assertMobileControls(page: Page, label: string) {
  const problems = await page.evaluate(() => {
    const bad: string[] = [];
    document
      .querySelectorAll<HTMLElement>('.svc-panel:not([hidden]) form .sam-btn')
      .forEach((button) => {
        const form = button.closest('form')!.getBoundingClientRect();
        if (button.getBoundingClientRect().width < form.width - 1)
          bad.push('narrow ' + button.textContent);
      });
    document
      .querySelectorAll<HTMLElement>(
        '.svc-panel:not([hidden]) textarea, .svc-panel:not([hidden]) input[type="password"]'
      )
      .forEach((input) => {
        if (parseFloat(getComputedStyle(input).fontSize) < 16)
          bad.push('small input ' + input.getAttribute('name'));
      });
    return bad;
  });
  if (problems.length) throw new Error(label + ' mobile controls: ' + problems.join(', '));
}
