import { expect, type Page, type Route, test } from '@playwright/test';

import { assertNoOverflow, makeMockUser, screenshot, seedTheme } from './audit-helpers';

const workspaceId = 'ws-no-terminal';
const projectId = 'project-no-terminal';
const chatId = 'chat-no-terminal';
const agentId = 'agent-no-terminal';
const user = makeMockUser({
  userId: 'owner',
  sessionId: 'owner-session',
  email: 'owner@example.com',
  name: 'Owner',
});
const longName = `Workspace ${'long_unbroken_name_'.repeat(18)} https://example.com/${'path'.repeat(70)}`;
const special = '🙂 <script>alert("hello")</script> & < > café 日本語';
const scenarios = ['normal', 'long', 'empty', 'many', 'error', 'special'] as const;
type Scenario = (typeof scenarios)[number];

function fulfill(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function mockWorkspace(page: Page, scenario: Scenario) {
  const sessions = [
    {
      id: agentId,
      workspaceId,
      status: 'running',
      label: 'Claude Code',
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z',
    },
  ];
  const messages = Array.from(
    { length: scenario === 'empty' ? 0 : scenario === 'many' ? 35 : 3 },
    (_, i) => ({
      id: `m${i}`,
      sessionId: chatId,
      role: i % 2 ? 'assistant' : 'user',
      content:
        scenario === 'long'
          ? `${longName}\n\n${'A detailed paragraph. '.repeat(30)}`
          : scenario === 'special'
            ? special
            : `Chat message ${i + 1}`,
      createdAt: i + 1,
      sequence: i + 1,
      toolMetadata: null,
    })
  );
  await page.route('**/*', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes('/api/auth/')) return fulfill(route, user);
    if (path === `/api/workspaces/${workspaceId}`)
      return fulfill(route, {
        id: workspaceId,
        name: 'Workspace',
        displayName:
          scenario === 'long'
            ? longName
            : scenario === 'special'
              ? special
              : 'Workspace without terminals',
        repository: 'sam/terminal-removal',
        branch: 'main',
        status: scenario === 'error' ? 'error' : 'running',
        errorMessage:
          scenario === 'error'
            ? 'Workspace could not start. Restart or rebuild to try again.'
            : null,
        nodeId: 'node-no-terminal',
        projectId,
        userId: 'owner',
        vmSize: 'small',
        vmLocation: 'nbg1',
        url: 'http://localhost:4173',
        chatSessionId: chatId,
        createdAt: '2026-12-24T00:00:00Z',
        updatedAt: '2026-12-24T00:00:00Z',
      });
    if (path === `/api/workspaces/${workspaceId}/agent-sessions`) return fulfill(route, sessions);
    if (path.endsWith(`/sessions/${chatId}/state`))
      return fulfill(route, { state: null, agentSessionId: agentId, agentType: 'claude-code' });
    if (path.startsWith(`/api/projects/${projectId}/sessions/${chatId}`))
      return fulfill(route, {
        session: {
          id: chatId,
          workspaceId,
          topic: 'Terminal removal audit',
          status: 'active',
          viewerAccess: 'owner',
          messageCount: messages.length,
          startedAt: 0,
          endedAt: null,
          createdAt: 0,
        },
        messages,
        hasMore: false,
        state: null,
      });
    if (path === '/api/workspace-connection/token')
      return fulfill(route, {
        token: 'test-connection',
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        workspaceUrl: 'http://localhost:4173',
      });
    if (path === '/api/agents')
      return fulfill(route, {
        agents: [{ id: 'claude-code', name: 'Claude Code', supportsAcp: true, configured: true }],
      });
    if (path.startsWith('/api/nodes/')) return fulfill(route, { error: 'NOT_FOUND' }, 404);
    if (path.startsWith(`/workspaces/${workspaceId}/`)) {
      if (path.endsWith('/agent-sessions')) return fulfill(route, { sessions });
      if (path.endsWith('/events')) return fulfill(route, { events: [], nextCursor: null });
      if (path.endsWith('/worktrees')) return fulfill(route, { worktrees: [] });
      if (path.endsWith('/git/status'))
        return fulfill(route, {
          staged: [],
          unstaged: [{ path: 'README.md', status: 'M' }],
          untracked: [],
        });
      if (path.endsWith('/files/list'))
        return fulfill(route, {
          path: '.',
          entries: [
            { name: 'README.md', type: 'file', size: 32, modifiedAt: '2026-12-24T00:00:00Z' },
          ],
        });
      return fulfill(route, {});
    }
    if (path.startsWith('/api/')) return fulfill(route, {});
    return route.continue();
  });
  await page.routeWebSocket('**/api/projects/**/sessions/ws**', (socket) => {
    socket.onMessage((value) => {
      if (String(value).includes('ping')) socket.send(JSON.stringify({ type: 'pong' }));
    });
  });
}

