/**
 * Visual + behavioural audit for the session tool rail, against the REAL project chat.
 *
 * The rail replaces the collapsed session-header disclosure as the home for the
 * session's controls. Before this change all seven of Files/Git/Workspace/Timeline/
 * Comments/Report/Complete lived inside that disclosure and Retry/Fork were unlabeled
 * icons in the title row — nine controls behind one 14px chevron.
 *
 * Everything here drives the real production controls; nothing sets rail state directly
 * (`.claude/rules/62-tests-must-observe-the-real-trigger.md`).
 */
import { expect, type Page, type Route, test } from '@playwright/test';

import {
  assertNoClippedOverflow,
  assertNoOverflow,
  expectTheme,
  makeMockUser,
  screenshot,
  seedTheme,
} from './audit-helpers';
import { buildResourceScenario, type ResourceScenarioId } from './resource-timeline-scenarios';

const PROJECT_ID = 'proj-rail-1';
const SESSION_ID = 'cs-rail-1';
const WORKSPACE_ID = 'ws-rail-1';
const STORAGE_KEY = 'sam-session-tool-strip-mode';

const MOCK_USER = makeMockUser({
  email: 'rail@example.com',
  name: 'Rail Tester',
  role: 'superadmin',
  sessionId: 'session-rail-1',
  userId: 'user-rail-1',
});

