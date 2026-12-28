/**
 * Visual audit for SAM notice rows in project chat (rule 17).
 *
 * Messages SAM injects into a chat render as one quiet line that expands on tap into detail,
 * quoted text, entity cards and the agent text. Mounts the real project chat route against
 * mocked APIs; the stress cases are a 200+ character headline, eight cards, a long unbroken
 * quote with a URL, a notice with no cards, and a multi-line system log (rule 56).
 */

import { expect, type Locator, type Page, test, type WebSocketRoute } from '@playwright/test';

import {
  assertNoOverflow,
  makeIdleSessionState,
  makeMockProject,
  makeMockUser,
  screenshot,
  setupSleepingChatMocks,
} from './audit-helpers';

const MOCK_USER = makeMockUser({
  email: 'test@example.com',
  name: 'Test User',
  role: 'superadmin',
  sessionId: 'session-test-1',
  userId: 'user-test-1',
});

const MOCK_PROJECT = makeMockProject();

const SESSION = {
  id: 'session-1',
  projectId: 'proj-test-1',
  taskId: 'task-session-1',
  topic: 'Auth cleanup: redirect loop and billing migration',
  status: 'active',
  workspaceId: null,
  nodeId: null,
  branch: 'sam/auth-cleanup',
  startedAt: Date.parse('2026-01-15T10:00:00Z'),
  lastMessageAt: Date.parse('2026-01-15T10:40:00Z'),
  createdAt: Date.parse('2026-01-15T10:00:00Z'),
  updatedAt: Date.parse('2026-01-15T10:40:00Z'),
  stoppedAt: null,
  viewerAccess: 'owner',
};

const LONG_TITLE =
  'Audit every place the platform injects messages into a chat and replace raw identifiers with readable notices across the API, the web app and the VM agent, including legacy paths';
const UNBROKEN =
  'https://github.com/raphaeltm/simple-agent-manager/pull/2551/files#diff-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function delivery(source: string, samNotice: Record<string, unknown>) {
  return { source, kind: 'durable_prompt_delivery', deliveryId: `d-${source}`, samNotice };
}

let t = Date.parse('2026-01-15T10:00:00Z');
function message(
  id: string,
  role: 'user' | 'assistant' | 'system',
  content: string,
  toolMetadata: Record<string, unknown> | null = null
) {
  t += 60_000;
  return { id, sessionId: 'session-1', role, content, toolMetadata, createdAt: t, sequence: t };
}

