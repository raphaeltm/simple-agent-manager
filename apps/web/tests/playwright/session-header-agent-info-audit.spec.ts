import { expect, type Page, test } from '@playwright/test';

import { assertNoClippedOverflow } from './audit-helpers';
import { makeSession, makeTask, NOW, respondJson, setupApiMocks } from './fixtures/session-audit';

// ---------------------------------------------------------------------------
// Visual audit for agent info in the SessionHeader expanded panel.
//
// Verifies that agent type, task mode, and profile hint display correctly
// in the expanded session details without horizontal overflow.
// ---------------------------------------------------------------------------

async function screenshot(page: Page, name: string) {
  await page.waitForTimeout(800);
  await page.screenshot({
    path: `../../.codex/tmp/playwright-screenshots/${name}.png`,
    fullPage: true,
  });
}

async function expandHeader(page: Page) {
  // The details disclosure is opened by the tool rail's Details action now.
  const expandBtn = page.getByTestId('session-tool-details').first();
  await expandBtn.waitFor({ state: 'visible', timeout: 10000 });
  await expandBtn.click();
  await page.waitForTimeout(300);
}

/** Matches `useIsMobile`: at 767px and below the header is one row and opens a sheet. */
function isPhone(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) <= 767;
}

/** On a phone the chips and the public-ports switch live in the session-info sheet. */
async function openSessionInfoOnPhone(page: Page) {
  if (!isPhone(page)) return;
  await page.getByRole('button', { name: /Show session info/ }).click();
  await expect(page.getByTestId('session-info-sheet')).toBeVisible();
}

async function expectSessionState(page: Page, label: string) {
  if (isPhone(page)) {
    // The phone row shows the state as a dot; its name is on the title button.
    await expect(
      page.getByRole('button', { name: new RegExp(`\\. ${label}\\. Show session info`) })
    ).toBeVisible();
  } else {
    await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
  }
}

async function assertNoOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth
  );
  expect(overflow).toBe(false);
}

const STRESS_TITLE =
  'Investigate a crowded mobile session header with a long conversation title, unicode Ω, HTML-looking text <script>alert(1)</script>, and a single-super-long-token-that-must-wrap-without-breaking-the-layout-abcdefghijklmnopqrstuvwxyz0123456789';

const STRESS_INITIAL_PROMPT =
  'Please review the production conversation header and make the full title plus initial prompt easy to inspect on mobile.\n\nInclude a very long sentence, unicode Ω, emoji-like text, escaped-looking HTML <script>alert(1)</script>, and enough detail to prove the prompt panel scrolls instead of pushing controls off screen. '.repeat(
    3
  );

function makeStressPorts() {
  return Array.from({ length: 50 }, (_, index) => {
    const port = 3000 + index;
    return {
      port,
      address: '127.0.0.1',
      label: `Stress forwarded service ${index + 1}`,
      url: `https://ws-ws-1--${port}.workspaces.example.com`,
      detectedAt: new Date(NOW - index * 1000).toISOString(),
    };
  });
}

function makeStressInitialMessage() {
  return {
    id: 'msg-initial-prompt',
    sessionId: 'chat-session-1',
    role: 'user',
    content: STRESS_INITIAL_PROMPT,
    toolMetadata: null,
    createdAt: NOW - 900000,
  };
}

function makeSleepingSession() {
  return makeSession({
    topic: 'Persistent VM session with saved uncommitted work',
    status: 'sleeping',
    isIdle: true,
    agentCompletedAt: NOW - 6 * 60 * 60 * 1000,
    lastMessageAt: NOW - 6 * 60 * 60 * 1000,
    task: {
      id: 'task-1',
      status: 'completed',
      executionStep: null,
      errorMessage: null,
      outputBranch: 'sam/persistent-session',
      outputPrUrl: null,
      outputSummary: null,
      finalizedAt: new Date(NOW - 6 * 60 * 60 * 1000).toISOString(),
      taskMode: 'conversation',
      agentProfileHint: 'codex-persistent',
    },
  });
}

