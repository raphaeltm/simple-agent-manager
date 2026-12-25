/**
 * Visual + behavioural audit for approved commands, against the REAL project chat (tool rail →
 * Commands panel) and the REAL inbox (a server-created command revision review).
 *
 * Everything is reached through production controls: the rail's Commands tool and the inbox
 * item URL. Nothing sets panel state directly (`.claude/rules/62-tests-must-observe-the-real-trigger.md`).
 * Stress data: a long agent name, long unbroken arguments, markup in arguments, 30 runs, a
 * revision with every kind of change, unavailable and failing views.
 */
import { expect, type Page, type Route, test } from '@playwright/test';

import {
  assertNoClippedOverflow,
  assertNoOverflow,
  makeMockUser,
  screenshot,
} from './audit-helpers';
import { type InboxMockState, setupInboxMocks } from './inbox-fixtures';

const PROJECT_ID = 'proj-cmds-1';
const SESSION_ID = 'cs-cmds-1';
const NOW = Date.now();
const SHA = '3f9c2a1b'.padEnd(40, '0');
const VIEW_PATH = `/api/projects/${PROJECT_ID}/sessions/${SESSION_ID}/approved-commands`;

const MOCK_USER = makeMockUser({
  email: 'cmds@example.com',
  name: 'Commands Tester',
  role: 'superadmin',
  sessionId: 'session-cmds-1',
  userId: 'user-cmds-1',
});

const MOCK_PROJECT = {
  id: PROJECT_ID,
  name: 'Exporter',
  repository: 'testuser/exporter',
  defaultBranch: 'main',
  userId: MOCK_USER.user.id,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const LONG_ARG =
  '--reporter-output=/workspaces/exporter/.tmp/reports/very-long-unbroken-path-that-should-wrap-and-never-overflow-0123456789abcdef.json';

const ACTIVE = {
  id: '01REVACTIVE000000000000001',
  agent: 'Astra',
  createdAt: new Date(NOW - 86_400_000).toISOString(),
  commands: [
    { name: 'test-export', argv: ['pnpm', 'test'], requires: [], timeoutMs: 300_000 },
    { name: 'lint', argv: ['pnpm', 'lint'], requires: [], timeoutMs: 60_000 },
    { name: 'build', argv: ['pnpm', 'build'], requires: ['test-export'], timeoutMs: 600_000 },
  ],
};

function pending(long = false) {
  const prerequisite = long ? 'W'.repeat(64) : 'test-export';
  return {
    id: '01REVPENDING00000000000002',
    agent: long
      ? 'Astra High — the agent with a deliberately long display name for wrapping'
      : 'Astra',
    createdAt: new Date(NOW - 300_000).toISOString(),
    commands: [
      {
        name: prerequisite,
        argv: ['pnpm', 'test', '--filter', 'exporter', ...(long ? [LONG_ARG] : [])],
        requires: [],
        timeoutMs: 300_000,
      },
      {
        name: 'build',
        argv: ['pnpm', 'build'],
        setupArgv: ['pnpm', 'install', '--frozen-lockfile'],
        requires: [prerequisite],
        timeoutMs: 900_000,
      },
      {
        name: 'check-sample',
        argv: ['node', 'scripts/check sample.mjs', '<script>alert(1)</script>', 'é ✓ 🚀'],
        requires: [prerequisite, 'build'],
        timeoutMs: 120_000,
        secretName: 'READER_KEY',
      },
    ],
  };
}

const STATUSES = ['passed', 'failed', 'running', 'cancelled', 'timed_out', 'interrupted'] as const;

function runs(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const status = STATUSES[index % STATUSES.length]!;
    return {
      id: `01RUN${String(index).padStart(21, '0')}`,
      name: ['test-export', 'check-sample', 'lint'][index % 3]!,
      revisionId: ACTIVE.id,
      status,
      commitSha: SHA,
      prerequisiteIds: [],
      startedAt: new Date(NOW - (index + 1) * 600_000).toISOString(),
      finishedAt: status === 'running' ? null : new Date(NOW - index * 600_000).toISOString(),
      message:
        status === 'failed'
          ? 'Exit code 1. 3 of 42 tests failed in exporter/src/columns.test.ts'
          : status === 'interrupted'
            ? 'The workspace restarted before the result came back. No pass was recorded.'
            : status === 'running'
              ? 'Running'
              : 'All 42 tests passed',
      output:
        status === 'failed'
          ? `FAIL exporter/src/columns.test.ts\n  Authorization: Bearer [REDACTED]\n  ${LONG_ARG}\n${Array.from({ length: 30 }, (_, line) => `row ${line}: key [REDACTED] ok`).join('\n')}`
          : undefined,
      redacted: status === 'failed',
      patternRedacted: status === 'failed',
      truncated: status === 'failed',
    };
  });
}

