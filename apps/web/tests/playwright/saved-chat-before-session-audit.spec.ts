/**
 * The installed app shows a chat saved on the device before the session check has answered.
 *
 * Every case runs the real app in a real browser with its real IndexedDB: the chat is opened once
 * online, so the app itself writes what is on disk, and is then opened again in a new page while
 * the test decides how `get-session` answers. Each case asserts what was shown, what left the
 * page, and what is left on disk (`src/lib/saved-identity.ts`).
 */
import { type BrowserContext, expect, type Page, type Route, test } from '@playwright/test';

import { assertNoOverflow, makeMockProject, makeMockUser, screenshot } from './audit-helpers';

const CHAT = '/projects/proj-test-1/chat/session-1';
const LAST_MESSAGE = 'The transcript was already on this device.';
const HINT_KEY = 'sam-identity-hint:v1';
const IMAGE_URL = 'https://images.example.test/chart.png';
/** Loaded by the browser while Mermaid draws the diagram below, before anything is sanitized. */
const DIAGRAM_URL = 'https://images.example.test/fill.svg';
const TOPIC =
  'Why does reopening a chat wait for the network, with a long token https://example.com/' +
  'a'.repeat(90);

const ALICE = makeMockUser({
  email: 'alice@example.com',
  name: 'Alice Example',
  sessionId: 'auth-alice',
  userId: 'user-alice',
});
const BOB = makeMockUser({
  email: 'bob@example.com',
  name: 'Bob Example',
  sessionId: 'auth-bob',
  userId: 'user-bob',
});
type SessionUser = typeof ALICE;

// The real response carries these; none of it may reach the disk.
const PROJECT = makeMockProject({
  installationId: 'installation-secret-1',
  recentSessions: [{ id: 's', topic: 'SECRET-TOPIC of another chat' }],
  recentActivity: [{ id: 'a', payload: { message: 'SECRET-ACTIVITY text' } }],
});

const NOW = Date.now();
// Active and idle, with a live agent: this chat opens a socket and resumes its agent by itself.
const SESSION = {
  id: 'session-1',
  projectId: 'proj-test-1',
  taskId: null,
  topic: TOPIC,
  status: 'active',
  isIdle: true,
  agentCompletedAt: NOW - 60_000,
  agentSessionId: 'agent-session-1',
  workspaceId: 'ws-1',
  nodeId: null,
  branch: null,
  messageCount: 3,
  startedAt: NOW - 600_000,
  lastMessageAt: NOW - 60_000,
  createdAt: NOW - 600_000,
  endedAt: null,
  viewerAccess: 'owner',
};
const MESSAGES = [
  ['user', 'Why does opening this chat take so long?'],
  [
    'assistant',
    `Here is the timing chart.\n\n![Timing chart](${IMAGE_URL})\n\n` +
      `\`\`\`mermaid\nclassDiagram\n  class Device\n  style Device fill:url(${DIAGRAM_URL}#p)\n\`\`\`\n\n`,
  ],
  ['assistant', LAST_MESSAGE],
].map(([role, content], index) => ({
  id: `msg-${index}`,
  sessionId: 'session-1',
  role,
  content,
  messageIndex: index,
  sequence: index,
  createdAt: NOW - (3 - index) * 60_000,
}));

type SessionAnswer = (route: Route) => Promise<void>;
const signedInAs =
  (user: SessionUser | null): SessionAnswer =>
  (route) =>
    route.fulfill({ json: user });
const failsWith =
  (status: number): SessionAnswer =>
  (route) =>
    route.fulfill({ status, json: { message: 'no' } });
const unreachable: SessionAnswer = (route) => route.abort('internetdisconnected');

/** The API, plus a record of everything that left the app. */
class Backend {
  answer: SessionAnswer = signedInAs(ALICE);
  /** The user the cookie belongs to decides what the API gives. */
  project: { status: number; json: unknown } = { status: 200, json: PROJECT };
  session: Record<string, unknown> = SESSION;
  sent: string[] = [];
  projectAsked = false;
  private projectReady: Promise<void> = Promise.resolve();

