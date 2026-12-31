/**
 * Visual and behavioural audit: Stop on a workspace whose chat runs on a person's own machine.
 *
 * The API saves the chat as sleeping and deletes the workspace before it answers
 * `{ status: 'sleeping', chatSessionId }`. The workspace page must go to the chat and never read
 * the deleted workspace again (no "Workspace not found"); the Node page must drop the card and
 * say the chat was saved. An ordinary answer (`stopping`) keeps today's behaviour on both.
 */
import { expect, type Page, type Route, test } from '@playwright/test';

import {
  assertNoOverflow,
  makeIdleSessionState,
  makeMockProject,
  makeMockUser,
  screenshot,
  setupSleepingChatMocks,
} from './audit-helpers';
import { machine, ownNode, setup } from './own-machines-fixtures';

const WORKSPACE_ID = 'ws-own-stop-1';
const PROJECT_ID = 'proj-own-stop-1';
const CHAT_SESSION_ID = 'chat-own-stop-1';

const LONG_NAME =
  'Task: a chat on my own machine with a very long title that keeps going so the header, the sidebar and the node card all have to wrap or truncate cleanly';

const MOCK_USER = makeMockUser({
  email: 'own-stop@example.com',
  name: 'Own Stop User',
  sessionId: 'session-own-stop-1',
  userId: 'user-1',
});

function workspace(overrides: Record<string, unknown> = {}) {
  return {
    id: WORKSPACE_ID,
    name: 'ws-own-stop',
    displayName: LONG_NAME,
    repository: 'sam/own-machine-stop',
    branch: 'main',
    status: 'running',
    nodeId: 'node-own',
    projectId: PROJECT_ID,
    userId: 'user-1',
    vmSize: 'small',
    vmLocation: 'own-machine',
    url: 'http://localhost:4173',
    chatSessionId: CHAT_SESSION_ID,
    createdAt: '2026-12-30T07:28:00.000Z',
    updatedAt: '2026-12-30T07:28:10.000Z',
    ...overrides,
  };
}

const SLEEPING_ANSWER = {
  status: 'sleeping',
  workspaceId: WORKSPACE_ID,
  chatSessionId: CHAT_SESSION_ID,
  snapshotExpiresAt: '2027-01-06T07:41:32.000Z',
};

type StopAnswer = 'sleeping' | 'stopping' | 'refused';

