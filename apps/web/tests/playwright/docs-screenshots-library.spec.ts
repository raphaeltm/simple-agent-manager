/**
 * Documentation screenshots for the project Library guide: the Library at its top level (folders,
 * files, tags and an agent upload) and a search that finds files in every folder.
 *
 * Mocks follow `library-ui-audit.spec.ts`, which holds the stress cases; these fixtures are
 * ordinary and fictional on purpose. Folder and file names include underscores, which Library
 * search and folder listing now match literally.
 *
 * Write the committed images with:
 *   DOCS_SHOTS=1 npx playwright test docs-screenshots-library \
 *     --project="Desktop (1280x800)" --project="iPhone SE (375x667)"
 */
import { expect, type Page, type Route, test } from '@playwright/test';

import { assertNoOverflow, makeMockUser } from './audit-helpers';
import { docsShot } from './docs-shot';

const USER_ID = 'user-docs-library-1';
const PROJECT_ID = 'proj-docs-library-1';

const MOCK_USER = makeMockUser({
  email: 'dana@example.com',
  name: 'Dana Reyes',
  sessionId: 'session-docs-library-1',
  userId: USER_ID,
});

const MOCK_PROJECT = {
  id: PROJECT_ID,
  name: 'Payments API',
  repository: 'northwind/payments-api',
  defaultBranch: 'main',
  userId: USER_ID,
  githubInstallationId: 'inst-northwind',
  defaultVmSize: null,
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-12-21T00:00:00Z',
};

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-21T12:00:00Z');

function file(o: {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  directory?: string;
  uploadSource?: 'user' | 'agent';
  tags?: string[];
  ageDays: number;
}) {
  const at = new Date(NOW - o.ageDays * DAY).toISOString();
  return {
    id: o.id,
    projectId: PROJECT_ID,
    filename: o.filename,
    mimeType: o.mimeType,
    sizeBytes: o.sizeBytes,
    directory: o.directory ?? '/',
    uploadSource: o.uploadSource ?? 'user',
    description: null,
    status: 'active',
    r2Key: `files/${o.id}`,
    createdAt: at,
    updatedAt: at,
    tags: (o.tags ?? []).map((tag, i) => ({
      id: `tag-${o.id}-${i}`,
      fileId: o.id,
      tag,
      createdAt: at,
    })),
  };
}

const FILES = [
  file({
    id: 'f-ledger-plan',
    filename: 'ledger-migration-plan.md',
    mimeType: 'text/markdown',
    sizeBytes: 8_420,
    uploadSource: 'agent',
    tags: ['architecture', 'ledger'],
    ageDays: 1,
  }),
  file({
    id: 'f-checkout-flow',
    filename: 'checkout_flow_prototype.html',
    mimeType: 'text/html',
    sizeBytes: 21_300,
    uploadSource: 'agent',
    tags: ['prototype'],
    ageDays: 2,
  }),
  file({
    id: 'f-pci',
    filename: 'pci-compliance-checklist.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 245_000,
    tags: ['compliance'],
    ageDays: 9,
  }),
  file({
    id: 'f-architecture',
    filename: 'payments-architecture.png',
    mimeType: 'image/png',
    sizeBytes: 184_000,
    tags: ['architecture'],
    ageDays: 14,
  }),
  file({
    id: 'f-payout-dec',
    filename: 'payout_report_2026-12.md',
    mimeType: 'text/markdown',
    sizeBytes: 5_900,
    directory: '/release_notes/',
    uploadSource: 'agent',
    tags: ['payouts'],
    ageDays: 0,
  }),
  file({
    id: 'f-payout-nov',
    filename: 'payout_report_2026-11.md',
    mimeType: 'text/markdown',
    sizeBytes: 5_400,
    directory: '/release_notes/',
    uploadSource: 'agent',
    tags: ['payouts'],
    ageDays: 31,
  }),
  file({
    id: 'f-payout-runbook',
    filename: 'payout_retry_runbook.md',
    mimeType: 'text/markdown',
    sizeBytes: 3_100,
    directory: '/runbooks/',
    tags: ['payouts', 'runbooks'],
    ageDays: 20,
  }),
  file({
    id: 'f-refund-notes',
    filename: 'refund-webhook-notes.md',
    mimeType: 'text/markdown',
    sizeBytes: 2_700,
    directory: '/research/',
    tags: ['architecture'],
    ageDays: 6,
  }),
];