function view(overrides: Record<string, unknown> = {}) {
  return {
    active: ACTIVE,
    pending: pending(),
    canDecide: true,
    unavailableReason: null,
    eligibility: {
      'test-export': { ok: true, commitSha: SHA, prerequisiteIds: [] },
      lint: { ok: true, commitSha: null, prerequisiteIds: [] },
      build: { ok: false, blockedBy: 'test-export' },
    },
    runs: runs(3),
    hasMoreRuns: false,
    ...overrides,
  };
}

interface Scenario {
  view?: Record<string, unknown>;
  status?: number;
}

function routeApprovedCommands(page: Page, scenario: Scenario, posts: unknown[] = []) {
  return page.route(`**${VIEW_PATH}`, async (route: Route) => {
    if (route.request().method() === 'POST') {
      posts.push(route.request().postDataJSON());
      await route.fulfill({ json: view({ pending: null }) });
      return;
    }
    if (scenario.status) {
      await route.fulfill({
        status: scenario.status,
        json: { error: 'INTERNAL', message: 'Database unavailable' },
      });
      return;
    }
    await route.fulfill({ json: scenario.view ?? view() });
  });
}

const SESSION = {
  id: SESSION_ID,
  projectId: PROJECT_ID,
  status: 'active',
  topic: 'Export invoices to CSV with a reserved read-only key',
  workspaceId: null,
  isIdle: false,
  isMine: true,
  messageCount: 2,
  startedAt: NOW - 3_600_000,
  endedAt: null,
  taskId: null,
  createdAt: '2026-12-23T00:00:00Z',
  updatedAt: '2026-12-23T00:00:00Z',
};
const MESSAGES = [
  {
    id: 'm1',
    sessionId: SESSION_ID,
    role: 'user',
    content: 'Set up the export checks.',
    toolMetadata: null,
    createdAt: NOW - 600_000,
  },
  {
    id: 'm2',
    sessionId: SESSION_ID,
    role: 'assistant',
    content: 'I proposed three commands for you to review.',
    toolMetadata: null,
    createdAt: NOW - 590_000,
  },
];

async function setupChat(page: Page, scenario: Scenario) {
  await page.addInitScript((userId) => {
    window.localStorage.setItem(`sam-onboarding-wizard-dismissed-${userId}`, 'true');
    window.localStorage.setItem('sam-session-tool-strip-mode', 'icons');
  }, MOCK_USER.user.id);
  const state = { activity: 'idle', activityAt: NOW, statusError: null, currentPlan: null };
  await page.route('**/api/**', async (route: Route) => {
    const { pathname } = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if (pathname.endsWith('/ws')) return route.abort();
    if (pathname.startsWith('/api/auth/')) return json(MOCK_USER);
    if (pathname === '/api/projects') return json({ projects: [MOCK_PROJECT], nextCursor: null });
    if (pathname === `/api/projects/${PROJECT_ID}`) return json(MOCK_PROJECT);
    if (pathname === `/api/projects/${PROJECT_ID}/sessions/${SESSION_ID}/messages`)
      return json({ messages: MESSAGES, hasMore: false });
    if (pathname === `/api/projects/${PROJECT_ID}/sessions/${SESSION_ID}/state`) return json(state);
    if (pathname === `/api/projects/${PROJECT_ID}/sessions/${SESSION_ID}`)
      return json({ session: SESSION, messages: MESSAGES, hasMore: false, state });
    if (pathname === `/api/projects/${PROJECT_ID}/sessions`)
      return json({ sessions: [SESSION], total: 1 });
    if (
      [
        '/api/nodes',
        '/api/credentials',
        '/api/notifications',
        '/api/github/installations',
      ].includes(pathname)
    )
      return json([]);
    if (pathname === '/api/credentials/agent') return json({ credentials: [] });
    if (pathname === `/api/projects/${PROJECT_ID}/agent-profiles`) return json({ items: [] });
    if (pathname === `/api/projects/${PROJECT_ID}/tasks`)
      return json({ tasks: [], nextCursor: null });
    if (pathname === '/api/chats') return json({ sessions: [], total: 0 });
    if (pathname === '/api/agents') return json({ agents: [] });
    if (pathname === '/api/notifications/preferences') return json({ email: false, push: false });
    return json({});
  });
  await routeApprovedCommands(page, scenario);
}