  /** Everything sent except the session check itself. */
  get sentBeyondSessionCheck(): string[] {
    return this.sent.filter((entry) => !entry.endsWith('/api/auth/get-session'));
  }

  /** Hold the session check open until the returned function is called. */
  holdSession(): (answer: SessionAnswer) => void {
    let release: (answer: SessionAnswer) => void = () => undefined;
    const released = new Promise<SessionAnswer>((resolve) => {
      release = resolve;
    });
    this.answer = async (route) => {
      const answer = await released;
      this.answer = answer;
      await answer(route);
    };
    return (answer) => release(answer);
  }

  /** Hold the project's details back until the returned function is called. */
  holdProject(): () => void {
    let release: () => void = () => undefined;
    this.projectAsked = false;
    this.projectReady = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => release();
  }

  async attach(context: BrowserContext): Promise<void> {
    await context.routeWebSocket(/.*/, (socket) => {
      this.sent.push(`WS ${new URL(socket.url()).pathname}`);
    });
    await context.route(`${IMAGE_URL}*`, async (route) => {
      this.sent.push('GET image');
      await route.fulfill({ status: 404 });
    });
    await context.route(`${DIAGRAM_URL}*`, async (route) => {
      this.sent.push('GET diagram');
      await route.fulfill({ status: 404 });
    });
    await context.route('**/api/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      this.sent.push(`${request.method()} ${path}`);
      if (path === '/api/auth/get-session') return this.answer(route);
      if (path === '/api/auth/sign-out') return route.fulfill({ json: { success: true } });
      if (path === '/api/two-factor/challenge') {
        return route.fulfill({
          json: { pending: true, methods: { totp: true, passkey: false, recoveryCode: true } },
        });
      }
      if (path.startsWith('/api/notifications')) {
        return route.fulfill({ json: { notifications: [], unreadCount: 0 } });
      }
      if (/^\/api\/(credentials|github|agents$|nodes$)/.test(path)) {
        return route.fulfill({ json: [] });
      }
      if (path === '/api/projects') return route.fulfill({ json: { projects: [], total: 0 } });
      if (path === '/api/projects/proj-test-1') {
        this.projectAsked = true;
        await this.projectReady;
        return route.fulfill(this.project);
      }
      const projectPath = /^\/api\/projects\/[^/]+(\/.*)$/.exec(path)?.[1];
      if (projectPath === '/sessions') {
        return route.fulfill({ json: { sessions: [this.session], total: 1 } });
      }
      if (projectPath === '/sessions/session-1') {
        return route.fulfill({
          json: { session: this.session, messages: MESSAGES, hasMore: false, state: null },
        });
      }
      return route.fulfill({
        json: { items: [], commands: [], threads: [], tasks: [], sessions: [], members: [] },
      });
    });
  }
}

/** Every record of the app's cache database, as the text it holds. */
function readDisk(page: Page): Promise<{ records: Record<string, string>; hint: string | null }> {
  return page.evaluate(async (hintKey) => {
    const open = indexedDB.open('keyval-store');
    // The app creates the store: opening it first must not leave a database without one.
    open.onupgradeneeded = () => open.result.createObjectStore('keyval');
    await new Promise((resolve) => (open.onsuccess = resolve));
    const store = open.result.transaction('keyval').objectStore('keyval');
    const keys = store.getAllKeys();
    const values = store.getAll();
    await new Promise((resolve) => (values.onsuccess = resolve));
    open.result.close();
    return {
      records: Object.fromEntries(
        keys.result.map((key, i) => [String(key), JSON.stringify(values.result[i])])
      ),
      hint: localStorage.getItem(hintKey),
    };
  }, HINT_KEY);
}

const lastMessage = (page: Page) => page.getByText(LAST_MESSAGE);
const composer = (page: Page) => page.getByTestId('session-footer').locator('textarea');
const notice = (page: Page) => page.getByTestId('saved-chat-notice');

/** Playwright has no display-mode emulation, so the page is told it is the installed app. */
async function runAsInstalledApp(target: BrowserContext | Page): Promise<void> {
  await target.addInitScript(() => {
    const matchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) =>
      matchMedia(query === '(display-mode: standalone)' ? 'all' : query);
  });
}

