/**
 * Mock chat, command sets and runs for approved commands, shared by
 * `approved-commands-audit.spec.ts` (stress cases) and `docs-screenshots-commands.spec.ts` (the
 * documentation image).
 */
import { expect, type Page, type Route } from '@playwright/test';

import { makeMockUser } from './audit-helpers';

export const PROJECT_ID = 'proj-cmds-1';
export const SESSION_ID = 'cs-cmds-1';
export const NOW = Date.now();
export const SHA = '3f9c2a1b'.padEnd(40, '0');
export const VIEW_PATH = `/api/projects/${PROJECT_ID}/sessions/${SESSION_ID}/approved-commands`;

export const MOCK_USER = makeMockUser({
  email: 'cmds@example.com',
  name: 'Commands Tester',
  role: 'superadmin',
  sessionId: 'session-cmds-1',
  userId: 'user-cmds-1',
});

export const MOCK_PROJECT = {
  id: PROJECT_ID,
  name: 'Exporter',
  repository: 'testuser/exporter',
  defaultBranch: 'main',
  userId: MOCK_USER.user.id,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

export const LONG_ARG =
  '--reporter-output=/workspaces/exporter/.tmp/reports/very-long-unbroken-path-that-should-wrap-and-never-overflow-0123456789abcdef.json';

export const ACTIVE = {
  id: '01REVACTIVE000000000000001',
  agent: 'Astra',
  createdAt: new Date(NOW - 86_400_000).toISOString(),
  commands: [
    { name: 'test-export', argv: ['pnpm', 'test'], requires: [], timeoutMs: 300_000 },
    { name: 'lint', argv: ['pnpm', 'lint'], requires: [], timeoutMs: 60_000 },
    { name: 'build', argv: ['pnpm', 'build'], requires: ['test-export'], timeoutMs: 600_000 },
  ],
};

export function pending(long = false) {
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

export const STATUSES = [
  'passed',
  'failed',
  'running',
  'cancelled',
  'timed_out',
  'interrupted',
] as const;

export function runs(count: number) {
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

export function view(overrides: Record<string, unknown> = {}) {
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

export interface Scenario {
  view?: Record<string, unknown>;
  status?: number;
}

export function routeApprovedCommands(page: Page, scenario: Scenario, posts: unknown[] = []) {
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

export const SESSION = {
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
export const MESSAGES = [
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

export async function setupChat(page: Page, scenario: Scenario) {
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

export async function openCommands(page: Page, scenario: Scenario = {}) {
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
