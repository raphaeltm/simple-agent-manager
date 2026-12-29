/**
 * Visual audit of a person's own machines: the Nodes page, adding one, its page, removing it, and
 * the compute pool settings. The mocked server is stateful, so the page learns that a machine came
 * online the way it does in production: by asking again.
 */
import { createHash, createHmac, createPublicKey, verify } from 'node:crypto';

import { expect, type Page, type Route, test } from '@playwright/test';

import {
  assertNoClippedOverflow,
  assertNoOverflow,
  expectTheme,
  screenshot,
  seedTheme,
} from './audit-helpers';
import { makeNode, makeSession, NOW, setupApiMocks } from './nodes-usage-fixtures';

const LONG_NAME = 'the-old-workstation-under-the-desk-in-the-back-office-of-floor-3';
const LONG_PROJECT =
  'Customer portal rewrite with a very long project name that nobody shortened in time';
const COMMAND =
  '{ echo SAM_JOIN_CODE=smj_EXAMPLEexampleEXAMPLEexampleEXAMPLEexample; curl -fsSL https://api.sam.example.com/api/machines/install.sh; } | sudo sh';

const ownNode = (overrides: Record<string, unknown> = {}) =>
  makeNode({
    id: 'node-own',
    name: 'Office workstation',
    nodeClass: 'user-owned',
    cloudProvider: null,
    vmLocation: 'own-machine',
    providerInstanceType: null,
    providerInstanceVcpuCount: null,
    providerInstanceMemoryMb: null,
    providerInstanceDiskGb: null,
    providerInstancePriceDisplay: null,
    observedProviderInstanceVcpuCount: 12,
    observedProviderInstanceMemoryMb: 65536,
    observedProviderInstanceDiskGb: 931,
    ipAddress: null,
    ...overrides,
  });

const machine = (overrides: Record<string, unknown> = {}) => ({
  id: 'join-own',
  nodeId: 'node-own',
  name: 'Office workstation',
  poolScope: 'user',
  projectId: null,
  projectName: null,
  codeExpiresAt: null,
  status: 'running',
  healthStatus: 'healthy',
  lastHeartbeatAt: new Date(NOW - 20_000).toISOString(),
  agentVersion: 'v1',
  os: 'linux',
  arch: 'amd64',
  ...overrides,
});

const offline = {
  healthStatus: 'unhealthy',
  lastHeartbeatAt: new Date(NOW - 3 * 3_600_000).toISOString(),
};

const oldDocker = {
  tools: [{ id: 'docker', version: '27.3.1', latest: '29.1.2', old: true, canUpdate: true }],
};
const LOCK_CODE = '0123456789ABCDEF';
const lockSetupId = createHmac('sha256', LOCK_CODE).update('sam-machine-lock-id-v1').digest('hex');
/** What SAM shows of it. */
const lockSetupHash = createHash('sha256').update(lockSetupId).digest('hex');
const unlocked = { lock: { state: 'off', passkeys: [], nonce: null }, lockSetupHash: null };
const passkey = (id: string, name = 'My phone') => ({
  id,
  name,
  addedAt: new Date(NOW - 60_000).toISOString(),
});