/** Open the chat online once, so the app saves it, and close it again. */
async function saveChat(context: BrowserContext, expectSaved = true, opened?: Page): Promise<void> {
  const page = opened ?? (await context.newPage());
  await page.goto(CHAT);
  await expect(lastMessage(page)).toBeVisible();
  await expect
    .poll(async () => {
      const disk = JSON.stringify(await readDisk(page));
      return [disk.includes(LAST_MESSAGE), disk.includes('saved-copy')];
    })
    .toEqual([true, expectSaved]);
  await page.close();
}

async function expectNothingLeftOf(user: SessionUser, page: Page): Promise<void> {
  await expect
    .poll(async () => {
      const { records, hint } = await readDisk(page);
      return { of: Object.keys(records).filter((key) => key.includes(user.user.id)), hint };
    })
    .toEqual({ of: [], hint: null });
}

let backend: Backend;
test.beforeEach(async ({ context }) => {
  backend = new Backend();
  await backend.attach(context);
  await context.addInitScript(() => {
    for (const id of ['user-alice', 'user-bob']) {
      localStorage.setItem(`sam-onboarding-wizard-dismissed-${id}`, 'true');
    }
  });
});

test.describe('Saved chat before the session check, installed app', () => {
  test.beforeEach(async ({ context }) => {
    await runAsInstalledApp(context);
    await saveChat(context);
  });

  test('a slow session check: the chat is readable, inert, and nothing is sent', async ({
    context,
    page,
  }) => {
    // A page of this origin that is not the app: the app would renew the hint while it is read.
    const before = await context.newPage();
    await before.goto('/favicon.png');
    await expect(before.locator('#root')).toHaveCount(0);
    const diskBefore = await readDisk(before);
    await before.close();

    const answer = backend.holdSession();
    backend.sent = [];
    await page.goto(CHAT);
    await expect(lastMessage(page)).toBeVisible();
    await expect(page.getByTestId('saved-chat-frame')).toHaveCount(1);
    await lastMessage(page).evaluate((node) => node.setAttribute('data-same-node', ''));

    const palette = page.getByPlaceholder('Search pages, projects, chats, nodes...');
    await page.keyboard.press('Control+k');

    // Past the two seconds after which an idle chat resumes its agent by itself.
    await page.waitForTimeout(2_600);
    expect(backend.sent).toEqual(['GET /api/auth/get-session']);
    await expect(composer(page)).toBeDisabled();
    await expect(composer(page)).toHaveAttribute('placeholder', 'Verifying your session...');
    const controls = page.locator('button, textarea, input, select');
    expect(await controls.count()).toBeGreaterThan(3);
    expect(await page.locator(':is(button, textarea, input, select):enabled').count()).toBe(0);
    await expect(
      page.getByRole('status').filter({ hasText: 'Verifying your session' })
    ).toHaveCount(1);
    await expect(palette).toHaveCount(0);
    // Nothing is on its way.
    await expect(page.getByTestId('background-fetch-indicator')).toHaveAttribute(
      'data-refreshing',
      'false'
    );
    expect(await readDisk(page)).toEqual(diskBefore);
    await assertNoOverflow(page);
    await screenshot(page, 'saved-chat-unconfirmed', { scopeToProject: true });

    // Control: the same page, confirmed. Everything held back happens, on the same nodes.
    answer(signedInAs(ALICE));
    await expect(composer(page)).toBeEnabled();
    await expect(lastMessage(page)).toHaveAttribute('data-same-node', '');
    await expect
      .poll(() => backend.sent)
      .toEqual(
        expect.arrayContaining([
          'GET /api/projects/proj-test-1',
          'GET /api/projects/proj-test-1/sessions/session-1',
          'GET image',
          'GET diagram',
          'WS /api/projects/proj-test-1/sessions/ws',
          'WS /api/notifications/ws',
          'POST /api/projects/proj-test-1/sessions/session-1/agent-sessions/agent-session-1/resume',
        ])
      );
    await expect.poll(async () => (await readDisk(page)).hint).not.toBe(diskBefore.hint);
    await screenshot(page, 'saved-chat-confirmed', { scopeToProject: true });
    await page.keyboard.press('Control+k');
    await expect(palette).toBeVisible();
    // Still there once the lists it asks for have arrived.
    await expect.poll(() => backend.sent).toContain('GET /api/nodes');
    await expect(palette).toBeVisible();
  });

  test('a working chat does not claim a lost connection while nothing is connected', async ({
    context,
    page,
  }) => {
    backend.session = { ...SESSION, isIdle: false, agentCompletedAt: null };
    await page.goto(CHAT);
    // Not `saveChat`: the copy already on disk is of the idle chat.
    await expect
      .poll(async () => JSON.stringify(await readDisk(page)).replaceAll('\\', ''))
      .toContain('"isIdle":false');
    await page.close();
    backend.holdSession();
    const reopened = await context.newPage();
    await reopened.goto(CHAT);
    await expect(lastMessage(reopened)).toBeVisible();
    await reopened.waitForTimeout(1_500);
    await expect(reopened.getByText('Disconnected')).toHaveCount(0);
  });

  test('selecting text offers no comment until the session check answers', async ({ page }) => {
    const answer = backend.holdSession();
    await page.goto(CHAT);
    await expect(lastMessage(page)).toBeVisible();
    const bar = page.getByLabel('Comment on selection');
    await selectFirstMessage(page);
    await page.waitForTimeout(500);
    await expect(bar).toHaveCount(0);
    answer(signedInAs(ALICE));
    await expect(composer(page)).toBeEnabled();
    await selectFirstMessage(page);
    await expect(bar).toBeVisible();
  });

  test('a sleeping chat: the message box fits its longer text once confirmed', async ({
    context,
    page,
  }) => {
    backend.session = { ...SESSION, status: 'sleeping' };
    await saveChat(context);
    const answer = backend.holdSession();
    await page.goto(CHAT);
    await expect(composer(page)).toHaveAttribute('placeholder', 'Verifying your session...');
    answer(signedInAs(ALICE));
    await expect(composer(page)).toHaveAttribute('placeholder', /wake/);
    await expect
      .poll(() =>
        // It grows to 120 px at most, which the narrow chat column on a tablet reaches.
        composer(page).evaluate((box) => Math.min(box.scrollHeight, 120) - box.clientHeight)
      )
      .toBeLessThanOrEqual(1);
  });

  test('what is saved to do this names the user and nothing more', async ({ page }) => {
    await page.goto(CHAT);
    const { records, hint } = await readDisk(page);
    expect(Object.keys(JSON.parse(hint ?? '{}') as object).sort()).toEqual([
      'id',
      'name',
      'resolvedAt',
    ]);
    const disk = JSON.stringify(records) + String(hint);
    for (const secret of [
      'SECRET-TOPIC',
      'SECRET-ACTIVITY',
      'installation-secret-1',
      'alice@example.com',
      'mock-token',
    ]) {
      expect(disk).not.toContain(secret);
    }
    // Control: the parts the chat needs are there.
    expect(disk).toContain('testuser/test-repo');
  });

  for (const [name, answered] of [
    ['a revoked or expired session', signedInAs(null)],
    ['a session check that is refused', failsWith(401)],
  ] as const) {
    test(`${name}: the saved chat is deleted and sign-in is shown`, async ({ page }) => {
      const answer = backend.holdSession();
      backend.sent = [];
      await page.goto(CHAT);
      await expect(lastMessage(page)).toBeVisible();
      expect(backend.sent).toEqual(['GET /api/auth/get-session']);

      answer(async (route) => {
        await answered(route);
        backend.answer = signedInAs(null);
      });
      await expect(page).toHaveURL(/\/$/);
      await expect(lastMessage(page)).toHaveCount(0);
      expect(backend.sent.filter((entry) => entry.includes('/api/projects'))).toEqual([]);
      await expectNothingLeftOf(ALICE, page);
    });
  }

  test('somebody else on the device: the saved chat is deleted before their page loads', async ({
    page,
  }) => {
    const answer = backend.holdSession();
    backend.sent = [];
    await page.goto(CHAT);
    await expect(lastMessage(page)).toBeVisible();
    expect(backend.sent).toEqual(['GET /api/auth/get-session']);

    // The project is not Bob's: the API says so once he is confirmed.
    backend.project = { status: 404, json: { error: 'NOT_FOUND', message: 'Project not found' } };
    answer(signedInAs(BOB));
    await expect(page.getByText('Project not found')).toBeVisible();
    await expect(lastMessage(page)).toHaveCount(0);
    // Nothing went out between his session being named and the page starting over as him.
    const checks = backend.sent.flatMap((entry, i) =>
      entry.endsWith('/api/auth/get-session') ? [i] : []
    );
    expect(checks.slice(0, 2)).toEqual([0, 1]);
    await expect
      .poll(async () => {
        const { records, hint } = await readDisk(page);
        return [
          Object.keys(records).some((key) => key.includes('user-alice')),
          (JSON.parse(hint ?? '{}') as { id?: string }).id,
        ];
      })
      .toEqual([false, 'user-bob']);
  });

  test('signed out in another tab while the check is pending', async ({ context, page }) => {
    const other = await context.newPage();
    await other.setViewportSize({ width: 1280, height: 800 });
    await other.goto('/settings/profile');
    const signOut = other.getByRole('button', { name: 'Sign out' });
    await expect(signOut).toBeVisible();

    backend.holdSession();
    const sentByChat: string[] = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/')) sentByChat.push(pathname);
    });
    await page.goto(CHAT);
    await expect(lastMessage(page)).toBeVisible();
    expect(sentByChat).toEqual(['/api/auth/get-session']);

    // The check never answers, so only the other tab can end this.
    await signOut.click();
    await expect(lastMessage(page)).toHaveCount(0);
    await expect(page.getByLabel('Verifying your session')).toBeVisible();
    expect(sentByChat.filter((path) => path.startsWith('/api/projects'))).toEqual([]);
    await expect(other).toHaveURL(/\/$/);
    await expectNothingLeftOf(ALICE, other);
  });

  for (const [name, ageMs] of [
    ['a day old', 24 * 3_600_000 + 60_000],
    ['dated in the future', -3_600_000],
  ] as const) {
    test(`a hint ${name} is not used`, async ({ context, page }) => {
      await context.addInitScript(
        ([key, age]) => {
          const hint = JSON.parse(localStorage.getItem(key) ?? '{}') as { resolvedAt: number };
          if (!sessionStorage.getItem('aged')) {
            sessionStorage.setItem('aged', '1');
            localStorage.setItem(key, JSON.stringify({ ...hint, resolvedAt: Date.now() - age }));
          }
        },
        [HINT_KEY, ageMs] as const
      );
      const answer = backend.holdSession();
      await page.goto(CHAT);
      await expect(page.getByLabel('Verifying your session')).toBeVisible();
      await page.waitForTimeout(1_000);
      await expect(lastMessage(page)).toHaveCount(0);

      answer(signedInAs(ALICE));
      await expect(lastMessage(page)).toBeVisible();
    });
  }

  test('a page left open without an answer stops showing the chat after a day', async ({
    page,
  }) => {
    await page.clock.install();
    backend.answer = unreachable;
    await page.goto(CHAT);
    await expect(lastMessage(page)).toBeVisible();
    await page.clock.fastForward('23:30:00');
    await page.waitForTimeout(500);
    await expect(lastMessage(page)).toBeVisible();

    await page.clock.fastForward('01:00:00');
    await expect(page.getByText('Could not verify your session')).toBeVisible();
    await expect(lastMessage(page)).toHaveCount(0);
  });

  test('a page left open without an answer ends when another window signs in somebody else', async ({
    page,
  }) => {
    await page.clock.install();
    backend.answer = unreachable;
    await page.goto(CHAT);
    await expect(lastMessage(page)).toBeVisible();
    await page.evaluate(
      ([key, id]) =>
        localStorage.setItem(key, JSON.stringify({ id, name: null, resolvedAt: Date.now() })),
      [HINT_KEY, BOB.user.id] as const
    );
    await page.clock.fastForward('01:01');
    await expect(page.getByText('Could not verify your session')).toBeVisible();
    await expect(lastMessage(page)).toHaveCount(0);
  });

  test('a check refused on another page deletes the saved chat too', async ({ page }) => {
    backend.answer = failsWith(403);
    await page.goto('/dashboard');
    await expectNothingLeftOf(ALICE, page);
  });

  test('offline with saved chats that are too old: it says so and does not just wait', async ({
    page,
  }) => {
    await page.goto('/favicon.png');
    await page.evaluate(async () => {
      const open = indexedDB.open('keyval-store');
      await new Promise((resolve) => (open.onsuccess = resolve));
      const store = open.result.transaction('keyval', 'readwrite').objectStore('keyval');
      const keys = store.getAllKeys();
      const values = store.getAll();
      await new Promise((resolve) => (values.onsuccess = resolve));
      keys.result.forEach((key, i) => {
        const record = values.result[i] as { timestamp?: number };
        if (record.timestamp) {
          store.put({ ...record, timestamp: record.timestamp - 25 * 3_600_000 }, key);
        }
      });
      await new Promise((resolve) => (store.transaction.oncomplete = resolve));
      open.result.close();
    });
    backend.answer = unreachable;
    await page.goto(CHAT);
    await expect(page.getByText('Could not verify your session')).toBeVisible();
    await expect(lastMessage(page)).toHaveCount(0);
  });

  test('approval withdrawn: the saved chat is deleted and the approval page is shown', async ({
    page,
  }) => {
    const answer = backend.holdSession();
    backend.sent = [];
    await page.goto(CHAT);
    await expect(lastMessage(page)).toBeVisible();
    answer(signedInAs({ ...ALICE, user: { ...ALICE.user, status: 'pending' } }));
    await expect(page.getByText(/approv/i).first()).toBeVisible();
    await expect(lastMessage(page)).toHaveCount(0);
    expect(backend.sent.filter((entry) => entry.includes('/api/projects'))).toEqual([]);
    await expectNothingLeftOf(ALICE, page);
  });

  test('a second factor is still owed: the saved chat is deleted and the code is asked for', async ({
    page,
  }) => {
    const answer = backend.holdSession();
    backend.sent = [];
    await page.goto(CHAT);
    await expect(lastMessage(page)).toBeVisible();
    const owing = { ...ALICE, user: { ...ALICE.user, twoFactorEnabled: true } };
    answer(signedInAs(owing));
    await expect(page.locator('#two-factor-title')).toBeVisible();
    await expect(lastMessage(page)).toHaveCount(0);
    expect(backend.sent.filter((entry) => entry.includes('/api/projects'))).toEqual([]);
    await expectNothingLeftOf(ALICE, page);
  });

  test('a changed role is not taken from the device: it applies when the server answers', async ({
    page,
  }) => {
    const answer = backend.holdSession();
    await page.goto(CHAT);
    await expect(lastMessage(page)).toBeVisible();
    // Inside a project the entry sits in a menu that slides in. Text finds it there too.
    const adminEntry = page.getByText('Admin', { exact: true });
    await expect(adminEntry).toHaveCount(0);
    answer(signedInAs({ ...ALICE, user: { ...ALICE.user, role: 'superadmin' } }));
    await expect(composer(page)).toBeEnabled();
    await expect(lastMessage(page)).toBeVisible();
    if ((page.viewportSize()?.width ?? 0) < 768) {
      await page.getByRole('button', { name: 'Open navigation menu' }).click();
    }
    await page.getByRole('button', { name: /show global navigation/i }).click();
    await expect(adminEntry).toBeInViewport();
  });

  for (const [name, answered] of [
    ['offline', unreachable],
    ['a server error', failsWith(500)],
  ] as const) {
    test(`${name}: the chat stays readable, says why, and recovers`, async ({ page }) => {
      backend.answer = answered;
      backend.sent = [];
      await page.goto(CHAT);
      await expect(lastMessage(page)).toBeVisible();
      await expect(notice(page)).toBeVisible();
      const diskWhileDown = await readDisk(page);
      expect(diskWhileDown.hint).not.toBeNull();
      expect(JSON.stringify(diskWhileDown.records)).toContain(LAST_MESSAGE);
      await page.waitForTimeout(2_600);
      expect(backend.sentBeyondSessionCheck).toEqual([]);
      await expect(composer(page)).toBeDisabled();
      expect(await readDisk(page)).toEqual(diskWhileDown);
      await assertNoOverflow(page);
      await screenshot(page, `saved-chat-${answered === unreachable ? 'offline' : 'error'}`, {
        scopeToProject: true,
      });
      if (answered === unreachable) {
        await page.emulateMedia({ colorScheme: 'light' });
        await screenshot(page, 'saved-chat-offline-light', { scopeToProject: true });
      }

      if (answered === unreachable) {
        // Without a connection a check fails at once: the tap has to be seen all the same.
        await notice(page).getByRole('button', { name: 'Try again' }).click();
        await expect(notice(page).getByRole('button', { name: 'Checking...' })).toBeVisible();
        const answer = backend.holdSession();
        await notice(page).getByRole('button', { name: 'Try again' }).click();
        answer(signedInAs(ALICE));
      } else {
        // Nobody taps anything: the page asks again by itself.
        backend.answer = signedInAs(ALICE);
      }
      await expect(notice(page)).toHaveCount(0, { timeout: 10_000 });
      await expect(composer(page)).toBeEnabled();
      await expect
        .poll(() => backend.sent)
        .toContain('GET /api/projects/proj-test-1/sessions/session-1');
    });
  }

  test('an answer tapped in a notification is sent once, after the check', async ({ page }) => {
    const answer = backend.holdSession();
    backend.sent = [];
    await page.goto(`${CHAT}#attentionMarker=marker-1&attentionAnswer=yes`);
    await expect(lastMessage(page)).toBeVisible();
    await page.waitForTimeout(500);
    expect(backend.sentBeyondSessionCheck).toEqual([]);

    answer(signedInAs(ALICE));
    const answers = () => backend.sent.filter((entry) => entry.includes('marker-1'));
    await expect.poll(answers).toHaveLength(1);
    await page.waitForTimeout(500);
    expect(answers()).toHaveLength(1);
  });

  test('a project the server now refuses is not shown first again', async ({ context, page }) => {
    backend.project = { status: 403, json: { error: 'FORBIDDEN', message: 'No access' } };
    await page.goto(CHAT);
    await expect(page.getByText('No access')).toBeVisible();
    await expect(lastMessage(page)).toHaveCount(0);
    await expect
      .poll(async () => JSON.stringify(await readDisk(page)).includes('testuser/test-repo'))
      .toBe(false);
    await page.close();

    backend.holdSession();
    const next = await context.newPage();
    await next.goto(CHAT);
    await expect(next.getByLabel('Verifying your session')).toBeVisible();
    await next.waitForTimeout(1_000);
    await expect(lastMessage(next)).toHaveCount(0);
  });

  test('any other page waits for the session check', async ({ page }) => {
    const answer = backend.holdSession();
    await page.goto('/projects/proj-test-1/settings');
    await expect(page.getByLabel('Verifying your session')).toBeVisible();
    answer(signedInAs(ALICE));
    await expect(page.getByText('Test Project').first()).toBeAttached();
  });
});