test.describe('SessionHeader Agent Info — Mobile', () => {
  test('sleeping VM session stays visible and the composer queues its wake', async ({ page }) => {
    await setupApiMocks(page, {
      session: makeSleepingSession(),
      workspace: { status: 'deleted', url: null },
    });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');

    await expectSessionState(page, 'Sleeping');
    const composer = page.getByPlaceholder('Send a message to wake the agent...');
    await expect(composer).toBeEnabled();
    const promptRequest = page.waitForRequest(
      (request) =>
        request.method() === 'POST' && request.url().endsWith('/sessions/chat-session-1/prompt')
    );
    await composer.fill('Repeat the saved phrase and read the uncommitted file.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await promptRequest;
    await expect(page.getByText('Waking and restoring session...')).toBeVisible();
    await assertNoOverflow(page);
    await screenshot(page, 'persistent-session-sleep-wake-mobile');
  });

  test('claude-code agent with task mode', async ({ page }) => {
    await setupApiMocks(page);
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);
    await screenshot(page, 'session-header-agent-claude-code-mobile');

    // Verify agent info is visible in the expanded details panel
    await expect(page.getByText('Claude Code')).toBeVisible();
    await assertNoOverflow(page);
  });

  test('openai-codex agent with conversation mode', async ({ page }) => {
    await setupApiMocks(page, {
      session: makeSession({
        agentType: 'openai-codex',
        task: {
          id: 'task-1',
          status: 'in_progress',
          executionStep: 'agent_session',
          errorMessage: null,
          outputBranch: null,
          outputPrUrl: null,
          outputSummary: null,
          finalizedAt: null,
          taskMode: 'conversation',
          agentProfileHint: 'codex-fast',
        },
      }),
    });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);
    await screenshot(page, 'session-header-agent-codex-conversation-mobile');

    await expect(page.getByText('OpenAI Codex')).toBeVisible();
    await expect(page.getByText('Conversation')).toBeVisible();
    await expect(page.getByText('codex-fast')).toBeVisible();
    await assertNoOverflow(page);
  });

  test('no agent info section when all fields are null', async ({ page }) => {
    await setupApiMocks(page, {
      session: makeSession({
        agentType: null,
        task: {
          id: 'task-1',
          status: 'in_progress',
          executionStep: 'agent_session',
          errorMessage: null,
          outputBranch: null,
          outputPrUrl: null,
          outputSummary: null,
          finalizedAt: null,
          taskMode: null,
          agentProfileHint: null,
        },
      }),
    });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);
    await screenshot(page, 'session-header-no-agent-info-mobile');

    // The agent info row should not render at all — no Bot icon visible in details
    const detailsPanel = page.locator('.bg-inset');
    // "Claude Code" and "OpenAI Codex" should not appear in the details panel
    await expect(detailsPanel.getByText('Claude Code')).not.toBeVisible();
    await expect(detailsPanel.getByText('OpenAI Codex')).not.toBeVisible();
    await assertNoOverflow(page);
  });

  test('long profile hint wraps without overflow', async ({ page }) => {
    await setupApiMocks(page, {
      session: makeSession({
        agentType: 'claude-code',
        task: {
          id: 'task-1',
          status: 'in_progress',
          executionStep: 'agent_session',
          errorMessage: null,
          outputBranch: null,
          outputPrUrl: null,
          outputSummary: null,
          finalizedAt: null,
          taskMode: 'task',
          agentProfileHint:
            'custom-profile-with-very-long-name-that-might-overflow-on-mobile-viewport',
        },
      }),
    });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);
    await screenshot(page, 'session-header-long-profile-hint-mobile');
    await assertNoOverflow(page);
  });

  test('fork source context wraps without overflow', async ({ page }) => {
    const parentSession = makeSession({
      id: 'parent-session-with-a-long-id-1234567890',
      taskId: 'parent-task-with-a-long-id-1234567890',
      topic:
        'Parent session title with a very long description, unicode Ω, and escaped-looking text <script>alert(1)</script> that must stay readable',
      startedAt: NOW - 900000,
    });
    const childSession = makeSession({
      id: 'chat-session-1',
      taskId: 'task-1',
      topic: 'Forked follow-up session',
    });

    await setupApiMocks(page, {
      session: childSession,
      sessions: [parentSession, childSession],
      tasks: [
        makeTask({
          id: 'parent-task-with-a-long-id-1234567890',
          title: 'Parent task title fallback',
          parentTaskId: null,
        }),
        makeTask({
          id: 'task-1',
          title: 'Forked follow-up session',
          parentTaskId: 'parent-task-with-a-long-id-1234567890',
        }),
      ],
    });

    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);
    await screenshot(page, 'session-header-source-context-mobile');

    await expect(page.getByRole('heading', { name: 'Source' })).toBeVisible();
    await expect(
      page.getByRole('link', { name: /Parent session title with a very long description/ })
    ).toBeVisible();
    await expect(page.getByTitle(/Parent task:/)).toBeVisible();
    await expect(page.getByTitle(/Parent session:/)).toBeVisible();
    await assertNoOverflow(page);
  });

  test('title-led header handles long title, initial prompt, and many ports', async ({ page }) => {
    await setupApiMocks(page, {
      session: makeSession({
        topic: STRESS_TITLE,
        messageCount: 75,
      }),
      detailHasMore: true,
      messageLookupMessages: [
        makeStressInitialMessage(),
        {
          id: 'msg-followup',
          sessionId: 'chat-session-1',
          role: 'user',
          content: 'Follow-up prompt',
          toolMetadata: null,
          createdAt: NOW - 100000,
        },
      ],
      ports: makeStressPorts(),
      workspace: { portsPublicEnabled: false },
    });

    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    if (isPhone(page)) {
      // One row: the lowest port stays on screen, the other 49 are in the sheet.
      await expect(page.getByRole('link', { name: 'Open port 3000' })).toBeVisible();
    } else {
      await expect(
        page.getByRole('button', { name: 'Show 49 more forwarded ports' })
      ).toBeVisible();
    }
    await expandHeader(page);
    await expect(page.getByText('Initial prompt', { exact: true })).toBeVisible();
    await expect(page.getByText(/Please review the production conversation header/)).toBeVisible();
    if (isPhone(page)) {
      await expect(page.getByTestId('session-port-list').getByRole('link')).toHaveCount(50);
    } else {
      await expect(page.getByText('Ports (50)')).toBeVisible();
    }
    await screenshot(page, 'session-header-title-led-stress-mobile');
    await assertNoOverflow(page);
  });
});