/** A device with a fingerprint reader that always says yes, so that the real passkey code runs. */
async function addAuthenticator(page: Page): Promise<void> {
  const browser = await page.context().newCDPSession(page);
  await browser.send('WebAuthn.enable');
  await browser.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

const toolUpdate = (overrides: Record<string, unknown> = {}) => ({
  id: 'u-1',
  tool: 'docker',
  status: 'succeeded',
  fromVersion: '27.3.1',
  toVersion: null,
  problem: null,
  packages: [],
  requestedAt: new Date(NOW - 60_000).toISOString(),
  finishedAt: null,
  ...overrides,
});

interface Server {
  nodes: unknown[];
  sessions: unknown[];
  machines: unknown[];
  registrationEnabled: boolean;
  toolUpdates: Record<string, unknown>;
  poolProjects: { id: string; name: string }[];
  effectiveScope: string;
  createError?: string;
  codeSeconds?: number;
  /** The person used their second factor just now. */
  proved?: boolean;
  created: unknown[];
  changed: unknown[];
  removed: string[];
}

async function setup(page: Page, overrides: Partial<Server> = {}): Promise<Server> {
  const server: Server = {
    nodes: [],
    sessions: [makeSession({ nodeId: 'node-own', workspaceId: 'ws-1' })],
    machines: [],
    registrationEnabled: true,
    toolUpdates: { enabled: true, secondFactor: true, waitHours: 24, waitUntil: null },
    poolProjects: [
      { id: 'proj-web', name: 'Website' },
      { id: 'proj-long', name: LONG_PROJECT },
    ],
    effectiveScope: 'user',
    created: [],
    changed: [],
    removed: [],
    ...overrides,
  };
  await page.addInitScript(() => {
    window.localStorage.setItem('sam-onboarding-wizard-dismissed-user-1', 'true');
  });
  await setupApiMocks(page, { sessions: server.sessions });
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body });
  await page.route('**/api/nodes', (route) => json(route, server.nodes));
  await page.route('**/api/workspaces**', (route) => json(route, []));
  await page.route('**/api/nodes/node-own**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'DELETE') {
      server.removed.push(path);
      server.nodes = [];
      server.machines = [];
      return json(route, { success: true });
    }
    if (path.endsWith('/logs/stream')) return route.abort();
    if (path.endsWith('/logs')) return json(route, { entries: [], nextCursor: null });
    if (path.endsWith('/events')) return json(route, { events: [], nextCursor: null });
    if (path.endsWith('/system-info')) return json(route, { message: 'Unreachable' }, 502);
    return json(route, server.nodes[0]);
  });
  await page.route('**/api/capacity-pools/defaults', (route) =>
    json(route, {
      effective: null,
      defaults: [],
      policyMutationSupported: true,
      effectiveSummary: {
        scope: server.effectiveScope,
        state: 'configured-ready',
        strategy: 'pack',
        exhaustionPolicy: 'fail',
        availableCandidateCount: 1,
        nativeOfferings: [],
      },
    })
  );
  await page.route('**/api/two-factor/challenge', (route) =>
    json(route, { pending: false, methods: { totp: true, passkey: true, recoveryCode: true } })
  );
  await page.route('**/api/two-factor/verify/totp', (route) => {
    server.proved = true;
    return json(route, { success: true });
  });
  await page.route('**/api/machines**', (route) => {
    const method = route.request().method();
    if (method === 'PATCH') {
      server.changed.push(route.request().postDataJSON());
      return json(route, { success: true });
    }
    if (method === 'POST' && route.request().url().endsWith('/tool-updates')) {
      if (!server.proved) {
        const error = 'SECOND_FACTOR_STEP_UP_REQUIRED';
        return json(route, { error, message: 'Verify your second factor again' }, 403);
      }
      server.machines = [
        machine({ ...oldDocker, toolUpdate: toolUpdate({ status: 'requested' }) }),
      ];
      return json(route, { id: 'u-1' }, 202);
    }
    if (method === 'POST') {
      if (server.createError) {
        return json(route, { error: 'RATE_LIMITED', message: server.createError }, 429);
      }
      const body = route.request().postDataJSON() as { name: string };
      server.created.push(body);
      server.machines = [
        machine({ id: 'join-new', nodeId: null, name: body.name, status: null, ...offline }),
        ...server.machines,
      ];
      const expiresAt = new Date(Date.now() + (server.codeSeconds ?? 3600) * 1000).toISOString();
      return json(route, { id: 'join-new', code: 'x', expiresAt, command: COMMAND }, 201);
    }
    return json(route, {
      machines: server.machines,
      toolUpdates: server.toolUpdates,
      registrationEnabled: server.registrationEnabled,
      maxMachines: 5,
      poolProjects: server.poolProjects,
    });
  });
  return server;
}

async function check(page: Page, name: string) {
  await assertNoOverflow(page);
  await assertNoClippedOverflow(page);
  // The app shell scrolls inside the page, so show all of it before taking the picture.
  const original = page.viewportSize();
  const hidden = await page.evaluate(() => {
    const main = document.querySelector('#main-content');
    return main ? main.scrollHeight - main.clientHeight : 0;
  });
  if (original && hidden > 0) {
    await page.setViewportSize({ width: original.width, height: original.height + hidden });
  }
  await screenshot(page, `own-machines-${name}-${original?.width}`);
  if (original) await page.setViewportSize(original);
}