const MOCK_PROJECT = {
  id: PROJECT_ID,
  name: 'Tool Rail Project',
  repository: 'testuser/test-repo',
  defaultBranch: 'main',
  userId: MOCK_USER.user.id,
  githubInstallationId: 'inst-1',
  defaultVmSize: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const NOW = Date.now();

const LONG_TOPIC =
  'Identify the source and purpose of every running task, then reconcile the supersession ledger against the ProjectData Durable Object so the active-agent count stops reporting ten times the real compute';

interface SessionOptions {
  long?: boolean;
  /** `active` exposes Files/Git/Workspace; other states do not. */
  state?: 'active' | 'sleeping';
  workspaceId?: string | null;
  taskStatus?: string;
}

function makeChatSession(options: SessionOptions = {}) {
  const {
    long = false,
    state = 'active',
    workspaceId = WORKSPACE_ID,
    taskStatus = 'in_progress',
  } = options;
  return {
    id: SESSION_ID,
    projectId: PROJECT_ID,
    // `deriveSessionState` reads status + isIdle + agentCompletedAt. A non-active status
    // is what actually produces the `sleeping` state; an earlier version of this file had
    // `state === 'sleeping' ? 'active' : 'active'` — identical branches — so the sleeping
    // scenario silently exercised `idle` instead.
    status: state === 'sleeping' ? 'sleeping' : 'active',
    topic: long ? LONG_TOPIC : 'Identify source and purpose of running tasks',
    workspaceId,
    agentSessionId: 'as-rail-1',
    isIdle: state === 'sleeping',
    isMine: true,
    agentCompletedAt: state === 'sleeping' ? NOW - 600_000 : null,
    messageCount: 4,
    startedAt: NOW - 3_600_000,
    endedAt: null,
    taskId: 'task-rail-1',
    task: {
      id: 'task-rail-1',
      status: taskStatus,
      title: 'Identify running tasks',
      outputBranch: 'sam/layered-resource-management',
      outputPrUrl: 'https://github.com/testuser/test-repo/pull/1974',
      errorMessage: null,
      outputSummary: null,
      taskMode: 'conversation',
    },
    createdAt: '2026-08-30T10:00:00Z',
    updatedAt: '2026-08-30T10:00:00Z',
  };
}

const LONG_TOKEN =
  'sam/layered-resource-management-with-an-extremely-long-branch-name-that-will-not-wrap-0123456789';

/** Enough messages to overflow any test viewport, so the scroll-to-bottom button appears. */
function makeManyMessages(count = 60) {
  return {
    messages: Array.from({ length: count }, (_, i) => ({
      id: `bulk-${i}`,
      sessionId: SESSION_ID,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Message ${i}: ${'context that makes this bubble tall enough to scroll. '.repeat(3)}`,
      toolMetadata: null,
      createdAt: NOW - (count - i) * 10_000,
    })),
    hasMore: false,
  };
}

function makeMessages(long = false) {
  return {
    messages: [
      {
        id: 'msg-1',
        sessionId: SESSION_ID,
        role: 'user',
        content:
          'Where did the running tasks come from, and what is each one actually doing right now?',
        toolMetadata: null,
        createdAt: NOW - 600_000,
      },
      {
        id: 'msg-2',
        sessionId: SESSION_ID,
        role: 'assistant',
        content: long
          ? `Both Wave 1 tasks are done and their commits are on \`${LONG_TOKEN}\`.\n\nSee https://github.com/testuser/test-repo/blob/main/apps/api/src/durable-objects/project-data/knowledge.ts#L128-L214`
          : 'Both Wave 1 tasks are done and their commits are on `sam/layered-resource-management`.',
        toolMetadata: null,
        createdAt: NOW - 590_000,
      },
      {
        id: 'msg-3',
        sessionId: SESSION_ID,
        role: 'user',
        content: 'Good — dispatch Wave 2 when you can.',
        toolMetadata: null,
        createdAt: NOW - 300_000,
      },
      {
        id: 'msg-4',
        sessionId: SESSION_ID,
        role: 'assistant',
        content: 'Wave 2 dispatched. The next implementation task is actively running.',
        toolMetadata: null,
        createdAt: NOW - 290_000,
      },
    ],
    hasMore: false,
  };
}

interface MockOptions extends SessionOptions {
  /** Seeds the persisted strip mode before the app boots. */
  mode?: 'icons' | 'labels' | 'hidden';
  reportEnabled?: boolean;
  messagesLong?: boolean;
  empty?: boolean;
  /** Seeds a long conversation so the scroll-to-bottom button can actually appear. */
  manyMessages?: boolean;
  /** Which synthetic resource history the Resources drawer reads. */
  resourceScenario?: ResourceScenarioId;
}

async function setupMocks(page: Page, options: MockOptions = {}) {
  const {
    mode,
    reportEnabled = true,
    messagesLong = false,
    empty = false,
    manyMessages = false,
    resourceScenario = 'overnight',
  } = options;
  const resources = buildResourceScenario(resourceScenario, SESSION_ID, NOW);
  const resourceTimelinePath = `/api/projects/${PROJECT_ID}/sessions/${SESSION_ID}/resource-timeline`;

  await page.addInitScript(
    ({ userId, storageKey, seededMode }) => {
      window.localStorage.setItem(`sam-onboarding-wizard-dismissed-${userId}`, 'true');
      if (seededMode) window.localStorage.setItem(storageKey, seededMode);
    },
    {
      userId: MOCK_USER.user.id,
      storageKey: STORAGE_KEY,
      seededMode: mode ?? '',
    }
  );

  const session = makeChatSession(options);
  const messages = empty
    ? { messages: [], hasMore: false }
    : manyMessages
      ? makeManyMessages()
      : makeMessages(messagesLong);
  const state = { activity: 'idle', activityAt: NOW, statusError: null, currentPlan: null };

  await page.route('**/api/**', async (route: Route) => {
    const url = route.request().url();
    const { pathname } = new URL(url);

    if (pathname.endsWith('/ws') || url.includes('websocket')) {
      await route.abort();
      return;
    }
    if (pathname === '/api/auth/session' || pathname === '/api/auth/get-session') {
      await route.fulfill({ json: MOCK_USER });
      return;
    }
    if (pathname === '/api/projects') {
      await route.fulfill({ json: { projects: [MOCK_PROJECT], nextCursor: null } });
      return;
    }
    if (pathname === `/api/projects/${PROJECT_ID}`) {
      await route.fulfill({ json: MOCK_PROJECT });
      return;
    }
    if (pathname === '/api/report-issue/config') {
      await route.fulfill({ json: { enabled: reportEnabled } });
      return;
    }
    if (pathname === `/api/projects/${PROJECT_ID}/sessions/${SESSION_ID}/messages`) {
      await route.fulfill({ json: messages });
      return;
    }
    /*
     * Linked work, with real data rather than the catch-all's `{}`.
     *
     * The header's "Working on" chip and the rail's Related badge both read this, so without a
     * fixture here this file would only ever exercise the degrades-to-empty path — and its
     * overflow assertions, which are the point of the file, would never see the chip the header
     * grows when a chat is linked to an idea with a long title.
     */
    if (pathname === `/api/projects/${PROJECT_ID}/sessions/${SESSION_ID}/links`) {
      await route.fulfill({
        json: {
          ideas: {
            items: [
              {
                ideaId: 'idea-rail-1',
                title: options.long ? LONG_TOPIC : 'Layered resource management',
                status: 'draft',
                relations: ['works_on'],
              },
            ],
            total: 1,
            truncated: false,
            totalIsLowerBound: false,
          },
          files: { items: [], total: 0, truncated: false, totalIsLowerBound: false },
          pullRequests: {
            items: [
              {
                url: 'https://github.com/testuser/test-repo/pull/1974',
                number: 1974,
                source: 'task_output',
                bySessionId: SESSION_ID,
                state: null,
              },
            ],
            total: 1,
            truncated: false,
            totalIsLowerBound: false,
          },
        },
      });
      return;
    }

    if (pathname === resourceTimelinePath) {
      await route.fulfill({ json: resources.index });
      return;
    }
    if (pathname.startsWith(`${resourceTimelinePath}/chunks/`)) {
      const chunk = resources.chunks.get(
        decodeURIComponent(pathname.slice(resourceTimelinePath.length + 8))
      );
      await route.fulfill(chunk ? { json: chunk } : { status: 404, json: { error: 'NOT_FOUND' } });
      return;
    }
    if (pathname === `/api/projects/${PROJECT_ID}/sessions/${SESSION_ID}/state`) {
      await route.fulfill({ json: state });
      return;
    }
    if (pathname === `/api/projects/${PROJECT_ID}/sessions/${SESSION_ID}`) {
      await route.fulfill({
        json: { session, messages: messages.messages, hasMore: false, state },
      });
      return;
    }
    if (pathname === `/api/projects/${PROJECT_ID}/sessions`) {
      await route.fulfill({ json: { sessions: [session], total: 1 } });
      return;
    }
    if (pathname === `/api/workspaces/${WORKSPACE_ID}`) {
      await route.fulfill({
        json: {
          id: WORKSPACE_ID,
          nodeId: 'node-rail-1',
          projectId: PROJECT_ID,
          name: 'tool-rail',
          repository: 'testuser/test-repo',
          branch: 'sam/chat-session-tool-rail',
          status: 'running',
          vmSize: 'medium',
          vmLocation: 'nbg1',
          workspaceProfile: 'lightweight',
          vmIp: '203.0.113.42',
          lastActivityAt: new Date(NOW - 60_000).toISOString(),
          errorMessage: null,
          createdAt: new Date(NOW - 3_600_000).toISOString(),
          updatedAt: new Date(NOW - 60_000).toISOString(),
          chatSessionId: SESSION_ID,
        },
      });
      return;
    }
    // The workspace mock carries `nodeId: 'node-rail-1'`, so the details panel fetches
    // this. Without it the request fell through to `{}` and the Node row rendered blank,
    // which is why the infrastructure block was never visible in any screenshot.
    if (pathname === '/api/nodes/node-rail-1') {
      await route.fulfill({
        json: {
          id: 'node-rail-1',
          name: 'rail-node-alpha',
          healthStatus: 'healthy',
          cloudProvider: 'hetzner',
          status: 'running',
        },
      });
      return;
    }
    if (pathname === '/api/nodes' || pathname === '/api/credentials') {
      await route.fulfill({ json: [] });
      return;
    }
    if (pathname === '/api/credentials/agent') {
      await route.fulfill({ json: { credentials: [] } });
      return;
    }
    if (pathname === '/api/notifications') {
      await route.fulfill({ json: [] });
      return;
    }
    if (pathname === '/api/notifications/preferences') {
      await route.fulfill({ json: { email: false, push: false } });
      return;
    }
    if (pathname === `/api/projects/${PROJECT_ID}/credential-attribution-health`) {
      await route.fulfill({ json: { healthy: true } });
      return;
    }
    if (pathname === '/api/chats') {
      await route.fulfill({ json: { sessions: [], total: 0 } });
      return;
    }
    if (pathname === '/api/github/installations') {
      await route.fulfill({ json: [] });
      return;
    }
    if (pathname === '/api/agents') {
      await route.fulfill({ json: { agents: [] } });
      return;
    }
    if (pathname === `/api/projects/${PROJECT_ID}/agent-profiles`) {
      await route.fulfill({ json: { items: [] } });
      return;
    }
    if (pathname === `/api/projects/${PROJECT_ID}/tasks`) {
      await route.fulfill({ json: { tasks: [], nextCursor: null } });
      return;
    }
    await route.fulfill({ json: {} });
  });
}

async function openChat(page: Page, options: MockOptions = {}) {
  await setupMocks(page, options);
  await page.goto(`/projects/${PROJECT_ID}/chat/${SESSION_ID}`);
  // Liveness: a crashed page has no rail and no overflow, so every other assertion in
  // this file would pass vacuously without this. In `hidden` mode the rail collapses to
  // its pull-tab, so wait for whichever form this scenario expects.
  await expect(page.getByText('Something went wrong')).toHaveCount(0);
  const anchor =
    options.mode === 'hidden'
      ? page.getByTestId('session-tool-rail-tab')
      : page.getByTestId('session-tool-details');
  await expect(anchor.first()).toBeVisible({ timeout: 15_000 });
  // Render settle before capture, mandated by `.claude/rules/17-ui-visual-testing.md`
  // ("wait at least 500ms after navigation before capturing"). This is a deliberate
  // fixed wait: CSS transitions have no completion event to await on.
  await page.waitForTimeout(600);
}

async function capture(page: Page, name: string) {
  await screenshot(page, name);
  await assertNoOverflow(page);
  await assertNoClippedOverflow(page);
}

type MatrixViewport = 'mobile' | 'desktop';

async function assertDetailsInfrastructure(page: Page, viewport: MatrixViewport) {
  await openChat(page, { state: 'active' });
  await page.getByTestId('session-tool-details').click();
  await expect(page.getByText('References')).toBeVisible();
  await expect(page.getByText('Loading infrastructure details...')).toHaveCount(0);

  // The details render inline in the desktop header and in the session-info sheet on a phone.
  const header = page.getByTestId('session-header-details');
  await expect(header.getByText('Workspace:')).toBeVisible();
  await expect(header.getByText('tool-rail')).toBeVisible();
  await expect(header.locator('a[href*="/workspaces/"]')).toHaveCount(0);

  const nodeLink = header.locator('a[href="/nodes/node-rail-1"]');
  await expect(nodeLink).toHaveText('rail-node-alpha');
  await expect(nodeLink).toBeVisible();
  await nodeLink.scrollIntoViewIfNeeded();

  await capture(page, `details-infrastructure-${viewport}-dark`);
}

test.describe('Session tool rail — discoverability', () => {
  test('every control is reachable without opening any disclosure', async ({ page }) => {
    await openChat(page, { state: 'active' });

    // This is the whole point of the change: every control on first paint.
    for (const id of [
      'files',
      'git',
      'timeline',
      'resources',
      'automation',
      'comments',
      'retry',
      'fork',
      'report',
      'complete',
      'details',
    ]) {
      await expect(page.getByTestId(`session-tool-${id}`)).toBeVisible();
    }

    // And the details panel is still shut — nothing was expanded to get here.
    await expect(page.getByText('References')).toHaveCount(0);

    await capture(page, 'tool-rail-active-icons');
  });

  test('icon-only controls carry full-sentence accessible names', async ({ page }) => {
    await openChat(page, { state: 'active' });

    // An unlabeled icon is exactly the problem being fixed. In icon mode the glyph is
    // the entire visible affordance, so the accessible name has to carry the meaning.
    for (const [id, name] of [
      ['files', 'Browse workspace files'],
      ['git', 'Review uncommitted changes'],
      ['timeline', 'Jump through session history'],
      ['resources', 'Inspect session CPU, memory, I/O and tool-window correlation'],
      ['automation', 'What this chat waits for, and reminders'],
      ['comments', 'Open comment threads on this session'],
      ['retry', 'Retry — re-run this task'],
      ['fork', 'Fork — start a new task from this session'],
      ['report', 'Report an issue with this session'],
      ['complete', 'Mark this task complete'],
      ['details', 'Show session details, IDs and infrastructure'],
    ] as const) {
      await expect(page.getByTestId(`session-tool-${id}`)).toHaveAttribute('aria-label', name);
    }
  });

  test('Report, Complete and Details stay pinned above the fold', async ({ page }) => {
    // These three are the reason the rail exists (Details replaces the old chevron) and
    // the way a task ends (Complete). On a short viewport with all ten tools they were
    // the first to fall below an easily-missed internal scroll, so they are pinned in a
    // non-scrolling footer. Assert they are genuinely on screen, not merely in the DOM.
    await openChat(page, { state: 'active' });

    const viewportHeight = page.viewportSize()?.height ?? 0;
    for (const id of ['report', 'complete', 'details']) {
      const tool = page.getByTestId(`session-tool-${id}`);
      await expect(tool).toBeInViewport();
      const box = await tool.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height).toBeLessThanOrEqual(viewportHeight);
    }

    // And they live outside the scroller, so scrolling it cannot move them.
    await expect(page.getByTestId('session-tool-rail-pinned')).toBeVisible();
    const before = await page.getByTestId('session-tool-details').boundingBox();
    await page
      .getByTestId('session-tool-rail-scroller')
      .evaluate((el) => (el.scrollTop = el.scrollHeight));
    const after = await page.getByTestId('session-tool-details').boundingBox();
    expect(after!.y).toBeCloseTo(before!.y, 0);
  });

  test('a sleeping session hides the workspace-bound tools but keeps the rest', async ({
    page,
  }) => {
    await openChat(page, { state: 'sleeping' });

    await expect(page.getByTestId('session-tool-files')).toHaveCount(0);
    await expect(page.getByTestId('session-tool-git')).toHaveCount(0);
    // Liveness beside those absences.
    await expect(page.getByTestId('session-tool-timeline')).toBeVisible();
    await expect(page.getByTestId('session-tool-comments')).toBeVisible();

    await capture(page, 'tool-rail-sleeping-icons');
  });
});

test.describe('Session tool rail — expand and contract', () => {
  test('cycles icons → labels → hidden → icons through its own control', async ({ page }) => {
    await openChat(page, { state: 'active' });

    const rail = page.getByTestId('session-tool-rail');
    await expect(rail).toHaveAttribute('data-mode', 'icons');
    // Icon mode shows no label text.
    await expect(page.getByTestId('session-tool-timeline')).not.toContainText('Timeline');

    await page.getByTestId('session-tool-rail-cycle').click();
    await expect(rail).toHaveAttribute('data-mode', 'labels');
    await expect(page.getByTestId('session-tool-timeline')).toContainText('Timeline');
    await capture(page, 'tool-rail-active-labels');

    await page.getByTestId('session-tool-rail-cycle').click();
    await expect(rail).toHaveCount(0);
    await expect(page.getByTestId('session-tool-rail-tab')).toBeVisible();
    await capture(page, 'tool-rail-active-hidden');

    await page.getByTestId('session-tool-rail-tab').click();
    await expect(page.getByTestId('session-tool-rail')).toHaveAttribute('data-mode', 'icons');
  });

  test('remembers the chosen mode across a reload', async ({ page }) => {
    await openChat(page, { state: 'active' });
    await page.getByTestId('session-tool-rail-cycle').click();
    await expect(page.getByTestId('session-tool-rail')).toHaveAttribute('data-mode', 'labels');

    await page.reload();
    await expect(page.getByTestId('session-tool-rail')).toHaveAttribute('data-mode', 'labels', {
      timeout: 15_000,
    });
  });

  test('hidden mode still exposes a labelled pull-tab', async ({ page }) => {
    await openChat(page, { state: 'active', mode: 'hidden' });
    const tab = page.getByTestId('session-tool-rail-tab');
    await expect(tab).toBeVisible();
    await expect(tab).toHaveAttribute('aria-label', /activate for icons only/i);
  });
});

test.describe('Session tool rail — layout', () => {
  test('labels overlay on mobile and push on desktop', async ({ page }) => {
    // A 158px labels rail is 42% of a 375px viewport. Left pushing, it collapsed message
    // bubbles to ~200px with code spans breaking mid-token, so on mobile it floats
    // instead. Asserting the reserved gutter — not just "the rail is visible" — is what
    // makes this discriminating.
    await openChat(page, { state: 'active', mode: 'labels' });

    // The rail's own wrapper IS the reserved slot; the panel inside it can be wider.
    const measured = await page.evaluate(() => {
      const rail = document.querySelector('[data-testid="session-tool-rail"]');
      const slot = rail?.parentElement;
      if (!rail || !slot) return null;
      return {
        slot: slot.getBoundingClientRect().width,
        panel: rail.getBoundingClientRect().width,
      };
    });

    // Guard the measurement itself: an earlier version read a since-removed spacer and
    // silently returned -1, which passed the mobile branch for the wrong reason.
    expect(measured).not.toBeNull();
    expect(measured!.panel).toBeGreaterThan(150); // labels panel is full width everywhere

    const width = page.viewportSize()?.width ?? 0;
    if (width <= 767) {
      // Slot narrower than the panel ⇒ the panel floats over the conversation.
      expect(measured!.slot).toBeLessThan(80);
      expect(measured!.slot).toBeLessThan(measured!.panel);
    } else {
      // Slot equals the panel ⇒ the conversation is pushed, nothing is covered.
      expect(measured!.slot).toBeGreaterThan(150);
      expect(measured!.slot).toBeCloseTo(measured!.panel, 0);
    }
  });

  test('survives an expanded session-details panel', async ({ page }) => {
    await openChat(page, { state: 'active' });
    await page.getByTestId('session-tool-details').click();
    await expect(page.getByText('References')).toBeVisible();

    // The details panel makes the header slab tall (it scrolls itself past 45vh). The rail
    // must stay on screen with usable height. Assert coordinates, not `toBeVisible()` — an
    // element parked below the fold still counts as "visible" to Playwright.
    const box = await page.getByTestId('session-tool-rail').boundingBox();
    const viewportHeight = page.viewportSize()?.height ?? 0;
    expect(box).not.toBeNull();
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewportHeight);
    expect(box!.height).toBeGreaterThan(80);

    // The header (and its details panel) must stop where the rail starts. The header is
    // absolutely positioned inside the chat column, so if the gutter spacer ever stops
    // narrowing that column the panel would silently slide under the rail.
    // The header (and its details panel) must stop where the rail starts. The header is
    // absolutely positioned inside the chat column; if that column ever stops being
    // narrowed by the rail's slot, the panel silently slides under the rail. Screenshots
    // do not reveal this — only measuring the two edges does.
    // SAM Glass: the header slab and the rail never overlap — beside it on desktop (separate
    // panes), above it on a phone (the rail lives in the conversation pane below).
    const headerBox = await page.getByTestId('session-header').boundingBox();
    expect(headerBox).not.toBeNull();
    const beside = headerBox!.x + headerBox!.width <= box!.x + 1;
    const above = headerBox!.y + headerBox!.height <= box!.y + 1;
    expect(beside || above).toBe(true);

    await capture(page, 'tool-rail-details-open');
  });

  test('long titles and unbroken tokens do not overflow', async ({ page }) => {
    await openChat(page, { state: 'active', long: true, messagesLong: true });
    await capture(page, 'tool-rail-long-content');
  });

  test('renders correctly in light theme', async ({ page }) => {
    // The rail's chrome colours must come from the theme-aware `--sam-chrome-accent-*`
    // family, not frozen dark-mode literals. Without this pass a light-theme user would
    // get the dark green border against a light surface and nothing would catch it.
    await seedTheme(page, 'light');
    await openChat(page, { state: 'active' });
    await expectTheme(page, 'light');
    await expect(page.getByTestId('session-tool-rail')).toBeVisible();
    await capture(page, 'tool-rail-light-theme');
  });

  test('renders over an empty conversation', async ({ page }) => {
    await openChat(page, { state: 'active', empty: true });
    await expect(page.getByTestId('session-tool-details')).toBeVisible();
    await capture(page, 'tool-rail-empty-conversation');
  });

  test('every tool stays reachable when the rail overflows', async ({ page }) => {
    // Ten tools plus the wake/reconnect banners overflow a short viewport. Seeding a long
    // conversation is not what causes it — the banners and viewport height are — so the
    // test asserts the overflow actually happened before trusting the reachability
    // checks below. Without that guard this test is vacuous on any viewport tall enough
    // to fit the rail, which is most of them.
    await openChat(page, { state: 'active' });

    const list = page.getByTestId('session-tool-rail-scroller');
    const metrics = await list.evaluate((el) => ({
      overflowY: getComputedStyle(el).overflowY,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));

    // The list must be a real scroller, never clipped — that part holds at every size.
    expect(['auto', 'scroll']).toContain(metrics.overflowY);

    if (metrics.scrollHeight <= metrics.clientHeight) {
      // Everything fits: nothing to scroll to, so assert the strong property instead —
      // every tool is already on screen.
      for (const id of ['files', 'git', 'timeline', 'automation']) {
        await expect(page.getByTestId(`session-tool-${id}`)).toBeInViewport();
      }
      return;
    }

    // Report/Complete/Details are pinned outside this scroller — covered separately by
    // 'Report, Complete and Details stay pinned above the fold'.
    for (const id of ['files', 'git', 'timeline', 'automation']) {
      const tool = page.getByTestId(`session-tool-${id}`);
      await tool.scrollIntoViewIfNeeded();
      await expect(tool).toBeInViewport();
    }
  });

  test('does not collide with the scroll-to-bottom button', async ({ page }) => {
    // The conversation must be long enough to scroll AND scrolled away from the bottom,
    // or `showScrollButton` never flips and the button never renders. An earlier version
    // of this test guarded on `isVisible()` with a short conversation, so the guard was
    // always false and the test executed ZERO assertions on every viewport.
    await openChat(page, { state: 'active', manyMessages: true });
    await page.getByTestId('session-tool-rail').waitFor();
    await page.evaluate(() => {
      const scroller = document.querySelector('[data-sam-conversation-scroller="true"]');
      if (scroller) scroller.scrollTop = 0;
    });

    const scrollBtn = page.getByRole('button', { name: 'Scroll to bottom' });
    await expect(scrollBtn).toBeVisible({ timeout: 10_000 });

    const scrollBox = await scrollBtn.boundingBox();
    const railBox = await page.getByTestId('session-tool-rail').boundingBox();
    expect(scrollBox).not.toBeNull();
    expect(railBox).not.toBeNull();
    // The scroll button lives inside the chat column, which the rail's slot narrows, so
    // its right edge must stay left of the rail.
    expect(scrollBox!.x + scrollBox!.width).toBeLessThanOrEqual(railBox!.x + 1);
  });
});

test.describe('Session tool rail — actions', () => {
  test('Report opens the report dialog', async ({ page }) => {
    await openChat(page, { state: 'active', reportEnabled: true });
    await page.getByTestId('session-tool-report').click();
    await expect(page.getByRole('dialog', { name: 'Report an issue' })).toBeVisible();
  });

  test('Report is absent when the platform disables it', async ({ page }) => {
    await openChat(page, { state: 'active', reportEnabled: false });
    await expect(page.getByTestId('session-tool-report')).toHaveCount(0);
    await expect(page.getByTestId('session-tool-details')).toBeVisible();
  });

  test('Complete asks for confirmation before mutating', async ({ page }) => {
    await openChat(page, { state: 'active' });
    await page.getByTestId('session-tool-complete').click();
    await expect(page.getByText('Mark task as complete?')).toBeVisible();
  });

  test('Complete is absent for an already-completed task', async ({ page }) => {
    await openChat(page, { state: 'active', taskStatus: 'completed' });
    await expect(page.getByTestId('session-tool-complete')).toHaveCount(0);
    await expect(page.getByTestId('session-tool-details')).toBeVisible();
  });

  test('Timeline opens the timeline drawer', async ({ page }) => {
    await openChat(page, { state: 'active' });
    await page.getByTestId('session-tool-timeline').click();
    await expect(page.getByRole('dialog', { name: 'Session timeline' })).toBeVisible();
  });

  /*
   * The rail must not offer a route into the workspace view. Workspaces are an
   * implementation detail — the page survives for debugging, but nothing in the chat
   * should navigate a user to it.
   *
   * Asserting the absence of the old testid alone would pass if the tool were merely
   * renamed, so this also asserts that NO control in the rail carries a workspace href,
   * with a liveness check that the rail rendered its other tools at all.
   */
  test('the rail offers no route into the workspace view', async ({ page }) => {
    await openChat(page, { state: 'active' });
    await expect(page.getByTestId('session-tool-details')).toBeVisible();

    await expect(page.getByTestId('session-tool-workspace')).toHaveCount(0);
    const railLinks = page.locator('[data-testid="session-tool-rail"] a[href*="/workspaces/"]');
    await expect(railLinks).toHaveCount(0);
  });

  test('Details shows the workspace as plain text and the node as the link', async ({ page }) => {
    await assertDetailsInfrastructure(page, 'mobile');
  });
});

/*
 * ── COMPARISON MATRIX — REMOVE WITH THE REVIEW KNOB ──────────────────────────────────
 *
 * Screenshots the collapsed-tab placements side by side, in both themes, at both
 * viewports, so a placement can be chosen from evidence rather than argument.
 *
 * It also carries the assertion the original audit was missing. That audit asserted the
 * tab was `toBeVisible()`, which it always was — an element half-buried under the
 * floating header is still "visible" to Playwright. What it never asserted was that the
 * tab does not OVERLAP the header, which is the actual defect: the shipped `top`
 * placement anchors the tab 12px down while the header is `absolute top-0` and 150-210px
 * tall, so they collide on every session.
 */
async function tabHeaderOverlap(page: Page): Promise<number> {
  // Liveness before measurement: a vanished tab has no bounding box, and returning a
  // sentinel would let `expect(overlap).toBe(0)` pass for a rail that never rendered.
  await expect(page.getByTestId('session-tool-rail-tab')).toBeVisible();
  await expect(page.getByTestId('session-header')).toBeVisible();
  const tab = await page.getByTestId('session-tool-rail-tab').boundingBox();
  const header = await page.getByTestId('session-header').boundingBox();
  if (!tab || !header) throw new Error('tab or header has no bounding box');
  const vertical =
    Math.min(tab.y + tab.height, header.y + header.height) - Math.max(tab.y, header.y);
  const horizontal =
    Math.min(tab.x + tab.width, header.x + header.width) - Math.max(tab.x, header.x);
  // Vertical overlap alone is the interesting number: the two are both flush right, so
  // any shared vertical band means they are stacked on the same strip of screen.
  return vertical > 0 && horizontal > -8 ? Math.round(vertical) : 0;
}

type MatrixTheme = 'dark' | 'light';
type RailMatrixMode = NonNullable<MockOptions['mode']>;

async function openMatrixCase(
  page: Page,
  theme: MatrixTheme,
  mode: RailMatrixMode,
  options: Pick<MockOptions, 'long' | 'manyMessages'> = {}
) {
  await seedTheme(page, theme);
  await openChat(page, { state: 'active', mode, ...options });
}

async function railBoxShadow(page: Page): Promise<string> {
  const rail = page.getByTestId('session-tool-rail');
  await expect(rail).toBeVisible();
  return rail.evaluate((el) => getComputedStyle(el).boxShadow);
}

async function expectRailElevation(page: Page, expected: 'raised' | 'flat') {
  const shadow = await railBoxShadow(page);
  if (expected === 'raised') {
    expect(shadow).not.toBe('none');
    expect(shadow).not.toBe('');
    return;
  }
  expect(shadow).toBe('none');
}

function registerSharedMatrixCases(theme: MatrixTheme, viewport: MatrixViewport) {
  const suffix = `${viewport}-${theme}`;

  test('hidden tab clears the header', async ({ page }) => {
    await openMatrixCase(page, theme, 'hidden');
    // The `top` anchor was the discriminating control that proved `tabHeaderOverlap`
    // can detect a collision (it returned >0 for `top`). Now that `lower` is the only
    // placement, the helper's validity rests on that prior verification.
    expect(await tabHeaderOverlap(page)).toBe(0);
    await capture(page, `variant-tab-hidden-${suffix}`);
  });

  test('icons bar — a pane of its own on desktop, flat inside the conversation on a phone', async ({
    page,
  }) => {
    await openMatrixCase(page, theme, 'icons');
    // SAM Glass: on desktop the rail is its own pane beside the conversation column, and
    // every pane floats over the void with depth. On a phone it lives inside the
    // conversation pane, so it is flat there and a hairline sets it apart.
    await expectRailElevation(page, viewport === 'desktop' ? 'raised' : 'flat');
    await capture(page, `variant-bar-icons-${suffix}`);
  });
}

for (const theme of ['dark', 'light'] as const) {
  test.describe(`Tab placement matrix — mobile / ${theme}`, () => {
    // Pinned like the desktop matrix below, so the mobile cases stay mobile when the spec
    // runs under a desktop project (labels mode only overlays on a phone).
    test.use({ viewport: { width: 375, height: 667 }, isMobile: true });

    registerSharedMatrixCases(theme, 'mobile');

    test(`hidden tab clears a TALL header`, async ({ page }) => {
      await openMatrixCase(page, theme, 'hidden', { long: true });
      expect(await tabHeaderOverlap(page)).toBe(0);
      await capture(page, `variant-tab-tallheader-mobile-${theme}`);
    });

    /*
     * SAM Glass keeps the session header and the rail as separate surfaces: on a phone the
     * header slab sits above the conversation pane that holds the rail, so the two must never
     * overlap, and the slab keeps its rounded corners (no flush, squared seam any more).
     */
    test(`header slab and rail never overlap, and the slab keeps its corners`, async ({ page }) => {
      await openMatrixCase(page, theme, 'icons');

      const header = (await page.getByTestId('session-header').boundingBox())!;
      const rail = (await page.getByTestId('session-tool-rail').boundingBox())!;
      const horizontal =
        Math.min(header.x + header.width, rail.x + rail.width) - Math.max(header.x, rail.x);
      const vertical =
        Math.min(header.y + header.height, rail.y + rail.height) - Math.max(header.y, rail.y);
      expect(horizontal <= 0 || vertical <= 0).toBe(true);
      // The rail starts below the header slab, inside the conversation pane.
      expect(rail.y).toBeGreaterThanOrEqual(header.y + header.height);

      const radius = await page
        .getByTestId('session-header')
        .evaluate((el) => getComputedStyle(el).borderBottomRightRadius);
      expect(radius).not.toBe('0px');

      await capture(page, `variant-header-flush-mobile-${theme}`);
    });

    /*
     * Hidden must give the width back.
     *
     * It previously reserved a 26px column for the full height of the view, so the one
     * mode that exists to reclaim space still took some — and with the tab anchored away
     * from the top, that column was visibly empty beside the header. The header's right
     * edge is the observable: collapsed, it must reach the viewport edge.
     */
    test(`hidden returns the full width to the conversation`, async ({ page }) => {
      await openMatrixCase(page, theme, 'icons');
      // On a phone the rail sits inside the conversation pane, beside the message log, so the
      // log is what it narrows (the header slab above is full width either way).
      const log = page.getByRole('log', { name: 'Conversation' });
      const pane = log.locator('xpath=ancestor::*[contains(@class, "sam-glass--quiet")][1]');
      const narrowed = (await log.boundingBox())!;

      await page.getByTestId('session-tool-rail-cycle').click();
      await expect(page.getByTestId('session-tool-rail')).toHaveAttribute('data-mode', 'labels');
      await page.getByTestId('session-tool-rail-cycle').click();
      await expect(page.getByTestId('session-tool-rail-tab')).toBeVisible();

      const collapsed = (await log.boundingBox())!;
      const paneBox = (await pane.boundingBox())!;
      // Reaches the conversation pane's edge (allowing a sub-pixel rounding margin)...
      expect(collapsed.x + collapsed.width).toBeGreaterThanOrEqual(paneBox.x + paneBox.width - 1);
      // ...and is genuinely wider than it was with the bar out, so this cannot pass by
      // the log having been full-width all along.
      expect(collapsed.width).toBeGreaterThan(narrowed.width);
      await capture(page, `variant-hidden-fullwidth-mobile-${theme}`);
    });

    /*
     * The scroll-to-bottom button is the one control that shares the tab's corner, and it
     * only exists once the conversation is scrolled up. Every other fixture sits at the
     * bottom, so without this the two were never on screen together.
     */
    test(`tab does not collide with the scroll-to-bottom button`, async ({ page }) => {
      await openMatrixCase(page, theme, 'hidden', { manyMessages: true });
      await page.getByTestId('session-tool-rail-tab').waitFor({ state: 'visible' });
      // Reset the scroller directly — `mouse.wheel` targets whatever is under the cursor,
      // which in `hidden` mode may be the tab rather than the conversation.
      await page.evaluate(() => {
        const scroller = document.querySelector('[data-sam-conversation-scroller="true"]');
        if (scroller) scroller.scrollTop = 0;
      });
      const scrollBtn = page.getByRole('button', { name: 'Scroll to bottom' });
      await expect(scrollBtn).toBeVisible({ timeout: 10_000 });

      const tab = (await page.getByTestId('session-tool-rail-tab').boundingBox())!;
      const btn = (await scrollBtn.boundingBox())!;
      const horizontalGap = tab.x - (btn.x + btn.width);
      const verticalGap = Math.min(tab.y + tab.height, btn.y + btn.height) - Math.max(tab.y, btn.y);
      // They may share a vertical band; what must never happen is overlap in BOTH axes.
      expect(horizontalGap > 0 || verticalGap <= 0).toBe(true);
      await capture(page, `variant-tab-scrollbutton-mobile-${theme}`);
    });

    test('labels bar — elevated only where it actually overlays', async ({ page }) => {
      await openMatrixCase(page, theme, 'labels');
      await expectRailElevation(page, 'raised');
      await capture(page, `variant-bar-labels-mobile-${theme}`);
    });
  });

  test.describe(`Tab placement matrix — desktop / ${theme}`, () => {
    test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

    registerSharedMatrixCases(theme, 'desktop');

    test('labels bar — still its own pane on desktop', async ({ page }) => {
      await openMatrixCase(page, theme, 'labels');
      await expectRailElevation(page, 'raised');
      await capture(page, `variant-bar-labels-desktop-${theme}`);
    });
  });
}

test.describe('Session Details — desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

  test('Details shows the workspace as plain text and the node as the link', async ({ page }) => {
    await assertDetailsInfrastructure(page, 'desktop');
  });
});