const MESSAGES = [
  message('u1', 'user', 'Split the auth cleanup into two subtasks and tell me when both are done.'),
  message('a1', 'assistant', "Dispatched both subtasks. I'll report back once each has a PR."),
  message(
    'n-done',
    'user',
    'SAM durable orchestration event: a wait_for_subtasks subscription resolved.\n\n{"waitId":"01M6R7C5M2","reason":"condition_met","children":[{"taskId":"child-1","status":"completed"}]}',
    delivery('parent_wakeup', {
      v: 1,
      type: 'subtask.completed',
      headline: 'Subtask finished: Fix login redirect loop on expired sessions',
      severity: 'success',
      refs: [
        {
          kind: 'task',
          id: 'child-1',
          label: 'Fix login redirect loop on expired sessions',
          status: 'Completed',
        },
        {
          kind: 'pull_request',
          id: '2551',
          label: 'fix(web): stop redirect loop when the session cookie expires',
          status: 'Checks passing',
          url: 'https://github.com/raphaeltm/simple-agent-manager/pull/2551',
        },
      ],
    })
  ),
  message(
    'n-agent',
    'user',
    'SAM notice (system-generated, not a human message): agent message batch 01M6R7J has 1 new message(s) on channel agent-dm.4f1c0e9a7b. Event IDs: 01M6R7J1.',
    delivery('project_event_wake', {
      v: 1,
      type: 'agent.message',
      headline: 'Message from another agent',
      severity: 'info',
      quote: {
        from: 'Another agent',
        text: `Heads up: #2551 changes the cookie name <b>&amp;</b> 🚀 See ${UNBROKEN}`,
      },
      refs: [{ kind: 'task', id: 'reviewer-1', label: 'Review open auth pull requests' }],
    })
  ),
  message(
    'n-many',
    'user',
    'SAM durable orchestration event: a wait_for_subtasks subscription resolved.',
    delivery('parent_wakeup', {
      v: 1,
      type: 'subtask.failed',
      headline: `Subtask finished: ${LONG_TITLE}`,
      severity: 'error',
      refs: Array.from({ length: 8 }, (_, i) => ({
        kind: i % 2 ? 'task' : 'idea',
        id: `ref-${i}`,
        label: i === 0 ? LONG_TITLE : `Linked item number ${i + 1}`,
        status: i === 1 ? 'Failed' : i === 3 ? 'Running' : null,
      })),
    })
  ),
  message(
    'a2',
    'assistant',
    'The redirect fix is in #2551. Rewriting the billing migration to use ALTER TABLE.'
  ),
  message(
    'n-checkin',
    'user',
    '[SAM Orchestrator Check-In] Your task appears to have stalled — no activity detected for several minutes.',
    {
      source: 'sam_orchestrator',
      kind: 'reconciliation_checkin',
      deliveryId: 'ci-1',
      samNotice: {
        v: 1,
        type: 'checkin.stalled',
        headline: 'SAM asked the agent for a progress update',
        detail:
          "No activity for 12 minutes. If the agent doesn't reply soon, the task is marked failed.",
        severity: 'info',
        refs: [],
      },
    }
  ),
  message(
    's-log',
    'system',
    'Workspace build failed\n# Step 1/23 : FROM node:18\n* Installing dependencies...\nnpm ERR! code ERESOLVE'
  ),
];

async function openChat(page: Page, { session = SESSION, messages = MESSAGES } = {}) {
  await page.addInitScript(() => {
    window.localStorage.setItem('sam-onboarding-wizard-dismissed-user-test-1', 'true');
  });
  await setupSleepingChatMocks(page, {
    user: MOCK_USER,
    project: MOCK_PROJECT,
    session,
    messages,
    state: makeIdleSessionState(),
    ownTask: {
      id: 'child-1',
      title: 'Fix login redirect loop on expired sessions',
      status: 'completed',
      executionStep: null,
      errorMessage: null,
      outputBranch: 'sam/fix-login-loop',
      outputSummary:
        'Expired sessions now clear the cookie before redirecting, so the login page no longer bounces back to the dashboard.',
      outputPrUrl: 'https://github.com/raphaeltm/simple-agent-manager/pull/2551',
      startedAt: '2026-01-15T10:00:00Z',
      workspaceId: null,
    },
  });
  await page.goto('/projects/proj-test-1/chat/session-1');
  // The newest message, not a notice row: a tall one can keep every notice row out of the list.
  await expect(page.locator('[data-item-index]').last()).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('body')).not.toContainText('Do you have a cloud hosting account?');
}

function noticeRow(page: Page, type: string) {
  return page.locator(`[data-testid="sam-notice-row"][data-notice-type="${type}"]`).first();
}

/**
 * Scroll the conversation down, as a reader would, until a notice row is mounted, then expand
 * it. The log is virtualized: expanding an earlier row pushes later rows out of the rendered
 * window, and the list may re-measure and remount a row between locating and clicking it, so
 * scroll and click are retried together until the row reports itself expanded.
 */
async function expandNoticeBelow(page: Page, type: string) {
  const row = noticeRow(page, type);
  const toggle = row.locator('> button');
  const scroller = page.getByRole('log', { name: 'Conversation' }).getByTestId('virtuoso-scroller');
  await expect(async () => {
    if ((await row.count()) === 0) await scroller.evaluate((el) => el.scrollBy(0, 240));
    if ((await toggle.getAttribute('aria-expanded', { timeout: 250 })) !== 'true') {
      await toggle.click({ timeout: 1_000 });
    }
    await expect(toggle).toHaveAttribute('aria-expanded', 'true', { timeout: 500 });
  }).toPass({ timeout: 10_000 });
  return row;
}

