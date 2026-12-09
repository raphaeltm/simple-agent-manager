/**
 * Visual and behavioural audit: the Sessions row of a workspace linked to a project chat.
 *
 * The row is keyed by the chat session but Stop must hit the chat's own agent session
 * (`POST /api/workspaces/:id/agent-sessions/<agent session id>/stop`). It must reflect the
 * agent session's real status: a sleeping or missing agent session offers no Stop.
 */
import { expect, type Page, type Route, test } from '@playwright/test';

import { assertNoOverflow, makeMockUser, screenshot } from './audit-helpers';

const WORKSPACE_ID = 'ws-linked-1';
const PROJECT_ID = 'proj-linked-1';
const CHAT_SESSION_ID = 'chat-linked-1';
const AGENT_SESSION_ID = 'agent-linked-1';

const MOCK_USER = makeMockUser({
  email: 'linked@example.com',
  name: 'Linked User',
  sessionId: 'session-linked-1',
  userId: 'user-linked-1',
});

const LONG_NAME =
  'Instant session with a very long display name that keeps going so the header and sidebar must wrap or truncate cleanly without pushing anything off screen';

const MOCK_WORKSPACE = {
  id: WORKSPACE_ID,
  name: 'ws-linked',
  displayName: LONG_NAME,
  repository: 'sam/linked-chat-audit',
  branch: 'main',
  status: 'running',
  nodeId: 'node-linked-1',
  projectId: PROJECT_ID,
  userId: 'user-linked-1',
  vmSize: 'small',
  vmLocation: 'nbg1',
  url: 'http://localhost:4173',
  chatSessionId: CHAT_SESSION_ID,
  createdAt: '2026-12-08T09:00:00.000Z',
  updatedAt: '2026-12-08T09:05:00.000Z',
};

type Scenario = 'running' | 'sleeping' | 'no-agent-session' | 'resume-refused';

function agentSessions(scenario: Scenario) {
  const unrelated = {
    id: 'agent-unrelated-9',
    workspaceId: WORKSPACE_ID,
    status: 'running',
    label: 'Unrelated',
    createdAt: '2026-12-08T09:30:00.000Z',
    updatedAt: '2026-12-08T09:30:00.000Z',
  };
  if (scenario === 'no-agent-session') return [unrelated];
  return [
    unrelated,
    {
      id: AGENT_SESSION_ID,
      workspaceId: WORKSPACE_ID,
      status: scenario === 'resume-refused' ? 'stopped' : scenario,
      label: 'Claude Code',
      createdAt: '2026-12-08T09:01:00.000Z',
      updatedAt: '2026-12-08T09:01:00.000Z',
    },
  ];
}