test.describe('Session resource history drawer', () => {
  test('opens the whole session from the real rail action and reads values under the cursor', async ({
    page,
  }) => {
    await openChat(page, { state: 'active', messagesLong: true });
    await page.getByTestId('session-tool-resources').click();

    const dialog = page.getByRole('dialog', { name: 'Session resources' });
    await expect(dialog).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Resources' })).toBeVisible();

    // The whole session is on screen, and the OOM kill recorded in the detail samples is called out.
    await expect(dialog.getByText('Whole session', { exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await expect(dialog.getByText('1 out-of-memory kill')).toBeVisible({ timeout: 10_000 });
    const timeline = dialog.getByRole('slider', { name: /Session timeline/ });
    await expect(timeline).toBeVisible();
    await expect(dialog.getByText('Busiest moments', { exact: true })).toBeVisible();
    // Chunks are a storage detail: nothing in the drawer offers them.
    await expect(dialog.getByRole('button', { name: /chunk/i })).toHaveCount(0);

    await capture(page, `resource-history-summary-${page.viewportSize()?.width ?? 'viewport'}`);

    // Keyboard reaches the same readout a finger or pointer does.
    await timeline.focus();
    await page.keyboard.press('ArrowRight');
    await expect(dialog.getByRole('button', { name: 'Clear the selected instant' })).toBeVisible();
    await expect(timeline).toHaveAttribute('aria-valuetext', /CPU <?\d+(\.\d+)? cores?/);
    await expect(timeline).toHaveAttribute('aria-valuetext', /Memory \d/);

    await capture(page, `resource-history-cursor-${page.viewportSize()?.width ?? 'viewport'}`);

    await dialog.locator('.overflow-y-auto').evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await capture(page, `resource-history-detail-${page.viewportSize()?.width ?? 'viewport'}`);
  });
});

test.describe('Session automation panel', () => {
  test('opens from the rail and shows what this chat waits for and what is coming', async ({
    page,
  }) => {
    await openChat(page, { state: 'active' });
    // Registered after openChat's catch-all, so these win for the panel's three reads.
    await page.route('**/api/projects/*/event-subscriptions**', (route) =>
      route.fulfill({
        json: {
          subscriptions: [
            {
              id: 'sub-rail-ci',
              projectId: PROJECT_ID,
              contractVersion: 1,
              owner: { type: 'agent', id: `${PROJECT_ID}:${SESSION_ID}`, name: 'agent' },
              idempotencyKey: 'k',
              filter: {
                version: 1,
                source: 'github',
                eventType: 'check_suite.completed',
                subjectType: 'commit',
                subjectId: 'abcdef1234567',
              },
              filterFingerprint: 'f',
              matchKeyCount: 1,
              deliveryPreference: {
                requested: 'existing_session_prompt',
                resolved: 'queued_for_prompt_delivery',
                target: { sessionId: SESSION_ID, taskId: null, runtimeId: null, agentId: null },
              },
              state: 'active',
              reason: null,
              createdAt: NOW - 3_600_000,
              updatedAt: NOW - 3_600_000,
              expiresAt: NOW + 86_400_000,
              cancelledAt: null,
              cancelledBy: null,
              cancelReason: null,
              lastMatchedAt: null,
            },
          ],
          hasMore: false,
        },
      })
    );
    await page.route('**/api/projects/*/schedules**', (route) =>
      route.fulfill({
        json: {
          schedules: [
            {
              id: 'sch-rail-1',
              projectId: PROJECT_ID,
              creatorUserId: 'user-rail-1',
              creatorChatSessionId: SESSION_ID,
              reason: 'Check whether the canary held overnight',
              action: {
                kind: 'message_session',
                sessionId: SESSION_ID,
                prompt: 'Is the canary still healthy?',
              },
              state: 'pending',
              dueAt: NOW + 2 * 3_600_000,
              displayTimezone: 'UTC',
              expiresAt: NOW + 26 * 3_600_000,
              version: 1,
              idempotencyKey: 'k',
              createdAt: NOW - 600_000,
              updatedAt: NOW - 600_000,
              nextAttemptAt: null,
              attemptCount: 0,
              lastError: null,
              eventId: null,
              deliveryId: null,
              resultTaskId: null,
              resultSessionId: null,
              watchId: null,
              sourceEventId: null,
            },
          ],
          nextCursor: null,
        },
      })
    );
    await page.route('**/api/projects/*/standing-watches**', (route) =>
      route.fulfill({ json: { watches: [], nextCursor: null } })
    );

    await page.getByTestId('session-tool-automation').click();
    const panel = page.getByRole('dialog', { name: 'Automation for this chat' });
    await expect(panel).toBeVisible();
    await expect(
      panel.getByText('This chat is waiting for CI to finish', { exact: false })
    ).toBeVisible();
    await expect(panel.getByText('Check whether the canary held overnight')).toBeVisible();
    await expect(panel.getByRole('link', { name: 'All automation' })).toBeVisible();
    await capture(page, `automation-panel-${page.viewportSize()?.width ?? 'viewport'}`);
  });
});

async function openResources(page: Page, resourceScenario: ResourceScenarioId) {
  await openChat(page, { state: 'active', resourceScenario });
  await page.getByTestId('session-tool-resources').click();
  const dialog = page.getByRole('dialog', { name: 'Session resources' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe('Project network', () => {
  // Four full-page captures per path, including the 2× desktop viewport.
  test.describe.configure({ timeout: 30_000 });
  const day = 86_400_000;
  const host = (name: string, age: number) => ({
    host: name,
    port: 443,
    connections: age + 1,
    sentBytes: (age + 1) * 2048,
    receivedBytes: (age + 1) * 1024 ** 2,
    firstSeen: NOW - age * day - 60_000,
    lastSeen: NOW,
    sessionIds: [SESSION_ID, 'another-chat'],
  });
  const audit = {
    retentionDays: 7,
    coverage: 'Only HTTPS connections through the workspace proxy are included.',
    truncated: false,
    previews: [
      { source: 'FR', port: 3000, requests: 3, lastSeen: NOW },
      { source: 'Unknown', port: 4173, requests: 1, lastSeen: NOW },
    ],
    rows: [host('registry.npmjs.org', 4), host('api.example.com', 0), host('github.com', 1)],
  };
  const api = `**/api/projects/${PROJECT_ID}/network-audit`;
  test('Tab wraps at the last visible destination or its expanded chat links', async ({ page }) => {
    const dialog = await openResources(page, 'overnight');
    await page.route(api, (route) => route.fulfill({ json: audit }));
    await dialog.getByRole('button', { name: 'Project network' }).click();
    const close = dialog.getByRole('button', { name: 'Close resources' });
    const last = dialog.locator('summary').filter({ hasText: 'github.com' });
    await last.click();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('link', { name: 'This chat' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('link', { name: /Chat ·/ })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();

    await last.click();
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(last).toBeFocused();
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`workspace bytes and project destinations on demand (${theme})`, async ({ page }) => {
      await seedTheme(page, theme);
      const requests: string[] = [];
      page.on('request', (req) => {
        if (req.url().endsWith('/network-audit')) requests.push(req.url());
      });
      const dialog = await openResources(page, 'overnight');
      await expectTheme(page, theme);
      await expect(dialog.getByRole('slider')).toHaveAttribute('aria-valuetext', /network sent \d/);
      await expect(dialog.getByRole('region', { name: /^Network: ↑/ })).toBeVisible();
      await dialog.getByText('Tool calls', { exact: true }).first().scrollIntoViewIfNeeded();
      await capture(page, `workspace-network-${theme}`);
      await expect(dialog.getByRole('heading', { name: 'HTTPS destinations' })).toHaveCount(0);
      expect(requests).toHaveLength(0);
      await page.route(api, (route) => route.fulfill({ json: audit }));
      await dialog.getByRole('button', { name: 'Project network' }).click();
      await expect(dialog.getByText('registry.npmjs.org')).toBeVisible();
      await expect(dialog.getByText(/other proxy settings/)).toBeVisible();
      expect(requests).toHaveLength(1);
      await capture(page, `project-network-${theme}`);
      await dialog.getByText('Incoming preview requests').click();
      await expect(dialog.getByText('FR · port 3000 · 3 requests')).toBeVisible();
      await expect(dialog.getByText('Unknown · port 4173 · 1 request')).toBeVisible();
      await capture(page, `network-previews-${theme}`);
      await dialog.getByText('Incoming preview requests').click();
      await dialog.getByText(/other proxy settings/).click();
      await expect(dialog.getByText(audit.coverage)).toBeVisible();
      await dialog.getByText(/other proxy settings/).click();
      await dialog.getByRole('button', { name: /New · 24h/ }).click();
      await expect(dialog.getByText(/24 hours before the last refresh/)).toBeVisible();
      await expect(dialog.getByText('registry.npmjs.org')).toHaveCount(0);
      await dialog.getByText('api.example.com').click();
      const other = dialog.getByRole('link', { name: /Chat ·/ });
      await expect(other).toHaveAttribute('href', `/projects/${PROJECT_ID}/chat/another-chat`);
      await expect(other).toBeVisible();
      await capture(page, `destination-details-${theme}`);
      await dialog.getByRole('link', { name: 'This chat' }).click();
      await expect(dialog).toHaveCount(0);
    });
  }

  test('refresh, empty, long and unusual hosts', async ({ page }) => {
    const dialog = await openResources(page, 'legacy-agent');
    await expect(dialog.getByText('No workspace traffic measurement here.')).toBeVisible();
    await page.route(api, (route) => route.fulfill({ status: 500, json: { error: 'failed' } }));
    await dialog.getByRole('button', { name: 'Project network' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Could not load destinations');
    await capture(page, 'network-failed');
    const refresh = dialog.getByRole('button', { name: 'Refresh' });
    await page.route(api, (route) => route.fulfill({ json: { ...audit, rows: [], previews: [] } }));
    await refresh.click();
    await expect(dialog.getByText(/No destinations recorded/)).toBeVisible();
    await expect(dialog.getByText(/Supported workspaces report automatically/)).toBeVisible();
    await expect(dialog.getByRole('link', { name: 'Open runtime settings' })).toHaveCount(0);
    await capture(page, 'network-default');

    await page.route(api, (route) =>
      route.fulfill({ json: { ...audit, retentionDays: 1, rows: [] } })
    );
    await refresh.click();
    await expect(dialog.getByText(/No destinations recorded/)).toBeVisible();
    await expect(dialog.getByText('Project chats · Last 1 day')).toBeVisible();
    await capture(page, 'network-empty');
    const rows = [
      host('x', 0),
      host('<script>🐧 & Ω</script>', 1),
      host(`https://${'x'.repeat(220)}.example.com`, 2),
      ...Array.from({ length: 32 }, (_, i) => host(`host${i}.example.com`, 3)),
    ];
    await page.route(api, (route) => route.fulfill({ json: { ...audit, truncated: true, rows } }));
    await refresh.click();
    await expect(dialog.getByText(/Partial results/)).toBeVisible();
    await expect(dialog.getByText(/latest 100 uploads/)).toContainText('networkAuditFilter');
    await capture(page, 'network-truncated');
    await expect(dialog.getByText('<script>🐧 & Ω</script>')).toBeVisible();
    await dialog.getByText(/https:\/\/xxxx/).scrollIntoViewIfNeeded();
    await capture(page, 'network-long');
    const search = dialog.getByRole('textbox', { name: 'Find a host or port' });
    await search.fill('HOST31');
    await expect(dialog.getByText('host31.example.com')).toBeVisible();
    await expect(dialog.getByText('host30.example.com')).toHaveCount(0);
    await search.fill('no-such-host');
    await expect(dialog.getByText('No matching destinations.')).toBeVisible();
    await assertNoOverflow(page);
    await search.fill('host31');
    const lastHost = dialog.getByText('host31.example.com');
    await page.route(api, (route) => route.fulfill({ status: 500, json: { error: 'failed' } }));
    await refresh.click();
    await expect(dialog.getByRole('alert')).toContainText('Showing the previous results');
    await expect(lastHost).toBeVisible();
    await page.route(api, (route) => route.fulfill({ status: 403, json: { error: 'denied' } }));
    await refresh.click();
    await expect(dialog.getByRole('alert')).toContainText('unavailable to this account');
    await expect(lastHost).toHaveCount(0);
    await page.route(api, (route) => route.fulfill({ status: 500, json: { error: 'failed' } }));
    await refresh.click();
    await expect(dialog.getByRole('alert')).toContainText('Could not load destinations');
    await expect(lastHost).toHaveCount(0);
  });
});

test.describe('Session resource timeline scenarios', () => {
  test('zooming in fetches full detail only for the visible chunks, each once', async ({
    page,
  }) => {
    const chunkRequests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/resource-timeline/chunks/')) chunkRequests.push(request.url());
    });
    const dialog = await openResources(page, 'overnight');
    await expect(dialog.getByText('Whole session', { exact: true })).toBeVisible({
      timeout: 10_000,
    });
    const total = buildResourceScenario('overnight', SESSION_ID, NOW).chunks.size;
    const beforeZoom = chunkRequests.length;

    await dialog.getByRole('button', { name: '15m', exact: true }).click();
    await expect.poll(() => chunkRequests.length, { timeout: 10_000 }).toBeGreaterThan(beforeZoom);
    await page.waitForTimeout(600);
    // Zoomed to 15 minutes: a handful of chunks at most, never the whole session.
    expect(chunkRequests.length).toBeLessThan(total);
    await dialog.getByRole('button', { name: '1h', exact: true }).click();
    await dialog.getByRole('button', { name: '15m', exact: true }).click();
    await page.waitForTimeout(600);
    expect(new Set(chunkRequests).size).toBe(chunkRequests.length);
    await capture(page, `resource-timeline-zoomed-${page.viewportSize()?.width ?? 'viewport'}`);
  });

  test('older VM agents without rollups still draw the whole session', async ({ page }) => {
    const dialog = await openResources(page, 'legacy-agent');
    await expect(dialog.getByText('Whole session', { exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await expect(dialog.getByRole('slider', { name: /Session timeline/ })).toBeVisible();
    await expect(dialog.getByText(/3 wake cycles/)).toBeVisible();
    await capture(page, `resource-timeline-legacy-${page.viewportSize()?.width ?? 'viewport'}`);
  });

  test('a session past the server cap says how much older history is not shown', async ({
    page,
  }) => {
    const dialog = await openResources(page, 'truncated');
    await expect(dialog.getByText(/612 older 15-minute segments are not shown/)).toBeVisible({
      timeout: 10_000,
    });
    await expect(dialog.getByText('Everything shown', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Whole session', { exact: true })).toHaveCount(0);
    // Liveness: the part that is shown still draws.
    await expect(dialog.getByRole('slider', { name: /Session timeline/ })).toBeVisible();
    await capture(page, `resource-timeline-truncated-${page.viewportSize()?.width ?? 'viewport'}`);
  });

  test('a new VM session explains when its first samples arrive', async ({ page }) => {
    const dialog = await openResources(page, 'pending');
    await expect(dialog.getByText('No resource samples yet')).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByText('Not recorded for Instant sessions')).toHaveCount(0);
    await capture(page, `resource-timeline-pending-${page.viewportSize()?.width ?? 'viewport'}`);
  });

  test('an old session says its samples expired instead of promising data', async ({ page }) => {
    const dialog = await openResources(page, 'expired');
    await expect(dialog.getByText('Detailed history has expired')).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByText('No resource samples yet')).toHaveCount(0);
    await capture(page, `resource-timeline-expired-${page.viewportSize()?.width ?? 'viewport'}`);
  });

  test('an Instant session says nothing is recorded instead of promising data', async ({
    page,
  }) => {
    const dialog = await openResources(page, 'instant');
    await expect(dialog.getByText('Not recorded for Instant sessions')).toBeVisible({
      timeout: 10_000,
    });
    await expect(dialog.getByText('No resource samples yet')).toHaveCount(0);
    await capture(page, `resource-timeline-instant-${page.viewportSize()?.width ?? 'viewport'}`);
  });
});

/** The chart's time slider, which also owns the pointer and touch gestures. */
async function openOvernightTimeline(page: Page) {
  const dialog = await openResources(page, 'overnight');
  await expect(dialog.getByText('Whole session', { exact: true })).toBeVisible({ timeout: 10_000 });
  const timeline = dialog.getByRole('slider', { name: /Session timeline/ });
  const box = await timeline.boundingBox();
  if (!box) throw new Error('timeline has no layout box');
  return { dialog, timeline, box };
}

test.describe('Session resource timeline pointer interaction', () => {
  test('hovering reads one moment and dragging across a panel zooms to that range', async ({
    page,
  }) => {
    const { dialog, box } = await openOvernightTimeline(page);
    const y = box.y + 40; // inside the CPU panel
    await page.mouse.move(box.x + box.width * 0.5, y);
    await expect(dialog.getByRole('button', { name: 'Clear the selected instant' })).toBeVisible();

    await page.mouse.move(box.x + box.width * 0.3, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.45, y, { steps: 8 });
    await page.mouse.up();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height + 200);

    await expect(dialog.getByText('Whole session', { exact: true })).toHaveCount(0);
    await expect(dialog.getByText(/active time in view/)).toBeVisible();
  });

  test('a busiest moment zooms to itself and loads its detail', async ({ page }) => {
    const chunkRequests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/resource-timeline/chunks/')) chunkRequests.push(request.url());
    });
    const { dialog } = await openOvernightTimeline(page);
    const before = chunkRequests.length;

    await dialog
      .getByRole('button', { name: /Zoom to/ })
      .first()
      .click();

    // The peak becomes the selected moment; clearing it shows the zoomed range it left behind.
    await dialog.getByRole('button', { name: 'Clear the selected instant' }).click();
    await expect(dialog.getByText(/^10m of .* active time in view$/)).toBeVisible();
    await expect.poll(() => chunkRequests.length, { timeout: 10_000 }).toBeGreaterThan(before);
  });
});

test.describe('Session resource timeline touch interaction', () => {
  test.use({ hasTouch: true });

  test('a tap reads one moment and a pinch zooms in', async ({ page }) => {
    const { dialog, box } = await openOvernightTimeline(page);
    const cdp = await page.context().newCDPSession(page);
    const y = Math.round(box.y + 40);
    const at = (fraction: number) => Math.round(box.x + box.width * fraction);
    const touch = (type: string, points: Array<{ x: number; id: number }>) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: points.map((point) => ({ x: point.x, y, id: point.id })),
      });

    await touch('touchStart', [{ x: at(0.5), id: 0 }]);
    await touch('touchEnd', []);
    const clear = dialog.getByRole('button', { name: 'Clear the selected instant' });
    await expect(clear).toBeVisible();
    await clear.tap();
    await expect(dialog.getByText('Whole session', { exact: true })).toBeVisible();

    await touch('touchStart', [
      { x: at(0.45), id: 0 },
      { x: at(0.55), id: 1 },
    ]);
    for (let step = 1; step <= 6; step += 1) {
      const spread = 0.05 + step * 0.05;
      await touch('touchMove', [
        { x: at(0.5 - spread), id: 0 },
        { x: at(0.5 + spread), id: 1 },
      ]);
    }
    await touch('touchEnd', []);

    await expect(dialog.getByText('Whole session', { exact: true })).toHaveCount(0);
    await expect(dialog.getByText(/active time in view/)).toBeVisible();
  });
});