for (const viewport of [
  { name: 'mobile', width: 375, height: 667, isMobile: true },
  { name: 'desktop', width: 1280, height: 800, isMobile: false },
]) {
  test.describe(`Own machines, ${viewport.name}`, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: viewport.isMobile,
      hasTouch: viewport.isMobile,
    });

    test('adding one: form, command, online', async ({ page }) => {
      const server = await setup(page, { effectiveScope: 'installation' });
      await page.goto('/nodes');
      await page.getByRole('button', { name: 'Add a machine' }).click();
      await expect(
        page.getByText(/Today your chats run on this installation's cloud machines/)
      ).toBeVisible();
      await check(page, 'add-form');

      await page.getByLabel('Name').fill(LONG_NAME);
      await page.getByLabel('Use it for').selectOption('proj-long');
      await check(page, 'add-form-long');
      await page.getByRole('button', { name: 'Get the command' }).click();
      await expect(page.getByText('Waiting for your machine…')).toBeVisible();
      expect(server.created).toEqual([
        { name: LONG_NAME, pool: { scope: 'project', projectId: 'proj-long' } },
      ]);
      await check(page, 'add-command');

      const joined = { name: LONG_NAME, poolScope: 'project', projectName: LONG_PROJECT };
      server.machines = [machine({ id: 'join-new', ...joined })];
      server.nodes = [ownNode({ name: LONG_NAME })];
      await expect(page.getByRole('button', { name: 'Done' })).toBeVisible({ timeout: 12_000 });
      await expect(page.getByRole('article', { name: new RegExp(LONG_NAME) })).toBeVisible();
      await check(page, 'add-online');
    });

    test('adding one: joined but off', async ({ page }) => {
      const server = await setup(page);
      await page.goto('/nodes?add=machine');
      await page.getByLabel('Name').fill('Attic');
      await page.getByRole('button', { name: 'Get the command' }).click();
      await expect(page.getByText('Waiting for your machine…')).toBeVisible();
      server.machines = [machine({ id: 'join-new', name: 'Attic', ...offline })];
      await expect(page.getByText(/has joined but does not answer now/)).toBeVisible({
        timeout: 12_000,
      });
      await check(page, 'add-silent');
    });

    test('adding one: a command that ran out', async ({ page }) => {
      const server = await setup(page);
      server.codeSeconds = 1;
      await page.goto('/nodes?add=machine');
      await page.getByLabel('Name').fill('Attic');
      await page.getByRole('button', { name: 'Get the command' }).click();
      await expect(page.getByText('Waiting for your machine…')).toBeVisible();
      // The server stops listing a machine whose command ran out unused.
      server.machines = [];
      await expect(page.getByRole('button', { name: 'Get a new command' })).toBeVisible({
        timeout: 12_000,
      });
      await check(page, 'add-expired');
    });

    test('adding one: refused, at the limit, turned off', async ({ page }) => {
      const server = await setup(page, { createError: 'Too many attempts. Wait a minute.' });
      await page.goto('/nodes?add=machine');
      await page.getByLabel('Name').fill('Attic');
      await page.getByRole('button', { name: 'Get the command' }).click();
      await expect(page.getByText('Too many attempts. Wait a minute.')).toBeVisible();
      await check(page, 'add-refused');

      server.machines = Array.from({ length: 5 }, (_, i) =>
        machine({ id: `join-${i}`, nodeId: `node-${i}` })
      );
      await page.goto('/nodes?add=machine');
      await expect(page.getByText(/You have 5 of 5 machines/)).toBeVisible();
      await check(page, 'add-limit');

      server.registrationEnabled = false;
      await page.goto('/nodes?add=machine');
      await expect(page.getByText(/An admin has turned off/)).toBeVisible();
    });

    test('in the list beside cloud machines, online and offline', async ({ page }) => {
      await setup(page, {
        nodes: [
          ownNode(),
          ownNode({ id: 'node-off', name: LONG_NAME, ...offline }),
          makeNode({ id: 'node-1' }),
        ],
        machines: [
          machine(),
          machine({
            id: 'join-off',
            nodeId: 'node-off',
            name: LONG_NAME,
            poolScope: 'project',
            projectId: 'proj-long',
            projectName: LONG_PROJECT,
            ...offline,
          }),
        ],
      });
      await page.goto('/nodes');
      await expect(page.getByText('Offline')).toBeVisible();
      await expect(page.getByText('Online', { exact: true })).toBeVisible();
      await check(page, 'list');
    });

    for (const theme of ['dark', 'light'] as const) {
      test(`what its chats use: measured, partly and not yet (${theme})`, async ({ page }) => {
        await seedTheme(page, theme);
        const collectedAt = new Date(NOW - 20_000).toISOString();
        const chat = (nodeId: string, workspaceId: string, measured: boolean, title: string) =>
          makeSession({
            nodeId,
            workspaceId,
            title,
            chatSessionId: `chat-${workspaceId}`,
            ...(measured
              ? {}
              : { series: { start: [], cpuMillis: [], memoryBytes: [] }, historyEndsAt: null }),
          });
        const reports = (...workspaceIds: string[]) => ({
          lastMetrics: {
            cpuLoadAvg1: 2.1,
            memoryPercent: 34,
            diskPercent: 12,
            workspaceMemory: workspaceIds.map((workspaceId, i) => ({
              workspaceId,
              memoryUsageBytes: (i + 1) * 1024 ** 3,
              collectedAt,
            })),
          },
        });
        const names = { 'node-own': 'Mac mini', 'node-partly': 'Attic', 'node-new': LONG_NAME };
        await setup(page, {
          nodes: [
            ownNode({ name: 'Mac mini', ...reports('ws-1', 'ws-2') }),
            ownNode({ id: 'node-partly', name: 'Attic', ...reports('ws-3') }),
            ownNode({ id: 'node-new', name: LONG_NAME }),
          ],
          machines: Object.entries(names).map(([nodeId, name]) =>
            machine({ id: `join-${nodeId}`, nodeId, name })
          ),
          sessions: [
            chat('node-own', 'ws-1', true, 'Build the iPhone app'),
            chat('node-own', 'ws-2', true, LONG_PROJECT),
            chat('node-partly', 'ws-3', true, 'Fix the login page'),
            chat('node-partly', 'ws-4', false, 'Just started'),
            chat('node-new', 'ws-5', false, 'Just started too'),
          ],
        });
        await page.goto('/nodes');
        const card = (name: string) =>
          page.getByRole('article', { name: new RegExp(`^${name}`) }).getByTestId('machine-chart');
        await expect(card('Mac mini').getByText('memory 3.0 GB')).toBeVisible();
        await expect(card('Mac mini').getByText('· partial')).toHaveCount(0);
        await expect(card('Attic').getByText('memory 1.0 GB')).toBeVisible();
        await expect(card('Attic').getByText('· partial')).toHaveCount(2);
        await expect(card(LONG_NAME).getByText('memory: no reading yet')).toBeVisible();
        await expect(card(LONG_NAME).getByText('cpu: no reading yet')).toBeVisible();
        await check(page, `usage-${theme}`);
      });
    }

    const lastMetrics = {
      cpuLoadAvg1: 2.1,
      memoryPercent: 34,
      diskPercent: 61,
      keptChats: 12,
      keptBytes: 48 * 1024 ** 3,
    };

    test('light theme', async ({ page }) => {
      await seedTheme(page, 'light');
      await setup(page, {
        nodes: [ownNode({ lastMetrics }), ownNode({ id: 'node-off', name: 'Attic', ...offline })],
        machines: [
          machine(),
          machine({ id: 'join-off', nodeId: 'node-off', name: 'Attic', ...offline }),
        ],
      });
      await page.goto('/nodes?add=machine');
      await expect(page.getByRole('button', { name: 'Get the command' })).toBeVisible();
      await expect(page.getByText('Offline')).toBeVisible();
      await expectTheme(page, 'light');
      await check(page, 'light-list');
      await page.goto('/nodes/node-own');
      await expect(page.getByText('12 · 48 GB on disk')).toBeVisible();
      await check(page, 'light-page');
    });

    test('its page: rename or move, then remove', async ({ page }) => {
      const server = await setup(page, {
        nodes: [ownNode({ lastMetrics })],
        machines: [machine()],
      });
      await page.goto('/nodes/node-own');
      await expect(page.getByText('All your chats')).toBeVisible();
      await expect(page.getByText('12 · 48 GB on disk')).toBeVisible();
      await check(page, 'page');

      await page.getByRole('button', { name: 'Rename or move' }).click();
      await page.getByLabel('Use it for').selectOption('proj-web');
      await expect(page.getByText('Chats that are open on it keep running.')).toBeVisible();
      await check(page, 'edit');
      await page.getByRole('button', { name: 'Save' }).click();
      await expect(page.getByLabel('Use it for')).toBeHidden();
      expect(server.changed).toEqual([{ pool: { scope: 'project', projectId: 'proj-web' } }]);

      await page.getByRole('button', { name: 'Remove machine' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByText(/stay on the machine until you uninstall/)).toBeVisible();
      await check(page, 'remove');
      await dialog.getByRole('button', { name: 'Remove machine' }).click();
      await expect(page.getByText(/vm-agent machine uninstall/)).toBeVisible();
      expect(server.removed).toEqual(['/api/nodes/node-own']);
      await check(page, 'removed');
    });

    test('its tools: ask for an update and confirm it', async ({ page }) => {
      await setup(page, { nodes: [ownNode()], machines: [machine(oldDocker)] });
      await page.goto('/nodes/node-own');
      await expect(page.getByText('Version 29.1.2 is available.')).toBeVisible();
      await check(page, 'tools-old');
      await page.getByRole('button', { name: 'Update Docker' }).click();
      await expect(page.getByText('No chat is open on this machine now.')).toBeVisible();
      await check(page, 'tools-confirm');
      await page.getByRole('dialog').getByRole('button', { name: 'Update' }).click();
      await expect(page.getByText('Confirm it’s you')).toBeVisible();
      await check(page, 'tools-second-factor');
      await page.getByRole('dialog').getByRole('textbox').fill('123456');
      await page.keyboard.press('Enter');
      await expect(page.getByText(/Waiting for the machine to pick it up/)).toBeVisible();
    });

    test('its tools: follow an update', async ({ page }) => {
      const server = await setup(page, {
        nodes: [ownNode()],
        machines: [machine({ ...oldDocker, toolUpdate: toolUpdate({ status: 'requested' }) })],
      });
      await page.goto('/nodes/node-own');
      await expect(page.getByText(/Waiting for the machine to pick it up/)).toBeVisible();
      await check(page, 'tools-waiting');
      server.machines = [
        machine({
          tools: [{ id: 'docker', version: '29.1.2', latest: null, old: false, canUpdate: true }],
          toolUpdate: toolUpdate({ toVersion: '29.1.2' }),
        }),
      ];
      await expect(page.getByText(/Docker was updated from 27.3.1 to 29.1.2/)).toBeVisible({
        timeout: 10_000,
      });
      await check(page, 'tools-updated');
    });

    test('its lock: add a passkey, then update with it', async ({ page }) => {
      const server = await setup(page, {
        nodes: [ownNode()],
        machines: [machine({ ...oldDocker, ...unlocked })],
      });
      let sent: Record<string, string> = {};
      let asked: { signature?: Record<string, string> } = {};
      await page.route('**/api/machines/node-own/lock-setup/answer', (route) => {
        sent = route.request().postDataJSON() as Record<string, string>;
        return route.fulfill({ json: { success: true } });
      });
      await addAuthenticator(page);
      await page.goto('/nodes/node-own');
      await expect(page.getByText('Machine lock')).toBeVisible();
      await page.getByRole('button', { name: 'Add a passkey' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Code from the machine').fill('0123-4567-89ab-cdef');
      await dialog.getByLabel(/^Name of the passkey/).fill('My phone');
      server.machines = [machine({ ...oldDocker, ...unlocked, lockSetupHash })];
      await dialog.getByRole('button', { name: 'Create passkey' }).click();
      await expect(dialog.getByText(/The machine is checking the passkey/)).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
      expect(sent).toMatchObject({ setupId: lockSetupId, name: 'My phone' });

      const lock = { state: 'on', passkeys: [passkey(sent.passkeyId!)], nonce: 'nonce-1' };
      server.machines = [machine({ ...oldDocker, lock, lockSetupHash: null })];
      await expect(dialog.getByText(/Done/)).toBeVisible({ timeout: 10_000 });
      await dialog.getByRole('button', { name: 'Close' }).click();

      page.on('request', (request) => {
        if (request.method() === 'POST' && request.url().endsWith('/node-own/tool-updates')) {
          asked = request.postDataJSON() as typeof asked;
        }
      });
      await page.getByRole('button', { name: 'Update Docker' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Update' }).click();
      await page.getByRole('dialog').getByRole('textbox').fill('123456');
      await page.keyboard.press('Enter');
      await expect(page.getByText(/Waiting for the machine to pick it up/)).toBeVisible();

      // What the machine checks (`openLock` in packages/vm-agent/internal/machine/lock.go).
      const bytes = (part: string) => Buffer.from(asked.signature![part]!, 'base64url');
      const clientData = JSON.parse(bytes('clientData').toString()) as Record<string, string>;
      expect(Buffer.from(clientData.challenge!, 'base64url').toString()).toBe(
        'sam-machine-update-v1\nnode-own\ndocker\nnonce-1'
      );
      const signed = Buffer.concat([
        bytes('authenticatorData'),
        createHash('sha256').update(bytes('clientData')).digest(),
      ]);
      const key = createPublicKey({
        key: Buffer.from(sent.publicKey!, 'base64url'),
        format: 'der',
        type: 'spki',
      });
      expect(verify('sha256', signed, key, bytes('signature'))).toBe(true);
    });

    for (const theme of ['dark', 'light'] as const) {
      test(`its lock: how it looks (${theme})`, async ({ page }) => {
        await seedTheme(page, theme);
        const server = await setup(page, {
          nodes: [ownNode({ name: LONG_NAME })],
          machines: [machine({ ...oldDocker, ...unlocked, name: LONG_NAME })],
        });
        await page.goto('/nodes/node-own');
        await expect(page.getByText('Machine lock')).toBeVisible();
        await expectTheme(page, theme);
        await check(page, `lock-off-${theme}`);
        await page.getByRole('button', { name: 'Add a passkey' }).click();
        const dialog = page.getByRole('dialog');
        await dialog.getByLabel('Code from the machine').fill('0123-4567-89AB-CDEF');
        await dialog.getByRole('button', { name: 'Create passkey' }).click();
        await expect(dialog.getByText(/not waiting for a passkey/)).toBeVisible();
        await check(page, `lock-add-${theme}`);
        await page.keyboard.press('Escape');

        const passkeys = Array.from({ length: 5 }, (_, i) =>
          passkey(`key-${i}`, i === 0 ? 'x'.repeat(64) : `Security key ${i}`)
        );
        server.machines = [
          machine({ ...oldDocker, lock: { state: 'on', passkeys, nonce: 'nonce-1' } }),
        ];
        await page.reload();
        await expect(page.getByText(/“Security key 4”/)).toBeVisible();
        await expect(page.getByRole('button', { name: /passkey/ })).toHaveCount(0);
        await page.getByText('Lost a passkey?').click();
        await check(page, `lock-on-${theme}`);
      });
    }

    test('its lock: broken', async ({ page }) => {
      await setup(page, {
        nodes: [ownNode()],
        machines: [machine({ ...oldDocker, lock: { state: 'broken', passkeys: [], nonce: null } })],
      });
      await page.goto('/nodes/node-own');
      await expect(page.getByText(/vm-agent machine unlock/)).toBeVisible();
      await check(page, 'lock-broken');
    });

    for (const theme of ['dark', 'light'] as const) {
      test(`its tools: refused, by hand, offline (${theme})`, async ({ page }) => {
        await seedTheme(page, theme);
        const server = await setup(page, {
          nodes: [ownNode({ name: LONG_NAME })],
          machines: [
            machine({
              ...oldDocker,
              name: LONG_NAME,
              toolUpdate: toolUpdate({
                status: 'failed',
                problem: 'other_packages',
                packages: Array.from(
                  { length: 10 },
                  (_, i) => `linux-modules-extra-6.17.0-${i}-generic`
                ),
              }),
            }),
          ],
        });
        await page.goto('/nodes/node-own');
        await expect(page.getByText(/linux-modules-extra-6.17.0-9-generic/)).toBeVisible();
        await expectTheme(page, theme);
        await check(page, `tools-refused-${theme}`);

        const long = { version: '28.5.1+dfsg-0ubuntu2~26.04.1-very-long', latest: null };
        server.nodes = [ownNode({ name: LONG_NAME, ...offline })];
        server.machines = [
          machine({
            ...offline,
            tools: [
              { id: 'docker', ...long, old: true, canUpdate: true },
              { id: 'macos', version: '14.8.1', latest: null, old: true, canUpdate: false },
              { id: 'xcode', version: '26.5', latest: null, old: false, canUpdate: false },
              { id: 'docker-by-hand', ...long, old: false, canUpdate: false },
            ],
          }),
        ];
        await page.reload();
        await expect(page.getByRole('button', { name: 'Machine is offline' })).toBeDisabled();
        await page.getByText('How to update macOS').click();
        await expect(page.getByText(/On this Mac, open System Settings/)).toBeVisible();
        await check(page, `tools-by-hand-${theme}`);
      });
    }

    test('its tools: without a second factor, and with a new one', async ({ page }) => {
      const server = await setup(page, {
        nodes: [ownNode()],
        machines: [machine(oldDocker)],
        toolUpdates: { enabled: true, secondFactor: false, waitHours: 24, waitUntil: null },
      });
      await page.goto('/nodes/node-own');
      await expect(page.getByRole('link', { name: 'Set it up' })).toBeVisible();
      await check(page, 'tools-no-second-factor');
      server.toolUpdates = {
        enabled: true,
        secondFactor: true,
        waitHours: 24,
        waitUntil: '2026-12-29T10:30:00.000Z',
      };
      await page.reload();
      await expect(page.getByText(/changed a short time ago/)).toBeVisible();
      await expect(page.getByRole('button', { name: 'Update Docker' })).toHaveCount(0);
      await check(page, 'tools-new-second-factor');
    });

    for (const theme of ['dark', 'light'] as const) {
      // Four tests: all pictures of one theme in one test take longer than the time limit in CI.
      const docker = (state: string, more: Record<string, unknown> = {}) =>
        machine({
          os: 'darwin',
          name: LONG_NAME,
          ...unlocked,
          tools: [
            {
              id: 'docker',
              version: 'unknown',
              latest: null,
              old: false,
              canUpdate: false,
              switch: state,
            },
          ],
          ...more,
        });
      const began = toolUpdate({ tool: 'docker-on', status: 'running', fromVersion: null });
      const dockerNodes = () => [ownNode({ name: LONG_NAME, os: 'darwin' })];

      test(`the Docker of a Mac: off, and what on means (${theme})`, async ({ page }) => {
        await seedTheme(page, theme);
        await setup(page, { nodes: dockerNodes(), machines: [docker('off')] });
        await page.goto('/nodes/node-own');
        const turnOn = page.getByRole('button', { name: 'Turn on Docker' });
        await expect(turnOn).toBeVisible();
        await expectTheme(page, theme);
        await check(page, `docker-off-${theme}`);
        await turnOn.click();
        await expect(page.getByText(/less separate from each other/)).toBeVisible();
        await check(page, `docker-explained-${theme}`);
      });

      test(`the Docker of a Mac: turning on, then on (${theme})`, async ({ page }) => {
        await seedTheme(page, theme);
        const server = await setup(page, {
          nodes: dockerNodes(),
          machines: [docker('off', { toolUpdate: began })],
        });
        await page.goto('/nodes/node-own');
        await expect(page.getByRole('button', { name: 'Turning on…' })).toBeDisabled();
        await expectTheme(page, theme);
        await check(page, `docker-turning-on-${theme}`);
        server.machines = [docker('on', { toolUpdate: { ...began, status: 'succeeded' } })];
        await expect(page.getByText(/^Docker is on\./)).toBeVisible({ timeout: 10_000 });
      });

      test(`the Docker of a Mac: on, and what off means (${theme})`, async ({ page }) => {
        await seedTheme(page, theme);
        const done = { ...began, status: 'succeeded' };
        await setup(page, {
          nodes: dockerNodes(),
          machines: [docker('on', { toolUpdate: done })],
        });
        await page.goto('/nodes/node-own');
        await expect(page.getByText(/^Docker is on\./)).toBeVisible();
        await expectTheme(page, theme);
        await page.getByText(/Change its size/).click();
        await expect(page.getByText(/--memory 6 --cpus 4/)).toBeVisible();
        await check(page, `docker-on-${theme}`);
        await page.getByRole('button', { name: 'Turn off Docker' }).click();
        await expect(page.getByRole('dialog').getByText(/deletes all containers/)).toBeVisible();
        await check(page, `docker-off-explained-${theme}`);
      });

      test(`the Docker of a Mac: it did not start, and no second factor (${theme})`, async ({
        page,
      }) => {
        await seedTheme(page, theme);
        const refused = { ...began, status: 'failed', problem: 'not_started' };
        await setup(page, {
          nodes: dockerNodes(),
          machines: [docker('off', { toolUpdate: refused })],
          toolUpdates: { enabled: true, secondFactor: false, waitHours: 24, waitUntil: null },
        });
        await page.goto('/nodes/node-own');
        await expect(page.getByText(/Docker did not start on the Mac/)).toBeVisible();
        await expect(page.getByRole('link', { name: 'Set it up' })).toBeVisible();
        await expectTheme(page, theme);
        await check(page, `docker-refused-${theme}`);
      });

      test(`Mac updates: versions, owner steps and unknown states (${theme})`, async ({ page }) => {
        const logStreams: string[] = [];
        page.on('websocket', (socket) => {
          if (new URL(socket.url()).pathname.endsWith('/logs/stream'))
            logStreams.push(socket.url());
        });
        await seedTheme(page, theme);
        const server = await setup(page, {
          nodes: [ownNode({ name: 'Mac-' + 'long-name'.repeat(28), os: 'darwin' })],
          machines: [
            machine({
              os: 'darwin',
              tools: [
                {
                  id: 'macos',
                  version: '26.7.4',
                  latest: null,
                  old: false,
                  canUpdate: false,
                  checkStatus: 'available',
                  fileVault: 'on',
                  osUpdates: [
                    { version: '27.3', restartRequired: true, sizeKB: 9000000 },
                    { version: '26.7.5' },
                  ],
                },
                {
                  id: 'xcode',
                  version: '26.5',
                  latest: '27.3',
                  minimumOS: '26.6',
                  old: false,
                  canUpdate: false,
                  checkStatus: 'available',
                  selection: 'xcode',
                },
              ],
            }),
          ],
        });
        const mutations: string[] = [];
        page.on('request', (request) => {
          if (request.url().includes('/api/machines') && request.method() === 'POST')
            mutations.push(request.url());
        });
        await page.goto('/nodes/node-own');
        await expect(page.getByText(/macOS 27.3 — major upgrade/)).toBeVisible();
        await expect(page.getByText(/macOS 26.7.5 — update/)).toBeVisible();
        await expect(page.getByText(/Apple publishes Xcode 27.3/)).toBeVisible();
        await expect(page.getByText('Docker info unavailable.')).toHaveCount(0);
        await expect(page.getByText('Logs', { exact: true })).toHaveCount(0);
        await expect(
          page.getByRole('button', { name: /Update macOS|Update Xcode|Update Docker/ })
        ).toHaveCount(0);
        await expectTheme(page, theme);
        await check(page, `mac-update-targets-${theme}`);
        await page.getByText('How to update macOS').click();
        await expect(page.getByText(/A restart interrupts every chat/)).toBeVisible();
        await expect(
          page.getByRole('link', { name: 'Apple’s macOS update instructions' })
        ).toHaveAttribute('href', 'https://support.apple.com/108382');
        await page.getByText('How to update Xcode').click();
        await expect(page.getByText(/download a separate version/)).toBeVisible();
        await expect(page.getByText(/Full Xcode includes Apple’s iOS SDK/)).toBeVisible();
        await expect(page.getByRole('link', { name: 'Xcode compatibility' })).toHaveAttribute(
          'href',
          'https://developer.apple.com/support/xcode/'
        );
        await check(page, `mac-update-steps-${theme}`);
        expect(mutations).toEqual([]);
        expect(logStreams).toEqual([]);

        server.machines = [
          machine({
            os: 'darwin',
            ...offline,
            tools: [
              {
                id: 'macos',
                version: '26.7.4',
                latest: null,
                old: false,
                canUpdate: false,
                checkStatus: 'failed',
                fileVault: 'unknown',
              },
              {
                id: 'xcode',
                version: 'unknown',
                latest: null,
                old: false,
                canUpdate: false,
                checkStatus: 'failed',
                selection: 'command_line_tools',
              },
            ],
          }),
        ];
        await page.reload();
        await expect(page.getByText(/Could not check macOS updates/)).toBeVisible();
        await expect(page.getByText(/Only Command Line Tools are selected/)).toBeVisible();
        await expect(page.getByText(/Could not check Apple’s Xcode release/)).toBeVisible();
        await expect(page.getByText(/Apple found no macOS update/)).toHaveCount(0);
        await check(page, `mac-update-unknown-${theme}`);
      });
    }

    test('in the compute pool settings', async ({ page }) => {
      const server = await setup(page, {
        machines: [
          machine(),
          machine({ id: 'join-off', nodeId: 'node-off', name: LONG_NAME, ...offline }),
        ],
      });
      const pool = {
        id: 'pool-user',
        scope: 'user',
        ownerUserId: 'user-1',
        ownerProjectId: null,
        name: 'Default',
        isDefault: true,
        revision: 1,
        status: 'active',
        strategy: 'balanced',
        exhaustionPolicy: 'queue',
      };
      const summary = {
        pool,
        sources: [],
        candidates: [],
        activeCandidateCount: 0,
        effectiveState: 'configured-empty',
      };
      await page.unroute('**/api/capacity-pools/defaults');
      await page.route('**/api/capacity-pools/defaults', (route) =>
        route.fulfill({
          json: {
            effective: summary,
            effectiveScope: 'user',
            defaults: [{ scope: 'user', visibility: 'visible', summary }],
            precedence: ['project', 'user', 'installation'],
            reconciledScopes: [],
            policyMutationSupported: true,
          },
        })
      );
      for (const list of ['credentials', 'configurations', 'attachments']) {
        await page.route(`**/api/cc/${list}`, (route) => route.fulfill({ json: { [list]: [] } }));
      }
      await page.route('**/api/credentials/resolution-status**', (route) =>
        route.fulfill({ json: { consumers: [] } })
      );
      await page.goto('/settings/infrastructure');
      const section = page.getByRole('region', { name: 'Your own machines' });
      await expect(section.getByRole('link', { name: /Office workstation/ })).toBeVisible();
      await expect(page.getByText(/Work runs on your own machines\./)).toBeVisible();
      await section.scrollIntoViewIfNeeded();
      await check(page, 'pool');
      expect(server.created).toEqual([]);

      // An admin can allow far more than the usual five.
      server.machines = Array.from({ length: 32 }, (_, i) =>
        machine({
          id: `join-${i}`,
          nodeId: `node-${i}`,
          name: i % 3 ? `Rack ${i}` : `${LONG_NAME}-${i}`,
          ...(i % 4 === 1 ? offline : {}),
          ...(i % 8 === 2 ? { status: 'error' } : {}),
        })
      );
      await page.reload();
      await expect(section.getByRole('link', { name: /Rack 31/ })).toBeVisible();
      await check(page, 'pool-many');
    });
  });
}