test.describe('SessionHeader Agent Info — Desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

  test('sleeping VM session exposes the same-chat wake gesture', async ({ page }) => {
    await setupApiMocks(page, {
      session: makeSleepingSession(),
      workspace: { status: 'deleted', url: null },
    });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');

    await expectSessionState(page, 'Sleeping');
    const composer = page.getByPlaceholder('Send a message to wake the agent...');
    await expect(composer).toBeEnabled();
    await assertNoOverflow(page);
    await screenshot(page, 'persistent-session-sleep-wake-desktop');
  });

  test('agent info displays on desktop', async ({ page }) => {
    await setupApiMocks(page);
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);
    await screenshot(page, 'session-header-agent-info-desktop');

    await expect(page.getByText('Claude Code')).toBeVisible();
    await assertNoOverflow(page);
  });

  test('fork source context displays on desktop', async ({ page }) => {
    const parentSession = makeSession({
      id: 'parent-session-1',
      taskId: 'parent-task-1',
      topic: 'Parent implementation session',
      startedAt: NOW - 900000,
    });
    const childSession = makeSession({
      id: 'chat-session-1',
      taskId: 'task-1',
      topic: 'Forked implementation session',
    });

    await setupApiMocks(page, {
      session: childSession,
      sessions: [parentSession, childSession],
      tasks: [
        makeTask({ id: 'parent-task-1', title: 'Parent implementation task' }),
        makeTask({
          id: 'task-1',
          title: 'Forked implementation task',
          parentTaskId: 'parent-task-1',
        }),
      ],
    });

    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);
    await screenshot(page, 'session-header-source-context-desktop');

    await expect(page.getByRole('heading', { name: 'Source' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Parent implementation session' })).toBeVisible();
    await assertNoOverflow(page);
  });

  test('title-led stress scenario displays on desktop', async ({ page }) => {
    await setupApiMocks(page, {
      session: makeSession({
        topic: STRESS_TITLE,
        messageCount: 75,
      }),
      detailHasMore: true,
      messageLookupMessages: [makeStressInitialMessage()],
      ports: makeStressPorts(),
      workspace: { portsPublicEnabled: true },
    });

    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expect(page.getByRole('button', { name: 'Show 49 more forwarded ports' })).toBeVisible();
    await expandHeader(page);
    await expect(page.getByText(/Please review the production conversation header/)).toBeVisible();
    await expect(page.getByText('Ports (50)')).toBeVisible();
    await screenshot(page, 'session-header-title-led-stress-desktop');
    await assertNoOverflow(page);
  });
});