const TALL_ANSWER = Array.from(
  { length: 60 },
  (_, i) => `${i + 1}. A short fact about rivers, one per line.`
).join('\n');

/** An open chat, and the way the server ends it when its machine is removed. */
async function openChatThatWillEnd(page: Page, messages: typeof MESSAGES) {
  const session = { ...SESSION };
  const served = [...messages];
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket('**/api/projects/**', (socket) => void sockets.push(socket));
  await openChat(page, { session, messages: served });
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  const send = (type: string, payload: unknown) =>
    sockets.forEach((socket) => socket.send(JSON.stringify({ type, payload })));

  return {
    row: noticeRow(page, 'system.chat_ended'),
    end: async (
      beforeStop: () => Promise<void> = async () => {},
      { reasonLater = false }: { reasonLater?: boolean } = {}
    ) => {
      const reason = message(
        'removed-machine',
        'system',
        'This chat has ended because the machine or workspace it ran on was removed.\nChanges that were not pushed or saved elsewhere may be lost. You can still read this chat, and continue the work in a new one.',
        { source: 'chat_ended' }
      );
      let explain = () => {};
      if (reasonLater) {
        // This reader missed the message. The page reads the chat again when it ends, and that
        // answer takes its time.
        const answered = new Promise<void>((resolve) => (explain = resolve));
        await page.route(/\/sessions\/session-1(\?|$)/, async (route) => {
          await answered;
          await route.fallback();
        });
      } else {
        send('message.new', reason);
      }
      served.push(reason);
      session.status = 'stopped';
      await beforeStop();
      send('session.stopped', { sessionId: SESSION.id });
      await expect(page.getByRole('button', { name: 'Fork', exact: true })).toBeVisible();
      return explain;
    },
  };
}

async function assertReasonInView(page: Page, row: Locator) {
  await expect(row.getByText(/continue the work in a new one\.$/)).toBeInViewport({ ratio: 1 });
  await expect(row.getByText(/the machine or workspace it ran on was removed\.$/)).toBeInViewport({
    ratio: 1,
  });
}

/** Every card and quote stays inside the conversation log, measured in page coordinates. */
async function assertInsideLog(page: Page, selector: string) {
  const log = await page.getByRole('log', { name: 'Conversation' }).boundingBox();
  expect(log).not.toBeNull();
  const boxes = await page.locator(selector).evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right };
    })
  );
  expect(boxes.length).toBeGreaterThan(0);
  for (const box of boxes) {
    expect(box.left).toBeGreaterThanOrEqual(log!.x - 1);
    expect(box.right).toBeLessThanOrEqual(log!.x + log!.width + 1);
  }
}