/** What the installed app keeps on the device to show a chat first; a browser tab adds none of it. */
async function savedForChatFirst(page: Page): Promise<{ hint: string | null; copies: string[] }> {
  const { records, hint } = await readDisk(page);
  const copies = Object.entries(records).filter(([key]) => key.includes('saved-copy'));
  return { hint, copies: copies.map(([, copy]) => copy) };
}

const SAVED_TEXTS = [LAST_MESSAGE, TOPIC, PROJECT.name, ALICE.user.name];

/** Before the session check answers, a browser tab names neither the chat, the project nor the user. */
async function expectOnlyTheWait(page: Page): Promise<void> {
  await expect(page.getByLabel('Verifying your session')).toBeVisible();
  // Long enough for a saved chat to be read and drawn.
  await page.waitForTimeout(1_000);
  await expect(page.getByLabel('Verifying your session')).toBeVisible();
  await expect(page.getByTestId('saved-chat-frame')).toHaveCount(0);
  await expect(lastMessage(page)).toHaveCount(0);
  // The whole text of the page, drawn or not.
  const text = await page.locator('body').textContent();
  for (const saved of SAVED_TEXTS) expect(text).not.toContain(saved);
  // Nothing about the user or the chat is asked for either; what the sign-in page offers is public.
  expect([...new Set(backend.sent)].sort()).toEqual([
    'GET /api/auth/get-session',
    'GET /api/config/platform-capabilities',
  ]);
}