for (const theme of ['sam', 'sam-light'] as const) {
  for (const scenario of scenarios) {
    test(`${theme}: ${scenario} workspace has chat and tools without terminals`, async ({
      page,
    }) => {
      page.on('pageerror', (error) => console.error('AUDIT_PAGE_ERROR', error.message));
      await seedTheme(page, theme === 'sam' ? 'dark' : 'light');
      await mockWorkspace(page, scenario);
      const terminalRequests: string[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).pathname.includes('/terminal/'))
          terminalRequests.push(request.url());
      });
      await page.goto(`/workspaces/${workspaceId}?view=terminal`);
      await expect(page.locator('html')).toHaveAttribute('data-ui-theme', theme);
      if (scenario === 'error')
        await expect(page.getByText('Workspace Error', { exact: true })).toBeVisible();
      else {
        await expect(page.getByRole('tab', { name: 'Chat tab: Chat' })).toBeVisible();
        await expect(page.locator('textarea').first()).toBeVisible();
        await page.getByRole('button', { name: 'Create chat session' }).click();
        await expect(page.getByRole('button', { name: 'Claude Code', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Terminal', exact: true })).toHaveCount(0);
        await page.getByRole('button', { name: 'Create chat session' }).click();
      }
      if (scenario !== 'error') {
        const header = await page.getByRole('banner').boundingBox();
        const trigger = await page
          .getByRole('button', { name: 'Switch worktree (primary)' })
          .boundingBox();
        expect(trigger!.y).toBeGreaterThanOrEqual(header!.y - 1);
        expect(trigger!.y + trigger!.height).toBeLessThanOrEqual(header!.y + header!.height + 1);
      }
      await expect(page.locator('.xterm')).toHaveCount(0);
      await assertNoOverflow(page);
      await screenshot(page, `workspace-no-terminals-${theme}-${scenario}`, {
        scopeToProject: true,
      });
      expect(terminalRequests).toEqual([]);
      if (scenario === 'normal') {
        await page.getByRole('button', { name: 'Browse files' }).click();
        await expect(page.getByText('README.md', { exact: true })).toBeVisible();
        await assertNoOverflow(page);
        const modifier = await page.evaluate(() =>
          /Mac/i.test(navigator.platform) ? 'Meta' : 'Control'
        );
        await screenshot(page, `workspace-files-${theme}`, { scopeToProject: true });
        await page.keyboard.press(`${modifier}+Shift+E`);
        await expect(page).not.toHaveURL(/files=browse/);
        await page.getByRole('button', { name: /View git changes/ }).click();
        await expect(page.getByText('README.md', { exact: true })).toBeVisible();
        await assertNoOverflow(page);
        await screenshot(page, `workspace-git-${theme}`, { scopeToProject: true });
        await page.keyboard.press(`${modifier}+Shift+G`);
        await expect(page).not.toHaveURL(/git=changes/);
      }
    });
  }
}

for (const theme of ['sam', 'sam-light'] as const) {
  test(`${theme}: failed workspace connection can be retried without losing chat`, async ({
    page,
  }) => {
    await seedTheme(page, theme === 'sam' ? 'dark' : 'light');
    await mockWorkspace(page, 'normal');
    const failureMessage = theme === 'sam-light'
      ? `Temporary connection failure. ${'Please retry to reconnect workspace tools. '.repeat(5)}`.trim()
      : 'Temporary connection failure';
    let allowConnection = false;
    let tokenRequests = 0;
    const worktreeReads: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === `/workspaces/${workspaceId}/worktrees`) {
        worktreeReads.push(request.url());
      }
    });
    await page.route('**/api/workspace-connection/token', (route) => {
      tokenRequests++;
      return allowConnection
        ? fulfill(route, {
            token: 'retried-connection-token',
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
            workspaceUrl: 'http://localhost:4173',
          })
        : fulfill(route, { error: 'UNAVAILABLE', message: failureMessage }, 503);
    });
    await page.goto(`/workspaces/${workspaceId}`);
    await expect(page.getByText(failureMessage)).toBeVisible();
    await expect(page.locator('textarea').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Browse files' })).toHaveCount(0);
    expect(worktreeReads).toEqual([]);
    await assertNoOverflow(page);
    await screenshot(page, `workspace-connection-error-${theme}`, { scopeToProject: true });

    const attemptsBeforeRetry = tokenRequests;
    allowConnection = true;
    await page.getByRole('button', { name: 'Retry Connection' }).click();
    await expect(page.getByRole('button', { name: 'Browse files' })).toBeVisible();
    await expect(page.getByRole('button', { name: /View git changes/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Switch worktree (primary)' })).toBeVisible();
    await expect(page.getByText(failureMessage)).toHaveCount(0);
    await expect.poll(() => tokenRequests).toBeGreaterThan(attemptsBeforeRetry);
    await expect.poll(() => worktreeReads.length).toBeGreaterThan(0);
    await expect(page.locator('textarea').first()).toBeVisible();
    await assertNoOverflow(page);
    await screenshot(page, `workspace-connection-retried-${theme}`, { scopeToProject: true });
  });
}
