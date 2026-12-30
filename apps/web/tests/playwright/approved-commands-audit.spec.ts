/**
 * Visual + behavioural audit for approved commands, against the REAL project chat (tool rail →
 * Commands panel) and the REAL inbox (a server-created command revision review).
 *
 * Everything is reached through production controls: the rail's Commands tool and the inbox
 * item URL. Nothing sets panel state directly (`.claude/rules/62-tests-must-observe-the-real-trigger.md`).
 * Stress data: a long agent name, long unbroken arguments, markup in arguments, 30 runs, a
 * revision with every kind of change, unavailable and failing views.
 */
import { expect, type Page, test } from '@playwright/test';

import {
  NOW,
  openCommands,
  pending,
  routeApprovedCommands,
  runs,
  type Scenario,
  SESSION_ID,
  view,
  VIEW_PATH,
} from './approved-commands-fixtures';
import { assertNoClippedOverflow, assertNoOverflow, screenshot } from './audit-helpers';
import { type InboxMockState, setupInboxMocks } from './inbox-fixtures';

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
