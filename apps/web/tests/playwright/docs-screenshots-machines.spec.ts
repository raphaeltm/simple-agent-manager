/**
 * Documentation screenshots for the "Your Own Machines" guide
 * (apps/www/src/content/docs/docs/guides/own-machines.md): adding a machine, the command to run on
 * it, and the tools a Mac reports.
 *
 * Drives the REAL Nodes page against a small stateful mock server. Stress cases (long names,
 * offline machines, refusals) live in `own-machines-audit.spec.ts`; the data here is a small,
 * ordinary set on purpose.
 *
 * Write the committed images with:
 *   DOCS_SHOTS=1 npx playwright test docs-screenshots-machines --project="Desktop (1280x800)"
 */
import { expect, type Page, test } from '@playwright/test';

import { assertNoOverflow, makeMockUser, seedTheme } from './audit-helpers';
import { docsShot, opaqueBackdrop } from './docs-shot';
import { machine, ownNode, setup } from './own-machines-fixtures';

const USER = makeMockUser({
  email: 'dana@example.com',
  name: 'Dana Reyes',
  sessionId: 'session-docs-machines',
  userId: 'user-1',
});

const MAC_TOOLS = [
  {
    id: 'docker',
    version: 'unknown',
    latest: null,
    old: false,
    canUpdate: false,
    switch: 'off',
  },
  {
    id: 'macos',
    version: '26.7.4',
    latest: null,
    old: false,
    canUpdate: false,
    checkStatus: 'available',
    fileVault: 'off',
    osUpdates: [{ version: '26.7.5', restartRequired: true, sizeKB: 1_900_000 }],
  },
  {
    id: 'xcode',
    version: '27.2',
    latest: '27.3',
    minimumOS: '26.6',
    old: false,
    canUpdate: false,
    checkStatus: 'available',
    selection: 'xcode',
  },
];

function start(page: Page, overrides: Parameters<typeof setup>[1] = {}) {
  return setup(page, {
    user: USER,
    sessions: [],
    poolProjects: [{ id: 'proj-app', name: 'Payments iOS app' }],
    ...overrides,
  });
}

test.beforeEach(async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) < 500, 'desktop captures');
  await seedTheme(page, 'dark');
});

test('docs: add a machine, then the command to run on it', async ({ page }) => {
  // The default lifetime of a join code, as the guide says.
  const server = await start(page, { codeSeconds: 15 * 60 });
  await page.goto('/nodes?add=machine');
  const form = page.getByRole('region', { name: 'Add a machine of your own' });
  await form.getByLabel('Name').fill('Mac mini');
  await expect(form.getByRole('button', { name: 'Get the command' })).toBeEnabled();
  await assertNoOverflow(page);
  await docsShot(page, 'own-machine-add', form);

  await form.getByRole('button', { name: 'Get the command' }).click();
  const steps = page.getByRole('region', { name: 'Add Mac mini' });
  await expect(steps.getByText('Waiting for your machine…')).toBeVisible();
  expect(server.created).toEqual([{ name: 'Mac mini', pool: { scope: 'user' } }]);
  await page.mouse.move(2, 2);
  await docsShot(page, 'own-machine-command', steps);
});

test('docs: what a Mac reports under Your tools', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  await start(page, {
    nodes: [ownNode({ name: 'Mac mini', os: 'darwin' })],
    machines: [machine({ name: 'Mac mini', os: 'darwin', tools: MAC_TOOLS })],
  });
  await page.goto('/nodes/node-own');
  // The section around the group: it carries the heading.
  const tools = page
    .locator('section, div')
    .filter({ has: page.getByRole('group', { name: 'Your tools' }) })
    .filter({ hasText: 'Programs of yours on this machine that chats depend on' })
    .last();
  await expect(tools.getByText(/macOS 26.7.5 — update/)).toBeVisible();
  await expect(tools.getByText(/Apple publishes Xcode 27.3/)).toBeVisible();
  await assertNoOverflow(page);
  await docsShot(page, 'own-machine-tools-mac', tools);

  await tools.getByRole('button', { name: 'Turn on Docker' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/less separate from each other/)).toBeVisible();
  await opaqueBackdrop(page, 'dark');
  // The dialog itself fills the window; the panel is what a person sees.
  const panel = dialog.locator('div.max-w-md');
  await assertNoOverflow(page);
  await docsShot(page, 'own-machine-docker-mac', panel);
});