test.describe('SessionHeader Public Ports', () => {
  const ports = [
    {
      port: 5173,
      address: '127.0.0.1',
      label: 'Vite',
      url: 'https://ws-ws-1--5173.workspaces.example.com',
      detectedAt: new Date(NOW - 1000).toISOString(),
    },
    {
      port: 3000,
      address: '127.0.0.1',
      label: 'Next.js preview server with a long descriptive label',
      url: 'https://ws-ws-1--3000.workspaces.example.com',
      detectedAt: new Date(NOW - 2000).toISOString(),
    },
  ];

  test('mobile switch toggles without overflow', async ({ page }) => {
    await setupApiMocks(page, { ports, workspace: { portsPublicEnabled: false } });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await openSessionInfoOnPhone(page);

    const toggle = page.getByRole('switch', { name: 'Enable public forwarded ports' });
    await expect(toggle).toBeVisible();
    await expect(page.getByText('Forwarded port URLs require a SAM access token.')).toBeVisible();
    await toggle.click();
    await expect(
      page.getByRole('switch', { name: 'Disable public forwarded ports' })
    ).toBeVisible();
    await expect(
      page.getByText('Forwarded port URLs are open to anyone with the link.')
    ).toBeVisible();

    await screenshot(page, 'session-header-public-ports-mobile');
    await assertNoOverflow(page);
  });

  test('desktop switch shows enabled state without overflow', async ({ page }) => {
    await setupApiMocks(page, { ports, workspace: { portsPublicEnabled: true } });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await openSessionInfoOnPhone(page);

    await expect(
      page.getByRole('switch', { name: 'Disable public forwarded ports' })
    ).toBeVisible();
    await expect(
      page.getByText('Forwarded port URLs are open to anyone with the link.')
    ).toBeVisible();
    await screenshot(page, 'session-header-public-ports-desktop');
    await assertNoOverflow(page);
  });
});

test.describe('workload identity details', () => {
  test('shows copyable authoritative IDs, safe labels and automation on mobile and desktop', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await setupApiMocks(page);
    await page.route('**/api/projects/*/sessions/*/workload-identity', (route) =>
      respondJson(route, {
        issuer: 'https://api.example.test/oidc',
        jwks_uri: 'https://api.example.test/oidc/.well-known/jwks.json',
        subject: 'project:proj-agent-1:user:user-1:profile:01JPROFILE12345678901234567',
        ttl_seconds: 300,
        claims: {
          project_id: 'proj-agent-1',
          project_name: 'A project with a descriptive name',
          user_id: 'user-1',
          user_name: 'Test User',
          chat_session_id: 'chat-session-1',
          session_name: STRESS_TITLE,
          agent_session_id: 'acp-session-1',
          workspace_id: 'ws-1',
          agent_profile_id: '01JPROFILE12345678901234567',
          agent_profile_name:
            'Profile Ω <script>alert(1)</script> ' + 'Long profile name '.repeat(12),
          automation_type: 'trigger',
          automation_id: '01JTRIGGER12345678901234567',
          automation_execution_id: '01JEXECUTION123456789012345',
          automation_name: 'Release automation',
          trigger_id: '01JTRIGGER12345678901234567',
        },
      })
    );
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);
    await page.getByText('Workload identity (OIDC)', { exact: true }).click();
    await expect(page.getByText('agent_profile_id', { exact: true })).toBeVisible();
    await page.screenshot({
      path: `../../.codex/tmp/playwright-screenshots/workload-identity-top-${page.viewportSize()!.width}.png`,
      fullPage: true,
    });
    const row = page
      .locator('dl > div')
      .filter({ has: page.getByText('agent_profile_id', { exact: true }) });
    await row.getByRole('button', { name: 'Copy agent_profile_id', exact: true }).click();
    await expect(row.getByRole('status')).toHaveText('agent_profile_id copied');
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('01JPROFILE12345678901234567');
    await page.getByText(/Tokens last 300 seconds/).scrollIntoViewIfNeeded();
    await expect(page.getByText(/Tokens last 300 seconds/)).toBeInViewport();
    await page
      .getByRole('button', { name: 'Copy automation_execution_id', exact: true })
      .scrollIntoViewIfNeeded();
    await expect(
      page.getByRole('button', { name: 'Copy automation_execution_id', exact: true })
    ).toBeInViewport();
    await assertNoOverflow(page);
    await page.screenshot({
      path: `../../.codex/tmp/playwright-screenshots/workload-identity-${page.viewportSize()!.width}.png`,
      fullPage: true,
    });
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: () => Promise.reject(new Error('Permission denied')),
      });
    });
    await row.getByRole('button', { name: 'Copy agent_profile_id', exact: true }).click();
    await expect(row.getByRole('status')).toHaveText(
      'Could not copy agent_profile_id. Select and copy the value manually.'
    );
    await assertNoOverflow(page);
  });
  test('shows an honest unavailable state and reloads when reopened', async ({ page }) => {
    await setupApiMocks(page);
    let attempts = 0;
    await page.route('**/api/projects/*/sessions/*/workload-identity', (route) => {
      attempts++;
      return respondJson(route, { error: 'CONFLICT', message: 'No runtime' }, 409);
    });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);
    await page.getByText('Workload identity (OIDC)', { exact: true }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: 'Identity details are unavailable' })
    ).toBeVisible();
    await page.getByText('Workload identity (OIDC)', { exact: true }).click();
    await page.getByText('Workload identity (OIDC)', { exact: true }).click();
    await expect.poll(() => attempts).toBe(2);
    await expect(
      page.getByRole('alert').filter({ hasText: 'Reopen this section to retry' })
    ).toBeVisible();
    await assertNoOverflow(page);
    await page.screenshot({
      path: `../../.codex/tmp/playwright-screenshots/workload-identity-unavailable-${page.viewportSize()!.width}.png`,
      fullPage: true,
    });
  });
});

