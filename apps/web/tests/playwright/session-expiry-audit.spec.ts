import { expect, test } from '@playwright/test';

import { makeSession, makeTask, NOW, setupApiMocks } from './fixtures/session-audit';

// ---------------------------------------------------------------------------
// Visual audit for expired conversations in the chat header and list.
//
// Verifies readable transcripts, the Expired label, and the Fork action on
// desktop and mobile, including tasks absent from the recent-task page.
// ---------------------------------------------------------------------------

test('expired transcript, neutral label, and Fork remain usable', async ({ page }, testInfo) => {
  page.on('pageerror', (error) => console.log('PAGE ERROR', error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') console.log('BROWSER ERROR', message.text());
  });
  const longTitle =
    'Saved workspace expired — readable transcript Ω ' + 'long conversation title '.repeat(12);
  const expiredTask = makeTask({
    status: 'cancelled',
    terminalReason: 'snapshot_expired',
    errorMessage: null,
  });
  const session = makeSession({
    status: 'stopped',
    topic: longTitle,
    endedAt: NOW,
    isTerminated: true,
    task: { ...expiredTask, taskMode: 'conversation' },
  });
  const sessions = Array.from({ length: 31 }, (_, i) => ({
    ...session,
    id: i ? `old-${i}` : session.id,
    taskId: i ? `old-task-${i}` : 'task-1',
    topic: i ? `Older conversation ${i}` : longTitle,
  }));
  await page.routeWebSocket('**/api/**', () => {});
  await setupApiMocks(page, {
    session,
    sessions,
    // An old expired task is absent from the unrelated recent-task page.
    tasks: [],
    workspace: { status: 'deleted' },
    detailMessages: [
      {
        id: 'message-1',
        sessionId: 'chat-session-1',
        role: 'assistant',
        content: 'Your earlier work remains readable in this transcript.',
        createdAt: NOW - 1000,
      },
    ],
  });
  await page.addInitScript(() =>
    localStorage.setItem('sam-onboarding-wizard-dismissed-user-1', 'true')
  );
  await page.route('**/api/projects/*/skills', (route) => route.fulfill({ json: { items: [] } }));
  await page.goto('/projects/proj-agent-1/chat/chat-session-1');
  if ((page.viewportSize()?.width ?? 1280) <= 767) {
    // The one-row phone header shows the state as a dot; its name is on the title button.
    await expect(
      page.getByRole('button', { name: /\. Expired\. Show session info$/ })
    ).toBeVisible();
  } else {
    await expect(page.getByText('Expired', { exact: true }).first()).toBeVisible();
  }
  await expect(
    page.getByText('Your earlier work remains readable in this transcript.')
  ).toBeVisible();
  await expect(page.getByText(/The saved workspace has expired/)).toBeVisible();
  await expect(page.getByTestId('session-tool-fork').first()).toBeVisible();
  await expect(page.getByTestId('session-tool-retry')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const suffix = testInfo.project.name.startsWith('Desktop') ? 'desktop' : 'mobile';
  await page.screenshot({
    path: `../../.codex/tmp/playwright-screenshots/expired-header-${suffix}.png`,
  });
  await expect(page.getByPlaceholder('Write a prompt to fork this archived chat...')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Fork', exact: true })).toBeDisabled();
  await page.getByTestId('session-tool-fork').first().click();
  await expect(page.getByText(/Forking from:/)).toBeVisible();
  // No agent is configured in this fixture, so the composer shows its add-an-agent placeholder.
  await expect(page.getByRole('combobox')).toHaveValue(/Parent session ID: chat-session-1/);
  await page.goto('/projects/proj-agent-1/chat/chat-session-1');
  const openList = page.getByRole('button', { name: 'Open chat list' });
  if (suffix === 'mobile') {
    await expect(openList).toBeVisible();
    await openList.click();
  }
  await expect(page.getByPlaceholder('Search chats...')).toBeVisible();
  // Expired chats are History, folded by default; the open one stays in view.
  const history = page.getByRole('button', { name: /^History/ });
  await expect(history).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByText('Older conversation 1', { exact: true })).toHaveCount(0);
  await history.click();
  await expect(page.getByText('Older conversation 1', { exact: true })).toBeVisible();
  await expect(page.getByText('Expired', { exact: true }).first()).toBeVisible();
  await page.screenshot({
    path: `../../.codex/tmp/playwright-screenshots/expired-list-${suffix}.png`,
  });
});