for (const viewport of [
  { name: 'Mobile', width: 375, height: 667, isMobile: true },
  { name: 'Desktop', width: 1280, height: 800, isMobile: false },
]) {
  test.describe(`SAM notice rows — ${viewport.name}`, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: viewport.isMobile,
    });

    test('collapsed notices are one line each, between real messages', async ({ page }) => {
      await openChat(page);
      // Position the reader at the last row for this presentation audit. Initial
      // scroll anchoring is separate; the virtualizer can mount an earlier window.
      const scroller = page
        .getByRole('log', { name: 'Conversation' })
        .getByTestId('virtuoso-scroller');
      await expect(async () => {
        await scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight));
        await expect(noticeRow(page, 'system.message')).toBeVisible({ timeout: 500 });
      }).toPass({ timeout: 10_000 });
      // Liveness: the agent's reply renders normally between the notices.
      await expect(page.getByText('The redirect fix is in #2551.')).toBeVisible();
      await expect(noticeRow(page, 'checkin.stalled')).toBeVisible();
      await expect(noticeRow(page, 'system.message')).toBeVisible();
      // Read one mounted window atomically: virtualization can remove a row between
      // enumerating dynamic nth locators and checking their state or geometry.
      const toggles = await page
        .locator('[data-testid="sam-notice-row"] > button')
        .evaluateAll((buttons) =>
          buttons.map((button) => ({
            expanded: button.getAttribute('aria-expanded'),
            height: button.getBoundingClientRect().height,
          }))
        );
      expect(toggles.length).toBeGreaterThan(0);
      for (const toggle of toggles) {
        expect(toggle.expanded).toBe('false');
        expect(toggle.height).toBeLessThanOrEqual(40);
      }
      // The ID-heavy agent text stays hidden.
      await expect(page.getByText(/wait_for_subtasks/)).toHaveCount(0);
      await assertNoOverflow(page);
      await screenshot(page, `sam-notice-rows-collapsed-${viewport.name.toLowerCase()}`);
    });

    test('a subtask notice expands into cards and the agent text', async ({ page }) => {
      await openChat(page);
      const row = noticeRow(page, 'subtask.completed');
      await row.getByRole('button', { name: /Subtask finished: Fix login/ }).click();
      await expect(row.getByTestId('sam-notice-ref')).toHaveCount(2);
      await expect(row.getByTestId('sam-notice-ref').nth(1)).toHaveAttribute(
        'href',
        'https://github.com/raphaeltm/simple-agent-manager/pull/2551'
      );
      await row.getByText('Show what the agent saw').click();
      await expect(row.locator('pre')).toContainText('wait_for_subtasks');
      await assertInsideLog(page, '[data-testid="sam-notice-ref"]');
      await assertNoOverflow(page);
      await row.scrollIntoViewIfNeeded();
      await screenshot(page, `sam-notice-rows-expanded-${viewport.name.toLowerCase()}`);
    });

    test('a long quote, a long headline and eight cards stay inside the conversation', async ({
      page,
    }) => {
      await openChat(page);
      const agent = noticeRow(page, 'agent.message');
      await agent.getByRole('button', { name: /Message from another agent/ }).click();
      await expect(agent.getByText('not written by SAM', { exact: false })).toBeVisible();
      // Special characters render as text, never as markup.
      await expect(agent.locator('blockquote')).toContainText('<b>&amp;</b> 🚀');
      await expect(agent.locator('blockquote b')).toHaveCount(0);
      const many = await expandNoticeBelow(page, 'subtask.failed');
      await expect(many.getByTestId('sam-notice-ref')).toHaveCount(8);
      // The expanded headline wraps; the icon, time and chevron must stay beside its first
      // line, not drift to the middle of the block.
      const toggle = many.locator('> button');
      const layout = await toggle.evaluate((button) => {
        const headline = button.querySelector('span')!.getBoundingClientRect();
        const icon = button.querySelector('svg')!.getBoundingClientRect();
        const chevron = button.querySelector('svg:last-of-type')!.getBoundingClientRect();
        return { headline, icon, chevron };
      });
      expect(layout.headline.height).toBeGreaterThan(40);
      expect(layout.icon.top - layout.headline.top).toBeLessThanOrEqual(6);
      expect(layout.chevron.top - layout.headline.top).toBeLessThanOrEqual(6);
      await assertInsideLog(
        page,
        '[data-testid="sam-notice-ref"], [data-testid="sam-notice-body"] figure'
      );
      await assertNoOverflow(page);
      await screenshot(page, `sam-notice-rows-stress-${viewport.name.toLowerCase()}`);
      await many.scrollIntoViewIfNeeded();
      await screenshot(page, `sam-notice-rows-many-cards-${viewport.name.toLowerCase()}`);
    });

    test('a task card opens a quick-look dialog with live task data', async ({ page }) => {
      await openChat(page);
      const row = noticeRow(page, 'subtask.completed');
      await row.locator('> button').click();
      await row.getByTestId('sam-notice-ref').first().click();
      const dialog = page.getByTestId('sam-notice-task-dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Expired sessions now clear the cookie');
      await expect(dialog.getByRole('link', { name: 'Open its chat' })).toHaveAttribute(
        'href',
        '/projects/proj-test-1/tasks/child-1'
      );
      const box = await dialog.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
      await assertNoOverflow(page);
      await screenshot(page, `sam-notice-rows-dialog-${viewport.name.toLowerCase()}`);
    });

    test('a chat that ends in front of its reader shows why, without a tap or a scroll', async ({
      page,
    }) => {
      const { row, end } = await openChatThatWillEnd(page, MESSAGES);
      await end(async () => {
        await expect(row).toBeVisible();
        // The server stops the session a moment after it wrote the reason. By then the list has
        // scrolled to the reason, and the ended chat's panes take that room away again.
        await page.waitForTimeout(400);
      });
      await assertReasonInView(page, row);
      await assertInsideLog(page, '[data-notice-type="system.chat_ended"]');
      await assertNoOverflow(page);
      await screenshot(page, `sam-notice-chat-ended-${viewport.name.toLowerCase()}`);
    });

    // The newest message is taller than the screen, so the chat can open away from its end.
    const TALL = [...MESSAGES, message('a-tall', 'assistant', TALL_ANSWER)];

    test('a chat that opened away from its end still shows why it ended', async ({ page }) => {
      const { row, end } = await openChatThatWillEnd(page, TALL);
      // Whether the list opens there depends on timing.
      await awayFromEnd(page);
      // Longer than the time in which the list itself may still be on its way to the end.
      await page.waitForTimeout(2_500);
      await end();
      await assertReasonInView(page, row);
      await assertNoOverflow(page);
    });

    /** Opens the chat away from its end, as a tall newest message can. Nothing the reader did. */
    async function awayFromEnd(page: Page) {
      await page.waitForTimeout(1_000);
      const scroller = page
        .getByRole('log', { name: 'Conversation' })
        .getByTestId('virtuoso-scroller');
      await scroller.evaluate((el) => el.scrollBy(0, -300));
      await expect(page.getByRole('button', { name: 'Scroll to bottom' })).toBeVisible();
      return scroller;
    }

    test('a reason that arrives after the chat ended comes into view too', async ({ page }) => {
      const { row, end } = await openChatThatWillEnd(page, TALL);
      await awayFromEnd(page);
      await page.waitForTimeout(2_500);
      const explain = await end(undefined, { reasonLater: true });
      // Longer than the time in which an ended chat still settles.
      await page.waitForTimeout(3_500);
      await expect(row).toHaveCount(0);
      explain();
      await assertReasonInView(page, row);
    });

    for (const [what, by] of [
      ['scrolled up', -100],
      ['read on below', 100],
    ] as const) {
      test(`a late reason does not move a reader who ${what} after the end`, async ({ page }) => {
        const { row, end } = await openChatThatWillEnd(page, TALL);
        const scroller = await awayFromEnd(page);
        await page.waitForTimeout(2_500);
        const explain = await end(undefined, { reasonLater: true });
        await page.waitForTimeout(500);
        await scroller.evaluate((el, deltaY) => {
          el.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
          el.scrollBy(0, deltaY);
        }, by);
        await page.waitForTimeout(500);
        const before = await scroller.evaluate((el) => el.scrollTop);
        const read = page.waitForResponse(/\/sessions\/session-1(\?|$)/);
        explain();
        await read;
        await page.waitForTimeout(1_000);
        expect(Math.abs((await scroller.evaluate((el) => el.scrollTop)) - before)).toBeLessThan(2);
        await expect(row.filter({ visible: true })).not.toBeInViewport();
      });
    }

    for (const input of ['wheel', 'keyboard', 'scrollbar'] as const) {
      for (const wait of [2_500, 100]) {
        test(`a reader who scrolled up by ${input} keeps their place when the chat ends ${wait} ms later`, async ({
          page,
        }) => {
          const { row, end } = await openChatThatWillEnd(page, TALL);
          const log = page.getByRole('log', { name: 'Conversation' });
          const scroller = log.getByTestId('virtuoso-scroller');
          // The list's own movement after opening is over once its position stays the same.
          await page.waitForTimeout(1_000);
          await scroller.evaluate((el, by) => {
            // Headless browsers draw no scrollbar to drag, so its events are sent.
            const event = {
              wheel: () => new WheelEvent('wheel', { deltaY: -200, bubbles: true }),
              keyboard: () => new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }),
              scrollbar: () => new PointerEvent('pointerdown', { buttons: 1, bubbles: true }),
            }[by]();
            el.dispatchEvent(event);
            el.scrollBy(0, -200);
          }, input);
          await expect(page.getByRole('button', { name: 'Scroll to bottom' })).toBeVisible();
          await page.waitForTimeout(wait);
          const before = await scroller.evaluate((el) => el.scrollTop);
          await end();
          await page.waitForTimeout(1_000);
          const after = await scroller.evaluate((el) => el.scrollTop);
          expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
          await expect(row.filter({ visible: true })).not.toBeInViewport();
        });
      }
    }

    for (const type of ['wheel', 'keydown', 'pointerdown']) {
      test(`the list stops following the end of a chat after ${type}`, async ({ page }) => {
        // An ended chat stops settling after three seconds anyway. Here it never does, so that only
        // the reader's input can end it, however slow this browser is.
        await page.addInitScript((settleMs) => {
          const { setTimeout } = window;
          window.setTimeout = ((run: TimerHandler, ms?: number, ...rest: unknown[]) =>
            setTimeout(run, ms === settleMs ? 600_000 : ms, ...rest)) as typeof window.setTimeout;
        }, 3_000);
        const { row, end } = await openChatThatWillEnd(page, TALL);
        const scroller = page
          .getByRole('log', { name: 'Conversation' })
          .getByTestId('virtuoso-scroller');
        await page.waitForTimeout(1_000);
        await end();
        await assertReasonInView(page, row);
        // The button from before the end can still be there. Only a new one says that the list knows
        // of the scroll below.
        const toEnd = page.getByRole('button', { name: 'Scroll to bottom' });
        await expect(toEnd).toBeHidden();
        // The list also scrolls to a new message by itself, and not always at once. That would undo
        // the scroll below. Input right after the end is what the tests of a late reason have.
        await page.waitForTimeout(1_000);
        const top = await scroller.evaluate((el, name) => {
          el.dispatchEvent(new Event(name, { bubbles: true }));
          el.scrollBy(0, -300);
          return el.scrollTop;
        }, type);
        // The list itself stays at its end on a resize, until it knows that it was scrolled away.
        await expect(toEnd).toBeVisible();
        // The room for the conversation changes again, as when a pane of the ended chat appears.
        await page.setViewportSize({ width: viewport.width, height: viewport.height - 40 });
        await page.waitForTimeout(1_000);
        const after = await scroller.evaluate((el) => el.scrollTop);
        expect(Math.abs(after - top)).toBeLessThanOrEqual(60);
      });
    }

    test('a system row and a no-card notice expand cleanly', async ({ page }) => {
      await openChat(page);
      // The last row can start below the virtualized window. Scroll it into the log
      // before expanding, as with the other notices below the initial viewport.
      const system = await expandNoticeBelow(page, 'system.message');
      await expect(system.locator('> button')).toHaveAccessibleName(/Workspace build failed/);
      await system.getByText('Show full message').click();
      await expect(system.locator('pre')).toContainText('npm ERR! code ERESOLVE');
      const checkin = noticeRow(page, 'checkin.stalled');
      await checkin.locator('> button').click();
      await expect(checkin).toContainText('No activity for 12 minutes.');
      await expect(checkin.getByTestId('sam-notice-ref')).toHaveCount(0);
      await assertNoOverflow(page);
      await system.scrollIntoViewIfNeeded();
      await screenshot(page, `sam-notice-rows-system-${viewport.name.toLowerCase()}`);
    });
  });
}