const LONG_ACCOUNT =
  'Acme-Corporation-Client-Engagement-Anthropic-Max-Plan-Seat-Acme-Corporation-2026 (personal, shared with nobody)';

// Runs once per Playwright project (375x667 and 1280x800).
const viewportName = () => (test.info().project.name.includes('Desktop') ? 'desktop' : 'mobile');

test.describe('Session details: which account ran it', () => {
  test('my session on an account chosen for this profile, long name', async ({ page }) => {
    await setupApiMocks(page, {
      credential: {
        agentType: 'claude-code',
        credentialSource: 'user',
        credentialScope: 'profile',
        accountName: LONG_ACCOUNT,
        isOwnSession: true,
      },
    });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);

    const line = page.getByTestId('session-agent-credential');
    await expect(line).toBeVisible();
    await expect(line).toContainText(`${LONG_ACCOUNT} · chosen for this profile`);
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, `session-details-credential-profile-${viewportName()}`);
  });

  test('another member’s session never names their account', async ({ page }) => {
    await setupApiMocks(page, {
      credential: {
        agentType: 'claude-code',
        credentialSource: 'user',
        credentialScope: 'project',
        accountName: null,
        isOwnSession: false,
      },
    });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);

    const line = page.getByTestId('session-agent-credential');
    await expect(line).toHaveText(/Their own account · /);
    await expect(page.getByText('Claude Code').first()).toBeVisible();
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, `session-details-credential-member-${viewportName()}`);
  });
});