function fulfill(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

interface Server {
  deleted: boolean;
  stopping: boolean;
  workspaceReadsAfterStop: number;
  /** True while the Stop request waits for its answer. */
  stopPending: boolean;
  /** Reads of the machine itself (ports, events, git status, worktrees) made while Stop waited. */
  hostReadsWhileStopPending: string[];
  /** Every read of the machine itself, with its time, so a test can show the reads were live. */
  hostReads: { path: string; at: number }[];
  /** When Stop answered, or 0. */
  stopAnsweredAt: number;
  /** While true, every read of the workspace answers 500. */
  workspaceReadsFail: boolean;
  /** Reads of the workspace answered with that 500. */
  failedWorkspaceReads: number;
  /** While set, the connection token waits for it. */
  tokenGate: Promise<void> | null;
  /** The worktrees the machine lists. */
  worktrees: Record<string, unknown>[];
  /** Set once a worktree is removed; every list read after it answers 500. */
  worktreeRemoved: string | null;
}

/** The reads that go to the machine itself rather than to SAM's API. */
const HOST_READS = ['/ports', '/events', '/git/status', '/worktrees', '/agent-sessions'];
/**
 * The reads a refused Stop starts again at once. The agent-sessions list comes back with the
 * page's own workspace poll, so it is not expected within the resume window.
 */
const RESUMED_AT_ONCE = ['/ports', '/events', '/git/status', '/worktrees'];

/**
 * Workspace page mocks. The chat page after the redirect is served by the shared sleeping-chat
 * mocks; the workspace routes are registered after them, so they win. After a sleeping Stop the
 * workspace row is gone, as in production: any further read is a 404.
 */
async function setupWorkspacePage(
  page: Page,
  answer: StopAnswer,
  stopAnswerDelayMs = 0
): Promise<Server> {
  const server: Server = {
    deleted: false,
    stopping: false,
    workspaceReadsAfterStop: 0,
    stopPending: false,
    hostReadsWhileStopPending: [],
    hostReads: [],
    stopAnsweredAt: 0,
    workspaceReadsFail: false,
    failedWorkspaceReads: 0,
    tokenGate: null,
    worktrees: [],
    worktreeRemoved: null,
  };
  await page.addInitScript(() => {
    window.localStorage.setItem('sam-onboarding-wizard-dismissed-user-1', 'true');
  });
  await setupSleepingChatMocks(page, {
    user: MOCK_USER,
    project: makeMockProject({ id: PROJECT_ID, userId: 'user-1' }),
    session: {
      id: CHAT_SESSION_ID,
      projectId: PROJECT_ID,
      taskId: 'task-own-stop-1',
      topic: LONG_NAME,
      status: 'sleeping',
      // As production after an own-machine Stop: the slept chat still names the workspace SAM is
      // removing (staging2, 2026-12-30). That is what made the chat page ask for it.
      workspaceId: WORKSPACE_ID,
      nodeId: null,
      startedAt: Date.parse('2026-12-30T07:28:00Z'),
      lastMessageAt: Date.parse('2026-12-30T07:29:00Z'),
      createdAt: Date.parse('2026-12-30T07:28:00Z'),
      updatedAt: Date.parse('2026-12-30T07:41:32Z'),
      stoppedAt: null,
      viewerAccess: 'owner',
    },
    messages: [
      {
        id: 'msg-1',
        sessionId: CHAT_SESSION_ID,
        role: 'user',
        content: 'Hello from my own machine',
        messageIndex: 0,
        createdAt: '2026-12-30T07:28:00Z',
      },
      {
        id: 'msg-2',
        sessionId: CHAT_SESSION_ID,
        role: 'assistant',
        content: 'READY',
        messageIndex: 1,
        createdAt: '2026-12-30T07:29:00Z',
      },
    ],
    state: makeIdleSessionState(),
    // services/session-sleep-teardown.ts: an idle slept chat's task.
    ownTask: {
      id: 'task-own-stop-1',
      status: 'sleeping',
      executionStep: null,
      errorMessage: null,
      outputBranch: 'sam/own-machine-stop',
      startedAt: '2026-12-30T07:28:00Z',
      workspaceId: null,
    },
  });
  await page.route('**/api/workspaces/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (path === `/api/workspaces/${WORKSPACE_ID}/stop` && method === 'POST') {
      if (stopAnswerDelayMs > 0) {
        // As on an own machine: Stop takes ~20 s to answer, and the chat's processes end first.
        server.stopPending = true;
        await new Promise((resolve) => setTimeout(resolve, stopAnswerDelayMs));
        server.stopPending = false;
      }
      server.stopAnsweredAt = Date.now();
      if (answer === 'sleeping') {
        server.deleted = true;
        return fulfill(route, SLEEPING_ANSWER);
      }
      if (answer === 'refused') return fulfill(route, REFUSAL, 409);
      server.stopping = true;
      return fulfill(route, { status: 'stopping' });
    }
    if (path === `/api/workspaces/${WORKSPACE_ID}`) {
      if (server.deleted) {
        server.workspaceReadsAfterStop += 1;
        return fulfill(route, { error: 'NOT_FOUND', message: 'Workspace not found' }, 404);
      }
      if (server.workspaceReadsFail) {
        server.failedWorkspaceReads += 1;
        return fulfill(route, { error: 'INTERNAL_ERROR', message: 'Workspace read failed' }, 500);
      }
      // As the API does: once an ordinary Stop is accepted, the workspace reads back stopping.
      return fulfill(route, workspace(server.stopping ? { status: 'stopping' } : {}));
    }
    if (path === `/api/workspaces/${WORKSPACE_ID}/agent-sessions`) return fulfill(route, []);
    return fulfill(route, {});
  });
  await page.route('**/api/workspace-connection/token', async (route) => {
    if (server.tokenGate) await server.tokenGate;
    return fulfill(route, {
      token: 'workspace-token',
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
      workspaceUrl: workspace().url,
    });
  });
  // Node detail is not under audit here; its unavailable state renders before the press.
  await page.route('**/api/nodes/**', (route) => fulfill(route, { error: 'NOT_FOUND' }, 404));
  await page.route(`**/workspaces/${WORKSPACE_ID}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/')) return route.fallback();
    if (HOST_READS.some((k) => path.endsWith(k))) {
      server.hostReads.push({ path, at: Date.now() });
      if (server.stopPending) server.hostReadsWhileStopPending.push(path);
    }
    if (path.endsWith('/agent-sessions')) return fulfill(route, { sessions: [] });
    if (path.endsWith('/events')) return fulfill(route, { events: [], nextCursor: null });
    // A valid answer, so the ports query holds data and only the resume can read it again.
    if (path.endsWith('/ports')) return fulfill(route, { state: 'ready', ports: [] });
    if (path.endsWith('/worktrees')) {
      if (route.request().method() === 'DELETE') {
        server.worktreeRemoved = new URL(route.request().url()).searchParams.get('path');
        return fulfill(route, { removed: server.worktreeRemoved });
      }
      if (server.worktreeRemoved) return fulfill(route, { error: 'UNAVAILABLE' }, 500);
      return fulfill(route, { worktrees: server.worktrees });
    }
    if (path.endsWith('/git/status'))
      return fulfill(route, { staged: [], unstaged: [], untracked: [] });
    return fulfill(route, {});
  });
  return server;
}

/** Presses the workspace Stop where it lives at this viewport (drawer on mobile). */
async function pressWorkspaceStop(page: Page) {
  if ((test.info().project.use.viewport?.width ?? 1280) < 768) {
    await page.getByRole('button', { name: 'Open workspace menu' }).click();
    await page
      .getByRole('dialog', { name: 'Workspace menu' })
      .getByRole('button', { name: 'Stop', exact: true })
      .click();
  } else {
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
  }
}

test.describe('Own-machine Stop: workspace page', () => {
  test('a sleeping answer opens the chat and never reads the deleted workspace', async ({
    page,
  }) => {
    // Waits 12 s on purpose (two workspace poll intervals); CI's default test limit is 15 s.
    test.setTimeout(45_000);
    // Everything that goes wrong after the press: console errors and failed API responses.
    let pressed = false;
    const consoleErrors: string[] = [];
    const failedResponses: string[] = [];
    page.on('console', (m) => {
      if (pressed && m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('response', (r) => {
      const path = new URL(r.url()).pathname;
      // Node reads are mocked as unavailable on purpose (see setupWorkspacePage).
      if (
        pressed &&
        r.status() >= 400 &&
        path.startsWith('/api/') &&
        !path.startsWith('/api/nodes/')
      )
        failedResponses.push(`${r.status()} ${path}`);
    });
    const server = await setupWorkspacePage(page, 'sleeping');
    await page.goto(`/workspaces/${WORKSPACE_ID}`);
    await expect(page.getByText('Running').first()).toBeVisible({ timeout: 10_000 });
    await screenshot(page, 'own-machine-stop-workspace-before');

    pressed = true;
    await pressWorkspaceStop(page);
    await page.waitForURL(`**/projects/${PROJECT_ID}/chat/${CHAT_SESSION_ID}`, { timeout: 10_000 });
    // Liveness: the chat rendered as sleeping, so the absence checks below are not a blank page.
    await expect(page.getByPlaceholder('Send a message to wake the agent...')).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByText('Hello from my own machine')).toBeVisible();

    await page.waitForTimeout(12_000); // more than two workspace poll intervals
    expect(server.workspaceReadsAfterStop).toBe(0);
    await expect(page.getByText('Workspace not found')).toHaveCount(0);
    expect(failedResponses).toEqual([]);
    // The mock server does not serve WebSockets or the skills list; those errors are the
    // harness's. What must not appear is a read of the deleted workspace. The live staging run
    // checks the whole console.
    // A browser 404 line names no URL; failedResponses above checks every API read by URL.
    expect(consoleErrors.filter((e) => /workspaces\/|Workspace not found/.test(e))).toEqual([]);
    await assertNoOverflow(page);
    await screenshot(page, 'own-machine-stop-chat-after');
  });

  test('while Stop waits for its answer, the page does not read the machine at all', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    // Longer than the git status poll (30 s) from the page opening, and than three ports and
    // events polls (10 s each), so a tick of every poll falls due while Stop waits.
    const server = await setupWorkspacePage(page, 'sleeping', 35_000);
    await page.goto(`/workspaces/${WORKSPACE_ID}`);
    await expect(page.getByText('Running').first()).toBeVisible({ timeout: 10_000 });
    // Liveness: the page really reads each of them before Stop, so an empty list below means
    // the reads paused, not that they never ran.
    await expect
      .poll(() => HOST_READS.every((k) => server.hostReads.some((r) => r.path.endsWith(k))), {
        timeout: 15_000,
      })
      .toBe(true);
    await pressWorkspaceStop(page);
    // Liveness: the Stop request is really waiting, so the count below covers that window.
    await expect.poll(() => server.stopPending, { timeout: 5_000 }).toBe(true);
    await page.waitForURL(`**/projects/${PROJECT_ID}/chat/${CHAT_SESSION_ID}`, { timeout: 60_000 });
    expect(server.hostReadsWhileStopPending).toEqual([]);
  });

  test('control: an ordinary answer keeps the workspace page, stopping', async ({ page }) => {
    await setupWorkspacePage(page, 'stopping');
    await page.goto(`/workspaces/${WORKSPACE_ID}`);
    await expect(page.getByText('Running').first()).toBeVisible({ timeout: 10_000 });
    await pressWorkspaceStop(page);
    await expect(page.getByText(/Stopping/).first()).toBeVisible({ timeout: 10_000 });
    expect(new URL(page.url()).pathname).toBe(`/workspaces/${WORKSPACE_ID}`);
    await assertNoOverflow(page);
    await screenshot(page, 'own-machine-stop-workspace-ordinary');
  });
});

// The longest refusal Stop gives (apps/api/src/services/own-machine-workspace-stop.ts).
const REFUSAL = {
  error: 'CONFLICT',
  message:
    'This chat has no agent session to save, so it cannot be stopped and kept. To end it on your ' +
    'machine without keeping it, delete its workspace.',
};

test.describe('Own-machine Stop: refused', () => {
  test('the reason stays on screen, wrapped, while the page keeps polling', async ({ page }) => {
    // Waits 12 s on purpose (two workspace poll intervals); CI's default test limit is 15 s.
    test.setTimeout(45_000);
    await setupWorkspacePage(page, 'refused');
    await page.goto(`/workspaces/${WORKSPACE_ID}`);
    await expect(page.getByText('Running').first()).toBeVisible({ timeout: 10_000 });
    await pressWorkspaceStop(page);
    const alert = page.getByRole('alert').filter({ hasText: 'delete its workspace' });
    await expect(alert).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(12_000); // more than two workspace poll intervals
    await expect(alert).toBeVisible();
    await expect(alert).toContainText(REFUSAL.message);
    // Wrapped, not cut off: the whole sentence fits inside the banner.
    const box = await alert.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
    await assertNoOverflow(page);
    await screenshot(page, 'own-machine-stop-refused');
    await alert.getByRole('button', { name: 'Dismiss error' }).click();
    await expect(alert).toHaveCount(0);
  });

  test('the reason stays through failed reads and the good read after them', async ({ page }) => {
    // Waits for several 5 s workspace polls; CI's default test limit is 15 s.
    test.setTimeout(60_000);
    const server = await setupWorkspacePage(page, 'refused');
    await page.goto(`/workspaces/${WORKSPACE_ID}`);
    await expect(page.getByText('Running').first()).toBeVisible({ timeout: 10_000 });
    await pressWorkspaceStop(page);
    const alert = page.getByRole('alert').filter({ hasText: 'delete its workspace' });
    await expect(alert).toBeVisible({ timeout: 10_000 });
    server.workspaceReadsFail = true;
    // Two failed reads, so the first one's effect on the page is settled.
    await expect.poll(() => server.failedWorkspaceReads, { timeout: 20_000 }).toBeGreaterThan(1);
    await expect(alert).toContainText(REFUSAL.message);
    await expect(page.getByText('Workspace read failed')).toHaveCount(0);
    await assertNoOverflow(page);
    await screenshot(page, 'own-machine-stop-refused-reads-fail');
    server.workspaceReadsFail = false;
    await page.waitForResponse(
      (r) => new URL(r.url()).pathname === `/api/workspaces/${WORKSPACE_ID}` && r.ok(),
      { timeout: 15_000 }
    );
    await page.waitForTimeout(500);
    await expect(alert).toContainText(REFUSAL.message);
  });

  test('Stop pressed before the page is connected: no machine read until Stop is answered', async ({
    page,
  }) => {
    test.setTimeout(45_000);
    const server = await setupWorkspacePage(page, 'refused', 5_000);
    let connect = () => {};
    server.tokenGate = new Promise((resolve) => {
      connect = resolve;
    });
    await page.goto(`/workspaces/${WORKSPACE_ID}`);
    await expect(page.getByText('Running').first()).toBeVisible({ timeout: 10_000 });
    await pressWorkspaceStop(page);
    await expect.poll(() => server.stopPending, { timeout: 5_000 }).toBe(true);
    const tokenAnswer = page.waitForResponse('**/api/workspace-connection/token');
    connect();
    await tokenAnswer;
    await page.waitForTimeout(1_000);
    expect(server.stopPending).toBe(true);
    await screenshot(page, 'own-machine-stop-early-waiting');
    await expect(page.getByRole('alert').filter({ hasText: 'delete its workspace' })).toBeVisible({
      timeout: 15_000,
    });
    expect(server.hostReadsWhileStopPending).toEqual([]);
    // Liveness: the token is used once Stop is refused, for every read of the machine.
    await expect
      .poll(() => HOST_READS.filter((k) => !server.hostReads.some((r) => r.path.endsWith(k))), {
        timeout: 4_000,
      })
      .toEqual([]);
    await assertNoOverflow(page);
    await screenshot(page, 'own-machine-stop-early-refused');
  });

  test('after a refusal that took a while, every machine read resumes at once', async ({
    page,
  }) => {
    test.setTimeout(45_000);
    const server = await setupWorkspacePage(page, 'refused', 5_000);
    await page.goto(`/workspaces/${WORKSPACE_ID}`);
    await expect(page.getByText('Running').first()).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(() => HOST_READS.every((k) => server.hostReads.some((r) => r.path.endsWith(k))), {
        timeout: 15_000,
      })
      .toBe(true);
    await pressWorkspaceStop(page);
    await expect.poll(() => server.stopPending, { timeout: 5_000 }).toBe(true);
    await expect(page.getByRole('alert').filter({ hasText: 'delete its workspace' })).toBeVisible({
      timeout: 15_000,
    });
    expect(server.hostReadsWhileStopPending).toEqual([]);
    // Each poll waits 10 s or more between ticks, so a read within 3 s of the answer is the
    // resume, not a tick that happened to fall due.
    await expect
      .poll(
        () =>
          RESUMED_AT_ONCE.filter(
            (k) =>
              !server.hostReads.some(
                (r) =>
                  r.path.endsWith(k) &&
                  r.at >= server.stopAnsweredAt &&
                  r.at <= server.stopAnsweredAt + 3_000
              )
          ),
        { timeout: 4_000 }
      )
      .toEqual([]);
  });
});

test.describe('Workspace page: removing a worktree', () => {
  test('it leaves the list even when the list cannot be read again', async ({ page }) => {
    test.setTimeout(45_000);
    const server = await setupWorkspacePage(page, 'refused');
    const long = `feature/${'a-very-long-branch-name-'.repeat(9)}end`;
    server.worktrees = [
      { path: '/workspaces/repo', branch: 'main', headCommit: 'abc1234', isPrimary: true },
      { path: '/workspaces/repo-wt-long', branch: long, headCommit: 'abc1235', isPrimary: false },
      ...Array.from({ length: 30 }, (_, i) => ({
        path: `/workspaces/repo-wt-${i}`,
        branch: `feature/worktree-${i}`,
        headCommit: 'abc1236',
        isPrimary: false,
      })),
    ].map((w) => ({ ...w, isDirty: false, dirtyFileCount: 0 }));
    page.on('dialog', (dialog) => void dialog.accept());
    await page.goto(`/workspaces/${WORKSPACE_ID}`);
    await page.getByRole('button', { name: /Switch worktree/ }).click({ timeout: 10_000 });
    const remove = page.getByRole('button', { name: `Remove ${long}`, exact: true });
    // Fully in view: a long branch name must not push the button out of the menu.
    await expect(remove).toBeInViewport({ ratio: 1 });
    await screenshot(page, 'workspace-worktree-remove-before');
    await remove.click();
    await expect.poll(() => server.worktreeRemoved).toBe('/workspaces/repo-wt-long');
    await expect(remove).toHaveCount(0);
    // Liveness: the rest of the list is still there after the failed read.
    await expect(page.getByRole('button', { name: /^Remove feature\/worktree-/ })).toHaveCount(30);
    await assertNoOverflow(page);
    await screenshot(page, 'workspace-worktree-remove-after');
  });
});

test.describe('Own-machine Stop: node page', () => {
  for (const answer of ['sleeping', 'stopping'] as const) {
    test(`Stop from the workspace card: ${answer}`, async ({ page }) => {
      await setup(page, { nodes: [ownNode()], machines: [machine()] });
      let listed = [workspace({ nodeId: 'node-own' })];
      // Registered after the fixture's catch-all, so it wins for these paths.
      await page.route('**/api/workspaces**', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === `/api/workspaces/${WORKSPACE_ID}/stop`) {
          if (answer === 'sleeping') {
            listed = [];
            return fulfill(route, SLEEPING_ANSWER);
          }
          listed = [workspace({ nodeId: 'node-own', status: 'stopping' })];
          return fulfill(route, { status: 'stopping' });
        }
        return fulfill(route, listed);
      });
      await page.goto('/nodes/node-own');
      const actions = page.getByRole('button', { name: `Actions for ${LONG_NAME}` });
      await expect(actions).toBeVisible({ timeout: 10_000 });
      await screenshot(page, `own-machine-stop-node-${answer}-before`);

      await actions.click();
      await page.getByRole('menuitem', { name: 'Stop' }).click();
      if (answer === 'sleeping') {
        await expect(
          page.getByText('Chat saved. It sleeps until you send it a message.')
        ).toBeVisible();
        await expect(actions).toHaveCount(0);
      } else {
        await expect(page.getByText('Workspace stopping')).toBeVisible();
        await expect(actions).toBeVisible();
      }
      await assertNoOverflow(page);
      await screenshot(page, `own-machine-stop-node-${answer}-after`);
    });
  }
});