function directoryEntries(parent: string) {
  const counts = new Map<string, number>();
  for (const f of FILES) {
    if (!f.directory.startsWith(parent) || f.directory === parent) continue;
    const child = f.directory.slice(parent.length).split('/')[0];
    if (!child) continue;
    const path = `${parent}${child}`;
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return [...counts].map(([path, fileCount]) => ({
    name: path.split('/').filter(Boolean).pop() ?? path,
    path,
    fileCount,
  }));
}

async function setupMocks(page: Page) {
  await page.addInitScript((userId) => {
    window.localStorage.setItem(`sam-onboarding-wizard-dismissed-${userId}`, 'true');
  }, USER_ID);

  await page.route('**/api/**', async (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const respond = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (path.includes('/api/auth/')) return respond(200, MOCK_USER);
    if (path === '/api/dashboard/active-tasks') return respond(200, { tasks: [] });
    if (path === '/api/github/installations') return respond(200, []);
    if (path.startsWith('/api/notifications'))
      return respond(200, { notifications: [], unreadCount: 0 });
    if (path === '/api/agents') return respond(200, []);
    if (path.startsWith('/api/credentials')) return respond(200, []);
    if (path === '/api/projects') return respond(200, { projects: [MOCK_PROJECT] });
    if (path === `/api/projects/${PROJECT_ID}`) return respond(200, MOCK_PROJECT);

    if (path.endsWith('/library/directories')) {
      const parent = url.searchParams.get('parentDirectory') ?? '/';
      const normalized = parent.endsWith('/') ? parent : `${parent}/`;
      return respond(200, { directories: directoryEntries(normalized) });
    }

    // Collection route: root-only by default, recursive when asked (the search index sweep).
    if (path.endsWith(`/projects/${PROJECT_ID}/library`)) {
      const directory = url.searchParams.get('directory');
      const recursive = url.searchParams.get('recursive') === 'true';
      const scoped = FILES.filter((f) => {
        if (recursive) return directory ? f.directory.startsWith(directory) : true;
        return f.directory === (directory ?? '/');
      });
      return respond(200, { files: scoped, total: scoped.length, cursor: null });
    }

    if (path.includes('/sessions')) return respond(200, { sessions: [] });
    if (path.includes('/tasks')) return respond(200, { tasks: [], total: 0 });
    return respond(200, {});
  });
}

function isMobile(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) < 768;
}

test.describe('Docs: project Library', () => {
  test('the Library at its top level', async ({ page }) => {
    await setupMocks(page);
    await page.goto(`/projects/${PROJECT_ID}/library`);
    await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
    await expect(page.getByLabel(/^Folder: release_notes/)).toBeVisible();
    await expect(page.getByLabel(/^Folder: runbooks/)).toBeVisible();
    await expect(page.getByText('ledger-migration-plan.md')).toBeVisible();
    await expect(page.getByText('checkout_flow_prototype.html')).toBeVisible();

    await assertNoOverflow(page);
    await docsShot(page, isMobile(page) ? 'library-browse-mobile' : 'library-browse');
  });

  test('search finds files in every folder', async ({ page }) => {
    await setupMocks(page);
    await page.goto(`/projects/${PROJECT_ID}/library`);
    await expect(page.getByText('ledger-migration-plan.md')).toBeVisible();

    await page
      .getByRole('searchbox')
      .or(page.getByPlaceholder(/search/i))
      .first()
      .fill('payout_');
    await expect(page.getByText('payout_report_2026-12.md')).toBeVisible();
    await expect(page.getByText('payout_retry_runbook.md')).toBeVisible();
    // Liveness: a root file that does not match is filtered out, not merely scrolled away.
    await expect(page.getByText('ledger-migration-plan.md')).toHaveCount(0);

    await assertNoOverflow(page);
    await docsShot(page, isMobile(page) ? 'library-search-mobile' : 'library-search');
  });
});