test.describe('Session details: effective configuration', () => {
  test('model, effort, permissions and skill', async ({ page }) => {
    await setupApiMocks(page, {
      runtime: {
        agentType: 'claude-code',
        model: 'claude-opus-5-5',
        effort: 'max',
        permissionMode: 'bypassPermissions',
        opencodeProvider: null,
        skillName: 'do',
      },
    });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);

    const configuration = page.getByTestId('session-run-configuration');
    await expect(configuration).toBeVisible();
    await expect(configuration).toContainText('claude-opus-5-5');
    await expect(configuration).toContainText('Max');
    await expect(configuration).toContainText('Bypass Permissions');
    await configuration.scrollIntoViewIfNeeded();
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, `session-details-configuration-${viewportName()}`);
  });

  test('long custom model id and skill name wrap without overflow', async ({ page }) => {
    await setupApiMocks(page, {
      runtime: {
        agentType: 'opencode',
        model:
          'custom-provider/an-extremely-long-self-hosted-model-identifier-without-any-spaces-0123456789abcdef',
        effort: null,
        permissionMode: 'acceptEdits',
        opencodeProvider: 'custom',
        skillName:
          'Reconcile <script>alert(1)</script> branches across every repository Ω — a deliberately long skill name',
      },
    });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);

    const configuration = page.getByTestId('session-run-configuration');
    await expect(configuration).toBeVisible();
    await expect(configuration).toContainText('Custom (OpenAI-compatible)');
    await expect(configuration).toContainText('<script>alert(1)</script>');
    await expect(configuration).not.toContainText('Effort');
    await configuration.scrollIntoViewIfNeeded();
    const box = await configuration.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, `session-details-configuration-long-${viewportName()}`);
  });

  test('no section for sessions without a recorded configuration', async ({ page }) => {
    await setupApiMocks(page, { runtime: null });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');
    await expandHeader(page);

    await expect(page.getByTestId('session-header-details')).toBeVisible();
    await expect(page.getByTestId('session-run-configuration')).toHaveCount(0);
  });
});

test.describe('Phone header and session-info sheet', () => {
  test('one row on screen; the sheet holds the chips, every port, the switch and the details', async ({
    page,
  }) => {
    test.skip(!isPhone(page), 'The one-row header and sheet are the phone layout (<=767px)');
    await setupApiMocks(page, {
      session: makeSession({ topic: STRESS_TITLE, messageCount: 75 }),
      detailHasMore: true,
      messageLookupMessages: [makeStressInitialMessage()],
      ports: makeStressPorts(),
      workspace: { portsPublicEnabled: false },
    });
    await page.goto('/projects/proj-agent-1/chat/chat-session-1');

    // The header is one row: it used to take ~231px at 375px wide.
    const header = page.getByTestId('session-header');
    await expect(header).toHaveAttribute('data-layout', 'mobile');
    const headerBox = await header.boundingBox();
    expect(headerBox!.height).toBeLessThanOrEqual(56);
    await expect(page.getByRole('switch')).toHaveCount(0);
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, 'session-header-phone-row-mobile');

    await page.getByRole('button', { name: /Show session info/ }).click();
    const sheet = page.getByTestId('session-info-sheet');
    await expect(sheet).toBeVisible();
    // A bottom sheet: it meets the bottom edge and spans the width of the screen.
    const viewport = page.viewportSize()!;
    await expect
      .poll(async () => {
        const box = await sheet.boundingBox();
        return box ? Math.round(box.y + box.height) : -1;
      })
      .toBe(viewport.height);
    const sheetBox = await sheet.boundingBox();
    expect(Math.round(sheetBox!.width)).toBe(viewport.width);
    await expect(
      sheet.getByRole('heading', { name: /Investigate a crowded mobile session/ })
    ).toBeVisible();
    await expect(sheet.getByTestId('session-port-list').getByRole('link')).toHaveCount(50);
    await expect(
      sheet.getByRole('switch', { name: 'Enable public forwarded ports' })
    ).toBeVisible();
    await expect(sheet.getByRole('heading', { name: 'References' })).toBeVisible();
    await expect(sheet.getByText('Workload identity (OIDC)', { exact: true })).toBeVisible();
    await assertNoClippedOverflow(page);
    await screenshot(page, 'session-info-sheet-top-mobile');

    // Scroll inside the sheet to the details and open the OIDC section.
    await sheet.getByText('Workload identity (OIDC)', { exact: true }).scrollIntoViewIfNeeded();
    await sheet.getByText('Workload identity (OIDC)', { exact: true }).click();
    await expect(
      sheet.getByText(/Identity details are unavailable|Loading identity details/)
    ).toBeVisible();
    await screenshot(page, 'session-info-sheet-details-mobile');

    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).toHaveAttribute('data-ui-theme', 'sam-light');
    await sheet.getByRole('heading', { name: 'References' }).scrollIntoViewIfNeeded();
    await screenshot(page, 'session-info-sheet-details-light-mobile');

    await page.getByRole('button', { name: 'Close session info' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Show session info/ })).toBeVisible();
  });
});