async function openCommands(page: Page, scenario: Scenario = {}) {
  await setupChat(page, scenario);
  await page.goto(`/projects/${PROJECT_ID}/chat/${SESSION_ID}`);
  await expect(page.getByText('Something went wrong')).toHaveCount(0);
  const tool = page.getByTestId('session-tool-commands');
  await expect(tool).toBeVisible({ timeout: 15_000 });
  await tool.click();
  const drawer = page.getByTestId('approved-commands-drawer');
  await expect(drawer).toBeVisible();
  await page.waitForTimeout(600);
  return drawer;
}

async function capture(page: Page, name: string) {
  await assertNoOverflow(page);
  await assertNoClippedOverflow(page);
  await screenshot(page, name, { scopeToProject: true });
}

test.describe('Approved commands — chat panel', () => {
  test('pending review, active grant with blocked reasons, and runs', async ({ page }) => {
    const drawer = await openCommands(page);
    await expect(page.getByTestId('session-tool-commands')).toHaveAttribute(
      'aria-label',
      /waiting for your review/
    );
    await expect(drawer.getByText('Waiting on you')).toBeVisible();
    await expect(drawer.getByTestId('approved-commands-trust-warning')).toBeVisible();
    await expect(drawer.getByText('pnpm install --frozen-lockfile')).toBeVisible();
    await expect(drawer.getByText('Locked until test-export passes')).toBeVisible();
    await expect(drawer.getByTestId('approved-command-run')).toHaveCount(3);
    await capture(page, 'approved-commands-panel-normal');
    // The panel scrolls inside the sheet: reach the runs and capture them too.
    await drawer.getByTestId('approved-commands-runs').scrollIntoViewIfNeeded();
    await capture(page, 'approved-commands-panel-runs');
    await drawer.getByRole('button', { name: 'Show output' }).click();
    const note = drawer.getByText(/Only the end of the output was kept/);
    await note.scrollIntoViewIfNeeded();
    await expect(note).toBeVisible();
    await capture(page, 'approved-commands-panel-output');
  });

  test('the key warning is readable in the light theme', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('sam-theme', 'light'));
    const drawer = await openCommands(page);
    await expect(page.locator('html')).toHaveAttribute('data-ui-theme', 'sam-light');
    await expect(drawer.getByTestId('approved-commands-trust-warning')).toContainText(
      'project members can see it'
    );
    await capture(page, 'approved-commands-light');
  });

  test('the revoke confirmation owns keyboard focus', async ({ page }) => {
    const drawer = await openCommands(page);
    await drawer.getByRole('button', { name: 'Revoke approval' }).click();
    await page.getByRole('button', { name: 'Revoke', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Revoke', exact: true })).toHaveCount(0);
    await expect(drawer).toBeVisible();
    await assertNoOverflow(page);
  });

  test('long names, unbroken arguments and markup wrap without overflow', async ({ page }) => {
    const drawer = await openCommands(page, { view: view({ pending: pending(true) }) });
    // Markup in an argument is text, not HTML.
    await expect(drawer.getByText(/<script>alert\(1\)<\/script>/)).toBeVisible();
    const box = (await drawer.boundingBox())!;
    const label = drawer.getByText('W'.repeat(64), { exact: true }).last();
    expect(await label.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const labelBox = (await label.boundingBox())!;
    expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(box.x + box.width + 1);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
    await capture(page, 'approved-commands-panel-long');
  });

  test('approving needs the reserved value and posts the exact revision', async ({ page }) => {
    const posts: unknown[] = [];
    const drawer = await openCommands(page);
    await page.unroute(`**${VIEW_PATH}`);
    await routeApprovedCommands(page, {}, posts);
    const approve = drawer.getByRole('button', { name: 'Approve this revision' });
    await expect(approve).toBeDisabled();
    await drawer.getByLabel(/Value for/).fill('synthetic-reader-key');
    await capture(page, 'approved-commands-panel-approve-form');
    await approve.click();
    await expect(drawer.getByTestId('approved-commands-pending')).toHaveCount(0);
    expect(posts).toEqual([
      {
        action: 'approve',
        revisionId: '01REVPENDING00000000000002',
        secrets: { READER_KEY: 'synthetic-reader-key' },
        outputReturned: true,
      },
    ]);
  });

  test('many runs scroll inside the sheet', async ({ page }) => {
    const drawer = await openCommands(page, {
      view: view({ pending: null, runs: runs(30), hasMoreRuns: true }),
    });
    await expect(drawer.getByTestId('approved-command-run')).toHaveCount(30);
    await expect(drawer.getByText('Older runs are not shown.')).toBeAttached();
    await capture(page, 'approved-commands-panel-many');
  });

  test('unavailable runtime and an empty, read-only chat', async ({ page }) => {
    const drawer = await openCommands(page, {
      view: view({
        pending: null,
        active: null,
        canDecide: false,
        eligibility: {},
        runs: runs(1),
        unavailableReason:
          'This chat runs on an Instant workspace, which cannot run approved commands.',
      }),
    });
    await expect(drawer.getByTestId('approved-commands-unavailable')).toBeVisible();
    await expect(drawer.getByText(/No commands are approved in this chat/)).toBeVisible();
    await expect(drawer.getByRole('button', { name: 'Revoke approval' })).toHaveCount(0);
    await capture(page, 'approved-commands-panel-unavailable');
  });
});

test.describe('Approved commands — inbox review', () => {
  const REF = 'ask:01ASKCMDS';
  function inboxState(revisionId = '01REVPENDING00000000000002'): InboxMockState {
    return {
      answered: [],
      archived: [],
      items: [
        {
          ref: REF,
          store: 'ask',
          kind: 'review',
          projectId: 'p-billing',
          projectName: 'Acme Billing',
          sessionId: SESSION_ID,
          topic: 'Export invoices to CSV',
          taskId: 't-1',
          stackKey: 'stack-cmds',
          title: 'Review the commands Astra wants to run in this chat',
          body: 'Three commands. **Check sample** uses a reserved read-only key.',
          blocking: true,
          agentState: 'waiting',
          status: 'open',
          createdAt: new Date(NOW - 300_000).toISOString(),
          updatedAt: new Date(NOW - 300_000).toISOString(),
          failureCount: null,
          expiresAt: null,
          dueAt: null,
          answerSpec: { type: 'acknowledge' },
          links: [{ kind: 'command_revision', id: revisionId, label: 'Review commands' }],
          canAct: true,
          canReply: true,
          untrustedContent: true,
        },
      ],
    };
  }

  async function openItem(page: Page, mock: InboxMockState, scenario: Scenario = {}) {
    await setupInboxMocks(page, mock);
    // Registered after the inbox routes, so it answers first. The review reads the item's chat.
    await page.route(
      `**/api/projects/p-billing/sessions/${SESSION_ID}/approved-commands`,
      (route) => route.fulfill({ json: scenario.view ?? view() })
    );
    const params = new URLSearchParams({ item: REF, project: 'p-billing' });
    await page.goto(`/inbox?${params.toString()}`);
    await expect(page.getByTestId('inbox-item-body')).toBeVisible();
  }

  test('a verified pending revision shows the full review and no "Looks good"', async ({
    page,
  }) => {
    await openItem(page, inboxState());
    const review = page.getByTestId('inbox-command-revision');
    await expect(review).toBeVisible();
    await expect(review.getByRole('button', { name: 'Approve this revision' })).toBeVisible();
    await expect(review.getByRole('button', { name: 'Decline' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Looks good' })).toHaveCount(0);
    await capture(page, 'approved-commands-inbox-review');
  });

  test('a link to a replaced revision cannot decide anything', async ({ page }) => {
    await openItem(page, inboxState('01REVOLDER0000000000000000'));
    await expect(page.getByText(/A newer revision replaced this one/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve this revision' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Looks good' })).toHaveCount(0);
    await capture(page, 'approved-commands-inbox-stale');
  });
});