function fulfill(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function setupMocks(page: Page, scenario: Scenario, stopCalls: string[]) {
  const sessions = agentSessions(scenario);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();

    if (path.includes('/api/auth/')) return fulfill(route, MOCK_USER);
    if (path.startsWith('/api/notifications'))
      return fulfill(route, { notifications: [], unreadCount: 0 });
    if (path === `/api/workspaces/${WORKSPACE_ID}`) return fulfill(route, MOCK_WORKSPACE);
    if (path === `/api/workspaces/${WORKSPACE_ID}/agent-sessions`) return fulfill(route, sessions);
    const stop = path.match(/^\/api\/workspaces\/[^/]+\/agent-sessions\/([^/]+)\/stop$/);
    if (stop && method === 'POST') {
      stopCalls.push(decodeURIComponent(stop[1] ?? ''));
      return stop[1] === AGENT_SESSION_ID
        ? fulfill(route, { status: 'stopped' })
        : fulfill(route, { error: 'NOT_FOUND', message: 'Agent session not found' }, 404);
    }
    if (
      path === `/api/projects/${PROJECT_ID}/sessions/${CHAT_SESSION_ID}/agent-sessions/${AGENT_SESSION_ID}/resume` &&
      method === 'POST'
    ) {
      const linked = sessions.find((session) => session.id === AGENT_SESSION_ID);
      if (linked) linked.status = 'running';
      return fulfill(route, { error: 'RUNTIME_RECOVERING', message: 'Runtime authority changed.' }, 409);
    }
    if (path === `/api/projects/${PROJECT_ID}/sessions/${CHAT_SESSION_ID}/state`) {
      return fulfill(route, {
        state: null,
        agentSessionId: scenario === 'no-agent-session' ? null : AGENT_SESSION_ID,
        agentType: 'claude-code',
      });
    }
    if (path.startsWith(`/api/projects/${PROJECT_ID}/sessions/${CHAT_SESSION_ID}`)) {
      return fulfill(route, {
        session: {
          id: CHAT_SESSION_ID,
          workspaceId: WORKSPACE_ID,
          topic: 'Linked chat audit',
          status: 'active',
          viewerAccess: 'owner',
          messageCount: 1,
          startedAt: 0,
          endedAt: null,
          createdAt: 0,
        },
        messages: [
          {
            id: 'm1',
            sessionId: CHAT_SESSION_ID,
            role: 'user',
            content: 'Hello from the linked chat',
            createdAt: 1,
            sequence: 1,
            toolMetadata: null,
          },
        ],
        hasMore: false,
        state: null,
      });
    }
    if (path === '/api/terminal/token') {
      return fulfill(route, {
        token: 'workspace-token',
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
        workspaceUrl: MOCK_WORKSPACE.url,
      });
    }
    if (path === '/api/agents') return fulfill(route, { agents: [] });
    // Node detail is not under audit; a 404 renders the sidebar's unavailable state.
    if (path.startsWith('/api/nodes/')) return fulfill(route, { error: 'NOT_FOUND' }, 404);
    return fulfill(route, {});
  });

  // VM-agent reads go straight to the workspace URL.
  await page.route(`**/workspaces/${WORKSPACE_ID}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/')) return route.fallback();
    if (path.endsWith('/agent-sessions')) return fulfill(route, { sessions });
    if (path.endsWith('/events')) return fulfill(route, { events: [], nextCursor: null });
    if (path.endsWith('/worktrees')) return fulfill(route, { worktrees: [] });
    if (path.endsWith('/git/status'))
      return fulfill(route, { staged: [], unstaged: [], untracked: [] });
    return fulfill(route, {});
  });
  await page.route('**/terminal/ws**', (route) => route.abort());
  await page.routeWebSocket('**/api/projects/**/sessions/ws**', (socket) => {
    socket.onMessage((value) => {
      if (String(value).includes('ping')) socket.send(JSON.stringify({ type: 'pong' }));
    });
  });
}

/** Opens the sidebar where it lives at this viewport and returns its scope. */
async function openSessions(page: Page) {
  const menuButton = page.getByRole('button', { name: 'Open workspace menu' });
  let scope = page.locator('body');
  // Mobile keeps the sidebar in a drawer; desktop renders it inline.
  if ((test.info().project.use.viewport?.width ?? 1280) < 768) {
    await menuButton.click();
    scope = page.getByRole('dialog', { name: 'Workspace menu' });
  }
  await expect(scope.getByRole('button', { name: /^Sessions/ }).first()).toBeVisible({
    timeout: 10_000,
  });
  return scope;
}

async function gotoLinkedWorkspace(page: Page, scenario: Scenario, stopCalls: string[]) {
  await setupMocks(page, scenario, stopCalls);
  await page.goto(`/workspaces/${WORKSPACE_ID}?view=conversation&sessionId=${CHAT_SESSION_ID}`);
  await expect(page.getByText('Hello from the linked chat')).toBeVisible({ timeout: 10_000 });
}

test.describe('Workspace linked chat Stop', () => {
  test('a refused resume keeps the follow-up unsent despite a running mirror', async ({ page }) => {
    await gotoLinkedWorkspace(page, 'resume-refused', []);
    const sentPrompts: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/prompt')) {
        sentPrompts.push(request.url());
      }
    });
    const draft = 'Keep this follow-up until the original agent can resume.';
    const composer = page.locator('textarea').first();
    await composer.fill(draft);
    await page.getByRole('button', { name: /^Send/ }).click();
    await expect(page.getByText('Could not restart the agent: Runtime authority changed.')).toBeVisible();
    await expect(composer).toHaveValue(draft);
    expect(sentPrompts).toEqual([]);
    await assertNoOverflow(page);
    await screenshot(page, 'workspace-linked-chat-resume-refused', { scopeToProject: true });
  });

  test('running agent: Stop targets the agent session id', async ({ page }) => {
    const stopCalls: string[] = [];
    await gotoLinkedWorkspace(page, 'running', stopCalls);
    const scope = await openSessions(page);

    const stop = scope.getByRole('button', { name: 'Stop session Chat' });
    await expect(stop).toBeVisible();
    await assertNoOverflow(page);
    await screenshot(page, 'workspace-linked-chat-running', { scopeToProject: true });

    await stop.click();
    await expect.poll(() => stopCalls).toEqual([AGENT_SESSION_ID]);
  });

  test('sleeping agent: row says sleeping and offers no Stop', async ({ page }) => {
    const stopCalls: string[] = [];
    await gotoLinkedWorkspace(page, 'sleeping', stopCalls);
    const scope = await openSessions(page);

    await expect(scope.getByText('sleeping', { exact: true }).first()).toBeVisible();
    await expect(scope.getByRole('button', { name: 'Stop session Chat' })).toHaveCount(0);
    await assertNoOverflow(page);
    await screenshot(page, 'workspace-linked-chat-sleeping', { scopeToProject: true });
    expect(stopCalls).toEqual([]);
  });

  test('no agent session yet: row shown, no Stop, unrelated session untouched', async ({
    page,
  }) => {
    const stopCalls: string[] = [];
    await gotoLinkedWorkspace(page, 'no-agent-session', stopCalls);
    const scope = await openSessions(page);

    await expect(scope.getByText('Chat', { exact: true }).first()).toBeVisible();
    await expect(scope.getByRole('button', { name: 'Stop session Chat' })).toHaveCount(0);
    await assertNoOverflow(page);
    await screenshot(page, 'workspace-linked-chat-no-agent', { scopeToProject: true });
    expect(stopCalls).toEqual([]);
  });
});