/** Select the first message's text, as a reader's drag would. */
async function selectFirstMessage(page: Page): Promise<void> {
  await page.evaluate(() => {
    const paragraph = document.querySelector('[data-comment-anchor] p');
    if (!paragraph) throw new Error('no message to select');
    window.getSelection()?.selectAllChildren(paragraph);
    document.dispatchEvent(new Event('selectionchange'));
    document.dispatchEvent(new Event('mouseup'));
  });
}

// The build under test sets no VITE_CHAT_PAINT_BEFORE_AUTH, and nothing here says the page is
// installed: this is the default an ordinary browser tab gets.
test.describe('Saved chat before the session check, browser tab', () => {
  test('waits for the session check and saves nothing for it', async ({ context, page }) => {
    await saveChat(context, false);
    const answer = backend.holdSession();
    backend.sent = [];
    await page.goto(CHAT);
    await expectOnlyTheWait(page);
    // The chat itself is on the device, so it is the wait that keeps it off the screen.
    expect(JSON.stringify((await readDisk(page)).records)).toContain(LAST_MESSAGE);
    expect(await savedForChatFirst(page)).toEqual({ hint: null, copies: [] });

    answer(signedInAs(ALICE));
    await expect(lastMessage(page)).toBeVisible();
    await expect(composer(page)).toBeEnabled();
    // Control: once confirmed, the same page does hold those texts (a phone never names the user).
    const isWide = (page.viewportSize()?.width ?? 0) >= 1024;
    for (const saved of SAVED_TEXTS.filter((text) => isWide || text !== ALICE.user.name)) {
      await expect(page.locator('body')).toContainText(saved);
    }
    await expect(page.getByTestId('saved-chat-frame')).toHaveCount(0);
    // Longer than the gap between two writes of the saved cache.
    await page.waitForTimeout(1_500);
    expect(await savedForChatFirst(page)).toEqual({ hint: null, copies: [] });
  });

  test('offline, it says so and shows nothing saved', async ({ context, page }) => {
    await saveChat(context, false);
    backend.answer = unreachable;
    await page.goto(CHAT);
    await expect(page.getByText('Could not verify your session')).toBeVisible();
    await expect(lastMessage(page)).toHaveCount(0);
    await expect(page.getByTestId('saved-chat-frame')).toHaveCount(0);
    expect(await savedForChatFirst(page)).toEqual({ hint: null, copies: [] });
  });

  test.describe('on a device where the installed app saved this chat', () => {
    // One browser profile: the installed app and its tabs share their storage. The tests above
    // show that the installed app opens the chat first from this same disk.
    test.beforeEach(async ({ context }) => {
      const installed = await context.newPage();
      await runAsInstalledApp(installed);
      await saveChat(context, true, installed);
    });

    test('still waits for the session check', async ({ page }) => {
      const answer = backend.holdSession();
      backend.sent = [];
      await page.goto(CHAT);
      await expectOnlyTheWait(page);
      const left = await savedForChatFirst(page);
      expect(left.hint).toContain(ALICE.user.name);
      expect(left.copies).toHaveLength(1);

      answer(signedInAs(ALICE));
      await expect(composer(page)).toBeEnabled();
      // Longer than the gap between two writes. The tab renews nothing the installed app saved.
      await page.waitForTimeout(1_500);
      expect(await savedForChatFirst(page)).toEqual(left);
    });

    test('still opens the chat only once the project details arrive', async ({ page }) => {
      const releaseProject = backend.holdProject();
      await page.goto(CHAT);
      await expect.poll(() => backend.projectAsked).toBe(true);
      await page.waitForTimeout(1_000);
      await expect(lastMessage(page)).toHaveCount(0);
      releaseProject();
      await expect(lastMessage(page)).toBeVisible();
    });
  });
});
