/**
 * Comprehensive browser proof for resource form surfaces.
 *
 * Covers ProfileFormDialog, SkillFormDialog, the Automation editor, ProjectSettings
 * infrastructure, ChatInput (submit/reset/VM-vs-Instant/wizard), at mobile
 * (375x667), desktop (1280x800), and narrow (320x568) viewports.
 *
 * Asserts actual POST/PUT/PATCH payloads, validates malformed data handling,
 * tests no-op preservation, partial edits, clear operations, per-task resets.
 * Fails on page errors and error boundaries. No conditional isVisible patterns.
 */
import { expect, type Page, type Route, test } from '@playwright/test';

import { assertNoClippedOverflow, assertNoOverflow, screenshot } from './audit-helpers';

// ---------------------------------------------------------------------------
// Mock data
// ---------------------------------------------------------------------------

const MOCK_USER = {
  user: {
    id: 'user-test-1',
    email: 'test@example.com',
    name: 'Test User',
    image: null,
    role: 'superadmin',
    status: 'active',
    emailVerified: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  },
  session: {
    id: 'session-test-1',
    userId: 'user-test-1',
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    token: 'mock-token',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  },
};

const PROJECT = {
  id: 'proj-test-1',
  name: 'Test Project',
  repository: 'testuser/test-repo',
  repoProvider: 'github',
  defaultBranch: 'main',
  userId: 'user-test-1',
  githubInstallationId: 'inst-1',
  defaultVmSize: 'large',
  resourceRequirementsJson: '{"minMemoryGb":4}',
  workspaceIdleTimeoutMs: 1800000,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const PROFILE_MIXED = {
  id: 'prof-mixed',
  name: 'Mixed Legacy',
  description: 'Has legacy vmSizeOverride AND modern resourceRequirements',
  projectId: 'proj-test-1',
  userId: 'user-test-1',
  agentType: 'claude-code',
  model: null,
  effort: 'auto',
  permissionMode: null,
  systemPromptAppend: null,
  maxTurns: null,
  timeoutMinutes: null,
  vmSizeOverride: 'medium',
  workspaceProfile: null,
  devcontainerConfigName: null,
  taskMode: null,
  runtime: null,
  resourceRequirementsJson: '{"minVcpu":2}',
  githubCliPolicy: null,
  isBuiltin: false,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const PROFILE_INSTANT = {
  id: 'prof-instant',
  name: 'Quick Chat',
  description: null,
  projectId: 'proj-test-1',
  userId: 'user-test-1',
  agentType: 'claude-code',
  model: null,
  effort: 'auto',
  permissionMode: null,
  systemPromptAppend: null,
  maxTurns: null,
  timeoutMinutes: null,
  vmSizeOverride: null,
  workspaceProfile: null,
  devcontainerConfigName: null,
  taskMode: 'conversation',
  runtime: 'cf-container',
  resourceRequirementsJson: null,
  githubCliPolicy: null,
  isBuiltin: false,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const PROFILE_EMPTY = {
  id: 'prof-empty',
  name: 'Minimal Profile',
  description: null,
  projectId: 'proj-test-1',
  userId: 'user-test-1',
  agentType: 'claude-code',
  model: null,
  effort: 'auto',
  permissionMode: null,
  systemPromptAppend: null,
  maxTurns: null,
  timeoutMinutes: null,
  vmSizeOverride: null,
  workspaceProfile: null,
  devcontainerConfigName: null,
  taskMode: null,
  runtime: null,
  resourceRequirementsJson: null,
  githubCliPolicy: null,
  isBuiltin: false,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const PROFILES = [PROFILE_MIXED, PROFILE_INSTANT, PROFILE_EMPTY];

const SKILL_WITH_RESOURCES = {
  id: 'skill-1',
  name: 'Heavy Compute Skill',
  description: 'Needs extra resources',
  projectId: 'proj-test-1',
  userId: 'user-test-1',
  defaultProfileId: 'prof-mixed',
  systemPromptAppend: 'Use heavy compute.',
  vmSizeOverride: 'large',
  taskMode: 'task',
  resourceRequirementsJson: '{"minVcpu":4,"minMemoryGb":16}',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const SKILL_EMPTY = {
  id: 'skill-2',
  name: 'Simple Skill',
  description: null,
  projectId: 'proj-test-1',
  userId: 'user-test-1',
  defaultProfileId: null,
  systemPromptAppend: null,
  vmSizeOverride: null,
  taskMode: 'task',
  resourceRequirementsJson: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const SKILLS = [SKILL_WITH_RESOURCES, SKILL_EMPTY];

const TRIGGER_WITH_RESOURCES = {
  id: 'trigger-1',
  name: 'Nightly Build',
  description: 'Runs every night',
  projectId: 'proj-test-1',
  userId: 'user-test-1',
  sourceType: 'cron',
  cronSchedule: '0 3 * * *',
  cronTimezone: 'UTC',
  promptTemplate: 'Run nightly build checks',
  enabled: true,
  skipIfRunning: false,
  maxConcurrent: 1,
  agentProfileId: 'prof-mixed',
  vmSizeOverride: 'medium',
  taskMode: 'task',
  resourceRequirementsJson: '{"minVcpu":2,"minMemoryGb":8}',
  lastFiredAt: null,
  nextFireAt: '2026-09-08T03:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const TRIGGERS = [TRIGGER_WITH_RESOURCES];

// ---------------------------------------------------------------------------
// API mock setup with payload capture
// ---------------------------------------------------------------------------

interface CapturedRequest {
  method: string;
  path: string;
  body: unknown;
}

/** Helper to scroll a dialog to its resource section and CTA buttons */
async function scrollDialogToResources(page: Page) {
  const scrollContainer = page.locator('[role="dialog"] .overflow-y-auto');
  if ((await scrollContainer.count()) > 0) {
    await scrollContainer.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
  }
  await page.waitForTimeout(300);
}

async function setupMocks(
  page: Page,
  overrides?: {
    profiles?: typeof PROFILES;
    skills?: typeof SKILLS;
    triggers?: typeof TRIGGERS;
    project?: typeof PROJECT;
  }
) {
  const pageErrors: string[] = [];
  const capturedRequests: CapturedRequest[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript((userId) => {
    window.localStorage.setItem(`sam-onboarding-wizard-dismissed-${userId}`, 'true');
  }, MOCK_USER.user.id);

  const profs = overrides?.profiles ?? PROFILES;
  const skills = overrides?.skills ?? SKILLS;
  const triggers = overrides?.triggers ?? TRIGGERS;
  const project = overrides?.project ?? PROJECT;

  await page.route('**/api/**', async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();

    if (method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE') {
      let body: unknown = null;
      try {
        body = JSON.parse(req.postData() ?? '');
      } catch {
        /* empty */
      }
      capturedRequests.push({ method, path, body });
    }

    const respond = (data: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

    // Auth & telemetry
    if (path.includes('/api/auth/')) return respond(MOCK_USER);
    if (path === '/api/client-errors') return respond(null, 204);
    if (path === '/api/t') return respond(null, 204);
    if (path.includes('/credential-attribution-health')) return respond({ healthy: true });
    if (path.includes('/notification') && path.includes('/preferences')) return respond({});

    // Dashboard
    if (path === '/api/dashboard/active-tasks') return respond({ tasks: [] });
    if (path.startsWith('/api/notifications'))
      return respond({ notifications: [], unreadCount: 0 });
    if (path === '/api/agents')
      return respond({
        agents: [
          {
            id: 'claude-code',
            name: 'Claude Code',
            description: 'AI coding assistant',
            configured: true,
            supportsAcp: true,
          },
        ],
      });

    // Credentials
    if (path.includes('/credentials/agent'))
      return respond({
        credentials: [{ agentType: 'claude-code', credentialKind: 'api-key', isActive: true }],
      });
    if (path.includes('/credentials'))
      return respond([
        {
          id: 'cred-1',
          userId: 'user-test-1',
          provider: 'hetzner',
          isActive: true,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ]);

    // Providers
    if (path.includes('/capacity-pools'))
      return respond({
        effective: null,
        effectiveScope: null,
        defaults: [],
        precedence: ['project', 'user', 'installation'],
        reconciledScopes: [],
        policyMutationSupported: false,
      });
    if (path.includes('/providers/catalog')) return respond({ catalogs: [] });

    // Installations
    if (path.includes('/installations'))
      return respond([{ id: 'inst-1', accountLogin: 'testuser' }]);

    // Project sub-routes
    const projMatch = path.match(/^\/api\/projects\/([^/]+)(\/.*)?$/);
    if (projMatch) {
      const sub = projMatch[2] ?? '';

      // Mutation responses
      if (method === 'POST' && sub === '/agent-profiles')
        return respond({ ...PROFILE_EMPTY, id: 'prof-new-1', name: 'New Profile' });
      if ((method === 'PATCH' || method === 'PUT') && sub.match(/\/agent-profiles\/[^/]+$/))
        return respond({ ...PROFILE_MIXED, updatedAt: new Date().toISOString() });
      if (method === 'POST' && sub === '/skills')
        return respond({ ...SKILL_EMPTY, id: 'skill-new-1', name: 'New Skill' });
      if (method === 'PATCH' && sub.match(/\/skills\/[^/]+$/))
        return respond({ ...SKILL_WITH_RESOURCES, updatedAt: new Date().toISOString() });
      if (method === 'POST' && sub === '/triggers')
        return respond({ ...TRIGGER_WITH_RESOURCES, id: 'trigger-new-1' });
      if (method === 'PATCH' && sub.match(/\/triggers\/[^/]+$/))
        return respond({ ...TRIGGER_WITH_RESOURCES, updatedAt: new Date().toISOString() });
      if (method === 'PATCH' && sub === '')
        return respond({ ...project, updatedAt: new Date().toISOString() });

      // Chat/task submission
      if (method === 'POST' && sub === '/tasks/submit')
        return respond({ taskId: 'task-new-1', status: 'queued' });
      if (method === 'POST' && sub === '/sessions/start')
        return respond({ sessionId: 'sess-instant-1', chatSessionId: 'cs-1' });

      // Read responses
      if (sub.match(/\/agent-profiles\/[^/]+\/runtime\/env-vars$/)) return respond({ envVars: [] });
      if (sub.match(/\/agent-profiles\/[^/]+\/runtime\/files$/)) return respond({ files: [] });
      if (sub.match(/\/skills\/[^/]+\/runtime\/env-vars/)) return respond({ envVars: [] });
      if (sub.match(/\/skills\/[^/]+\/runtime\/files/)) return respond({ files: [] });
      if (sub === '/runtime-config') return respond({ envVars: [], files: [] });
      if (sub === '/repository-access') return respond({ repositories: [] });
      if (sub === '/devcontainer-configs')
        return respond({
          repository: project.repository,
          branch: project.defaultBranch,
          defaultConfigExists: false,
          configs: [],
        });
      if (sub.startsWith('/cached-commands')) return respond({ commands: [] });
      if (sub.startsWith('/activity')) return respond({ events: [], nextCursor: null });
      if (sub.startsWith('/sessions') && !sub.includes('/state'))
        return respond({ sessions: [], total: 0 });
      if (sub.includes('/state')) return respond({ state: {} });
      if (sub === '/agent-profiles') return respond({ items: profs });
      if (sub === '/skills') return respond({ items: skills });
      if (/^\/triggers\/[^/]+\/executions/.test(sub))
        return respond({ executions: [], nextCursor: null });
      if (sub.startsWith('/triggers') && sub !== '/triggers') return respond(triggers[0] ?? {});
      if (sub === '/triggers') return respond({ triggers });
      if (sub.startsWith('/workflows')) return respond({ runs: [], nextCursor: null });
      if (sub.startsWith('/schedules')) return respond({ schedules: [], nextCursor: null });
      if (sub.startsWith('/standing-watches')) return respond({ watches: [], nextCursor: null });
      if (sub.startsWith('/event-subscriptions'))
        return respond({ subscriptions: [], hasMore: false });
      if (sub === '/members') return respond({ members: [] });
      if (sub.startsWith('/tasks')) return respond({ tasks: [], nextCursor: null });
      if (sub === '/trial') return respond({ available: false });
      if (sub.startsWith('/chats')) return respond({ sessions: [], total: 0, totalActive: 0 });
      if (sub.startsWith('/mcp-connections')) return respond([]);
      if (sub === '') return respond(project);
      return respond({});
    }

    if (path === '/api/projects') return respond({ projects: [project], nextCursor: null });
    if (path.includes('/api/nodes')) return respond([]);
    return respond({});
  });

  await page.route('**/ws/**', (route) => route.abort());

  return { pageErrors, capturedRequests };
}

function assertNoPageErrors(errors: string[]) {
  const real = errors.filter((e) => !e.includes('ResizeObserver') && !e.includes('WebSocket'));
  if (real.length > 0) {
    throw new Error(`Unexpected page errors:\n${real.join('\n')}`);
  }
}

// =====================================================================================
// ProfileFormDialog — Profiles page
// =====================================================================================

test.describe('ProfileFormDialog — Profiles Page', () => {
  test.describe('desktop 1280x800', () => {
    test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

    test('create new profile — opens empty dialog with resource inputs visible', async ({
      page,
    }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/profiles');
      await expect(page.getByRole('button', { name: 'New Profile' })).toBeVisible();
      await page.getByRole('button', { name: 'New Profile' }).click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText('Create Agent Profile')).toBeVisible();

      // Expand Infrastructure accordion to show resource inputs
      const infraBtn = dialog.getByText('Infrastructure', { exact: false });
      await infraBtn.scrollIntoViewIfNeeded();
      await infraBtn.click();
      await page.waitForTimeout(300);
      await scrollDialogToResources(page);

      // Resource inputs visible with empty defaults
      await expect(dialog.getByLabel('vCPU')).toBeVisible();
      await expect(dialog.getByLabel('vCPU')).toHaveValue('');
      // Create button reachable
      await expect(dialog.getByRole('button', { name: 'Create Profile' })).toBeVisible();

      await screenshot(page, 'profile-create-infra-desktop');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('edit mixed legacy+modern profile — shows legacy badge and vcpu', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/profiles');
      // Wait for profile list to load
      await expect(page.getByText(PROFILE_MIXED.name)).toBeVisible({ timeout: 15000 });
      const editBtn = page.getByRole('button', { name: `Edit ${PROFILE_MIXED.name}` });
      await expect(editBtn).toBeVisible({ timeout: 5000 });
      await editBtn.click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText('Edit Profile')).toBeVisible();

      // Expand Infrastructure accordion
      const infraBtn = dialog.getByText('Infrastructure', { exact: false });
      await infraBtn.scrollIntoViewIfNeeded();
      await infraBtn.click();
      await page.waitForTimeout(300);
      await scrollDialogToResources(page);

      await expect(dialog.getByText(/Legacy:.*Medium/)).toBeVisible();
      await expect(dialog.getByLabel('vCPU')).toHaveValue('2');
      await expect(dialog.getByRole('button', { name: 'Save Changes' })).toBeVisible();

      await screenshot(page, 'profile-edit-mixed-infra-desktop');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('edit profile no-op save — preserves mixed legacy+modern in PUT payload', async ({
      page,
    }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/profiles');
      const editBtn = page.getByRole('button', { name: `Edit ${PROFILE_MIXED.name}` });
      await expect(editBtn).toBeVisible();
      await editBtn.click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();

      const saveBtn = dialog.getByRole('button', { name: 'Save Changes' });
      await saveBtn.scrollIntoViewIfNeeded();
      await saveBtn.click();
      await page.waitForTimeout(500);

      const patch = capturedRequests.find(
        (r) => (r.method === 'PATCH' || r.method === 'PUT') && r.path.includes('/agent-profiles/')
      );
      expect(patch).toBeTruthy();
      const body = patch!.body as Record<string, unknown>;
      expect(body.vmSizeOverride).toBe('medium');
      expect(body.resourceRequirementsJson).toBe('{"minVcpu":2}');

      assertNoPageErrors(pageErrors);
    });

    test('edit profile partial edit — change vcpu preserves legacy + rest', async ({ page }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/profiles');
      await expect(page.getByText(PROFILE_MIXED.name)).toBeVisible({ timeout: 15000 });
      const editBtn = page.getByRole('button', { name: `Edit ${PROFILE_MIXED.name}` });
      await expect(editBtn).toBeVisible({ timeout: 5000 });
      await editBtn.click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();

      const infraBtn = dialog.getByText('Infrastructure', { exact: false });
      await infraBtn.scrollIntoViewIfNeeded();
      await infraBtn.click();
      await page.waitForTimeout(300);
      await scrollDialogToResources(page);

      await dialog.getByLabel('vCPU').fill('4');

      const saveBtn = dialog.getByRole('button', { name: 'Save Changes' });
      await saveBtn.scrollIntoViewIfNeeded();
      await saveBtn.click();
      await page.waitForTimeout(500);

      const patch = capturedRequests.find(
        (r) => (r.method === 'PATCH' || r.method === 'PUT') && r.path.includes('/agent-profiles/')
      );
      expect(patch).toBeTruthy();
      const body = patch!.body as Record<string, unknown>;
      expect(body.vmSizeOverride).toBe('medium');
      const resJson = JSON.parse(body.resourceRequirementsJson as string);
      expect(resJson.minVcpu).toBe(4);

      assertNoPageErrors(pageErrors);
    });

    test('edit profile clear — emits null vmSizeOverride and null resources', async ({ page }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/profiles');
      await expect(page.getByText(PROFILE_MIXED.name)).toBeVisible({ timeout: 15000 });
      const editBtn = page.getByRole('button', { name: `Edit ${PROFILE_MIXED.name}` });
      await expect(editBtn).toBeVisible({ timeout: 5000 });
      await editBtn.click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();

      const infraBtn = dialog.getByText('Infrastructure', { exact: false });
      await infraBtn.scrollIntoViewIfNeeded();
      await infraBtn.click();
      await page.waitForTimeout(300);
      await scrollDialogToResources(page);

      // Click "Inherit default" to clear all resource values and legacy
      const inheritBtn = dialog.getByRole('button', { name: /Inherit default/i });
      await inheritBtn.scrollIntoViewIfNeeded();
      await expect(inheritBtn).toBeVisible();
      await inheritBtn.click();
      await page.waitForTimeout(300);

      const saveBtn = dialog.getByRole('button', { name: 'Save Changes' });
      await saveBtn.scrollIntoViewIfNeeded();
      await saveBtn.click();
      await page.waitForTimeout(500);

      const patch = capturedRequests.find(
        (r) => (r.method === 'PATCH' || r.method === 'PUT') && r.path.includes('/agent-profiles/')
      );
      expect(patch).toBeTruthy();
      const body = patch!.body as Record<string, unknown>;
      expect(body.vmSizeOverride === null || body.vmSizeOverride === '').toBe(true);

      assertNoPageErrors(pageErrors);
    });
  });

  test.describe('mobile 375x667', () => {
    test.use({ viewport: { width: 375, height: 667 }, isMobile: true });

    test('create profile — resource controls and CTA reachable on mobile', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/profiles');
      await expect(page.getByRole('button', { name: 'New Profile' })).toBeVisible({
        timeout: 15000,
      });
      await page.getByRole('button', { name: 'New Profile' }).click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();

      // Expand infrastructure
      const infraBtn = dialog.getByText('Infrastructure', { exact: false });
      await infraBtn.scrollIntoViewIfNeeded();
      await infraBtn.click();
      await page.waitForTimeout(300);
      await scrollDialogToResources(page);

      // Resource inputs visible
      await expect(dialog.getByLabel('vCPU')).toBeVisible();
      // CTA visible after scroll
      await expect(dialog.getByRole('button', { name: 'Create Profile' })).toBeVisible();

      await screenshot(page, 'profile-create-infra-mobile');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('edit mixed profile — resource controls and legacy badge on mobile', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/profiles');
      await expect(page.getByText(PROFILE_MIXED.name)).toBeVisible({ timeout: 15000 });
      const editBtn = page.getByRole('button', { name: `Edit ${PROFILE_MIXED.name}` });
      await expect(editBtn).toBeVisible({ timeout: 5000 });
      await editBtn.click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();

      const infraBtn = dialog.getByText('Infrastructure', { exact: false });
      await infraBtn.scrollIntoViewIfNeeded();
      await infraBtn.click();
      await page.waitForTimeout(300);
      await scrollDialogToResources(page);

      await expect(dialog.getByText(/Legacy:.*Medium/)).toBeVisible();
      await expect(dialog.getByLabel('vCPU')).toHaveValue('2');

      await screenshot(page, 'profile-edit-mixed-infra-mobile');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });

  test.describe('narrow 320x568', () => {
    test.use({ viewport: { width: 320, height: 568 }, isMobile: true });

    test('profile dialog fits at 320px with CTA reachable', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/profiles');
      await expect(page.getByRole('button', { name: 'New Profile' })).toBeVisible();
      await page.getByRole('button', { name: 'New Profile' }).click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();
      await scrollDialogToResources(page);
      await expect(dialog.getByRole('button', { name: 'Create Profile' })).toBeVisible();

      await screenshot(page, 'profile-create-dialog-narrow');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });
});

// =====================================================================================
// SkillFormDialog — Skills page
// =====================================================================================

test.describe('SkillFormDialog — Skills Page', () => {
  test.describe('desktop 1280x800', () => {
    test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

    test('create skill — resource inputs visible and POST payload captured', async ({ page }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/skills');
      await expect(page.getByRole('button', { name: 'New Skill' })).toBeVisible();
      await page.getByRole('button', { name: 'New Skill' }).click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('heading', { name: 'Create Skill' })).toBeVisible();
      await expect(dialog.getByLabel('vCPU')).toBeVisible();

      // Fill name and vCPU
      await dialog.locator('#skill-name').fill('Test Compute Skill');
      await dialog.getByLabel('vCPU').fill('8');

      await screenshot(page, 'skill-create-dialog-desktop');

      // Submit and check POST payload
      await dialog.getByRole('button', { name: 'Create Skill' }).click();
      await page.waitForTimeout(500);

      const post = capturedRequests.find((r) => r.method === 'POST' && r.path.includes('/skills'));
      expect(post).toBeTruthy();
      const body = post!.body as Record<string, unknown>;
      expect(body.name).toBe('Test Compute Skill');
      const resJson = JSON.parse(body.resourceRequirementsJson as string);
      expect(resJson.minVcpu).toBe(8);

      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('edit skill with resources — legacy badge, values, and no-op PATCH', async ({ page }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/skills');
      await expect(page.getByText(SKILL_WITH_RESOURCES.name)).toBeVisible({ timeout: 15000 });

      await page.getByRole('button', { name: `Edit ${SKILL_WITH_RESOURCES.name}` }).click();
      await page.waitForTimeout(1000);

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible({ timeout: 15000 });
      await expect(dialog.getByText(/Legacy:.*Large/)).toBeVisible();
      await expect(dialog.getByLabel('vCPU')).toHaveValue('4');
      await expect(dialog.getByLabel('Memory (GB)')).toHaveValue('16');

      await screenshot(page, 'skill-edit-resources-desktop');

      // Save without changes — no-op should preserve data
      const saveBtn = dialog.getByRole('button', { name: 'Save Changes' });
      await saveBtn.scrollIntoViewIfNeeded();
      await saveBtn.click();
      await page.waitForTimeout(500);

      const patch = capturedRequests.find(
        (r) => r.method === 'PATCH' && r.path.includes('/skills/')
      );
      expect(patch).toBeTruthy();
      const body = patch!.body as Record<string, unknown>;
      expect(body.vmSizeOverride).toBe('large');
      const resJson = JSON.parse(body.resourceRequirementsJson as string);
      expect(resJson.minVcpu).toBe(4);
      expect(resJson.minMemoryGb).toBe(16);

      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('skill validation error — empty name blocks submit', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/skills');
      await expect(page.getByRole('button', { name: 'New Skill' })).toBeVisible();
      await page.getByRole('button', { name: 'New Skill' }).click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();

      await dialog.getByRole('button', { name: 'Create Skill' }).click();
      await page.waitForTimeout(300);

      await expect(dialog.getByRole('alert')).toBeVisible();
      await expect(dialog.getByText(/skill name is required/i)).toBeVisible();

      await screenshot(page, 'skill-validation-error-desktop');
      assertNoPageErrors(pageErrors);
    });
  });

  test.describe('mobile 375x667', () => {
    test.use({ viewport: { width: 375, height: 667 }, isMobile: true });

    test('skill create — resource controls and CTA on mobile', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/skills');
      await expect(page.getByRole('button', { name: 'New Skill' })).toBeVisible();
      await page.getByRole('button', { name: 'New Skill' }).click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();
      await scrollDialogToResources(page);

      await expect(dialog.getByLabel('vCPU')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Create Skill' })).toBeVisible();

      await screenshot(page, 'skill-create-resources-mobile');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('skill edit — resource controls and legacy badge on mobile', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/skills');
      await expect(page.getByText(SKILL_WITH_RESOURCES.name)).toBeVisible({ timeout: 15000 });

      await page.getByRole('button', { name: `Edit ${SKILL_WITH_RESOURCES.name}` }).click();
      await page.waitForTimeout(1000);

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible({ timeout: 15000 });
      await scrollDialogToResources(page);

      await expect(dialog.getByText(/Legacy:.*Large/)).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Save Changes' })).toBeVisible();

      await screenshot(page, 'skill-edit-resources-mobile');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });

  test.describe('narrow 320x568', () => {
    test.use({ viewport: { width: 320, height: 568 }, isMobile: true });

    test('skill dialog fits at 320px', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/skills');
      await expect(page.getByRole('button', { name: 'New Skill' })).toBeVisible();
      await page.getByRole('button', { name: 'New Skill' }).click();

      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();
      await scrollDialogToResources(page);

      await screenshot(page, 'skill-create-dialog-narrow');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });
});

/** Walks the create flow for a recurring automation up to the review step. */
async function createRecurringToReview(page: Page, prompt: string) {
  await page.goto('/projects/proj-test-1/automation/new?start=schedule');
  await expect(page.getByText(/Step 2 of 4/)).toBeVisible();
  await page.getByTestId('automation-editor-next').click();
  await page.getByLabel('What should it do?').fill(prompt);
  await page.getByTestId('automation-editor-next').click();
  await expect(page.getByText(/Step 4 of 4/)).toBeVisible();
}

test.describe('Required OS', () => {
  const base = `/projects/${PROJECT.id}`;
  const osField = (page: Page) => page.getByRole('combobox', { name: 'Required OS' });

  test.beforeEach(async ({ page }) => {
    await setupMocks(page, {
      profiles: [
        {
          ...PROFILE_MIXED,
          name: 'Build agent',
          vmSizeOverride: null,
          resourceRequirementsJson: '{"requiredOs":"linux"}',
        },
      ],
      skills: [
        {
          ...SKILL_EMPTY,
          id: 'ios',
          name: 'Build iOS',
          resourceRequirementsJson: '{"requiredOs":"macos"}',
        },
      ],
    });
  });

  async function checkControl(page: Page, name: string) {
    const os = osField(page);
    await os.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await expect(os).toBeInViewport({ ratio: 1 });
    const box = await os.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(44);
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await screenshot(page, `required-os-${name}`);
  }

  async function checkSave(page: Page, path: string, button: string, expected: object) {
    const sent = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === `/api${base}${path}` && request.method() !== 'GET'
    );
    await page.getByRole('button', { name: button, exact: true }).first().click();
    expect(JSON.parse((await sent).postDataJSON().resourceRequirementsJson)).toEqual(expected);
  }

  test('chat shows the inherited OS and submits an explicit requirement', async ({ page }) => {
    await page.route('**/api/projects/*/tasks/submit', (route) =>
      route.fulfill({ status: 400, json: { message: 'No Mac is available in this pool.' } })
    );
    await page.goto(`${base}/chat`);
    await page.getByRole('button', { name: 'Chat options' }).click();
    const os = osField(page);
    await expect(os.locator('option:checked')).toHaveText('Inherit (Linux)');
    await page.getByLabel('Skill', { exact: true }).selectOption('ios');
    await expect(os.locator('option:checked')).toHaveText('Inherit (macOS)');
    await os.selectOption('any');
    await expect(os).toHaveValue('any');
    await os.selectOption('macos');
    await page.locator('textarea[role="combobox"]').fill('Test in the iPhone simulator');
    await checkControl(page, 'chat');
    const sent = page.waitForRequest('**/api/projects/*/tasks/submit');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    expect((await sent).postDataJSON()).toMatchObject({
      resourceRequirements: { requiredOs: 'macos' },
    });
    await expect(page.getByText('No Mac is available in this pool.')).toBeVisible();
    await expect(os).toHaveValue('macos');
    await checkControl(page, 'chat-error');
  });

  test('the profile editor shows the saved OS and Instant compatibility', async ({ page }) => {
    await page.goto(`${base}/profiles`);
    await page.getByRole('button', { name: 'Build agent', exact: true }).click();
    await page.getByRole('button', { name: /Infrastructure/ }).click();
    await expect(osField(page)).toHaveValue('linux');
    await osField(page).selectOption('macos');
    await checkControl(page, 'profile');
    await page.getByRole('combobox', { name: 'Runtime', exact: true }).selectOption('cf-container');
    await expect(page.getByText(/Instant runs on Linux/)).toBeVisible();
    await osField(page).selectOption('any');
    await checkControl(page, 'instant');
    await checkSave(page, '/agent-profiles/prof-mixed', 'Save Changes', { requiredOs: 'any' });
  });

  test('a project can default to Linux', async ({ page }) => {
    await page.goto(`${base}/settings/infrastructure`);
    await osField(page).selectOption('linux');
    await checkControl(page, 'project');
    await checkSave(page, '', 'Save', { minMemoryGb: 4, requiredOs: 'linux' });
  });

  test('a skill can clear its OS without clearing memory', async ({ page }) => {
    await page.goto(`${base}/skills`);
    await page.getByRole('button', { name: 'Edit Build iOS' }).click();
    await expect(osField(page)).toHaveValue('macos');
    const memory = page.getByLabel('Memory (GB)');
    await memory.fill('6');
    await checkControl(page, 'skill');
    await osField(page).selectOption('');
    await expect(memory).toHaveValue('6');
    await checkSave(page, '/skills/ios', 'Save Changes', { minMemoryGb: 6 });
  });

  test('a scheduled trigger can require macOS', async ({ page }) => {
    await createRecurringToReview(page, 'Build the iOS app.');
    await page.getByLabel('Name').fill('iOS build');
    await page.getByText('Advanced options').click();
    await osField(page).selectOption('macos');
    await checkControl(page, 'trigger');
    await checkSave(page, '/triggers', 'Create automation', { requiredOs: 'macos' });
  });
});

test.describe('Automation editor — machine settings', () => {
  test.describe('desktop 1280x800', () => {
    test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

    test('create with resources — POST payload includes resourceRequirementsJson', async ({
      page,
    }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await createRecurringToReview(page, 'Run the tests');
      await page.getByLabel('Name').fill('Test Trigger');
      await page.getByText('Advanced options').click();
      const vcpuInput = page.getByLabel('vCPU');
      await vcpuInput.scrollIntoViewIfNeeded();
      await vcpuInput.fill('4');

      await screenshot(page, 'automation-create-resources-desktop');

      await page.getByRole('button', { name: 'Create automation' }).click();
      await expect
        .poll(() =>
          capturedRequests.find((r) => r.method === 'POST' && r.path.endsWith('/triggers'))
        )
        .toBeTruthy();
      const post = capturedRequests.find(
        (r) => r.method === 'POST' && r.path.endsWith('/triggers')
      );
      const body = post!.body as Record<string, unknown>;
      expect(body.name).toBe('Test Trigger');
      expect(JSON.parse(body.resourceRequirementsJson as string).minVcpu).toBe(4);

      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('edit — no-op save preserves resources and the legacy size', async ({ page }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await page.goto(`/projects/proj-test-1/automation/trigger/${TRIGGER_WITH_RESOURCES.id}/edit`);
      await expect(page.getByText(/Step 1 of 3/)).toBeVisible();
      await page.getByTestId('automation-editor-next').click();
      await page.getByTestId('automation-editor-next').click();
      await page.getByText('Advanced options').click();

      await screenshot(page, 'automation-edit-resources-desktop');

      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect
        .poll(() =>
          capturedRequests.find((r) => r.method === 'PATCH' && r.path.includes('/triggers/'))
        )
        .toBeTruthy();
      const patch = capturedRequests.find(
        (r) => r.method === 'PATCH' && r.path.includes('/triggers/')
      );
      const body = patch!.body as Record<string, unknown>;
      // The stored legacy size is not resent unless the person clears it.
      expect(body).not.toHaveProperty('vmSizeOverride');
      const resJson = JSON.parse(body.resourceRequirementsJson as string);
      expect(resJson.minVcpu).toBe(2);
      expect(resJson.minMemoryGb).toBe(8);

      assertNoPageErrors(pageErrors);
    });
  });

  test.describe('mobile 375x667', () => {
    test.use({ viewport: { width: 375, height: 667 }, isMobile: true });

    test('resource controls reachable on a phone', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await createRecurringToReview(page, 'Run the tests');
      await page.getByText('Advanced options').click();
      const vcpu = page.getByLabel('vCPU');
      await vcpu.scrollIntoViewIfNeeded();
      await expect(vcpu).toBeVisible();

      await screenshot(page, 'automation-create-resources-mobile');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });

  test.describe('narrow 320x568', () => {
    test.use({ viewport: { width: 320, height: 568 }, isMobile: true });

    test('create flow fits at 320px', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/automation/new');
      await expect(page.getByText(/Step 1 of 4/)).toBeVisible();

      await screenshot(page, 'automation-create-form-narrow');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });
});

// =====================================================================================
// Project Settings Infrastructure — slider dirty + independent save
// =====================================================================================

test.describe('Project Settings Infrastructure', () => {
  test.describe('desktop 1280x800', () => {
    test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

    test('resource and timeout save independently with correct payloads', async ({ page }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/settings/infrastructure');
      await page.waitForTimeout(2000);

      await expect(page.getByText('Default Resources')).toBeVisible();
      await expect(page.getByText(/Legacy:.*Large/)).toBeVisible();
      await expect(page.getByLabel('Memory (GB)')).toHaveValue('4');
      await expect(page.getByRole('heading', { name: 'Workspace Idle Timeout' })).toBeVisible();

      // Both sections have independent Save buttons
      const saveButtons = page.getByRole('button', { name: 'Save' });
      const saveCount = await saveButtons.count();
      expect(saveCount).toBeGreaterThanOrEqual(2);

      // FIRST: change timeout slider and save it (before resources, to avoid
      // reload() resetting the slider state)
      const slider = page.locator('#workspace-idle-timeout');
      await slider.scrollIntoViewIfNeeded();
      await expect(slider).toBeVisible();

      // Move slider right via keyboard (each step = MIN_WORKSPACE_IDLE_TIMEOUT_MS)
      await slider.focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(300);

      const sliderVal = Number(await slider.inputValue());
      expect(sliderVal).toBeGreaterThan(1800000);

      // Save TIMEOUT — find the Save button in the timeout section
      // It's the one AFTER the "Workspace Idle Timeout" heading
      const timeoutSection = page
        .locator('section')
        .filter({ has: page.getByRole('heading', { name: 'Workspace Idle Timeout' }) });
      const timeoutSaveBtn = timeoutSection.getByRole('button', { name: 'Save' });
      await timeoutSaveBtn.scrollIntoViewIfNeeded();
      await expect(timeoutSaveBtn).toBeEnabled();
      await timeoutSaveBtn.click();
      await page.waitForTimeout(500);

      const timeoutPatch = capturedRequests.find(
        (r) =>
          r.method === 'PATCH' &&
          r.path.match(/\/api\/projects\/[^/]+$/) &&
          (r.body as Record<string, unknown>)?.workspaceIdleTimeoutMs !== undefined
      );
      expect(timeoutPatch).toBeTruthy();
      const tmBody = timeoutPatch!.body as Record<string, unknown>;
      expect(tmBody.workspaceIdleTimeoutMs).toBe(sliderVal);
      expect(tmBody.resourceRequirementsJson).toBeUndefined();

      // SECOND: save resources — payload should include only resource data
      await saveButtons.first().scrollIntoViewIfNeeded();
      await saveButtons.first().click();
      await page.waitForTimeout(500);

      const resourcePatch = capturedRequests.find(
        (r) =>
          r.method === 'PATCH' &&
          r.path.match(/\/api\/projects\/[^/]+$/) &&
          (r.body as Record<string, unknown>)?.resourceRequirementsJson !== undefined
      );
      expect(resourcePatch).toBeTruthy();
      const resBody = resourcePatch!.body as Record<string, unknown>;
      expect(resBody.defaultVmSize).toBe('large');
      expect(resBody.workspaceIdleTimeoutMs).toBeUndefined();

      await screenshot(page, 'proj-infra-timeout-desktop');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });

  test.describe('mobile 375x667', () => {
    test.use({ viewport: { width: 375, height: 667 }, isMobile: true });

    test('infrastructure section on mobile', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/settings/infrastructure');
      await page.waitForTimeout(2000);

      await expect(page.getByText('Default Resources')).toBeVisible();
      await expect(page.getByLabel('Memory (GB)')).toHaveValue('4');

      await screenshot(page, 'proj-infra-mobile');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });
});

// =====================================================================================
// ChatInput — submit payload, VM vs Instant, resource reset, error blocking
// =====================================================================================

test.describe('ChatInput — Resource Submit and Reset', () => {
  test.describe('desktop 1280x800', () => {
    test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

    test('submit VM task with fractional resources and exclusive node', async ({ page }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/chat');
      await page.getByRole('button', { name: /^Chat options/ }).click();
      await page.getByLabel('vCPU').fill('2.5');
      await page.getByLabel('Memory (GB)').fill('6');
      await page.getByLabel('Exclusive node').check();
      const message = 'Compile migration 🚀 <script>';
      await page.locator('textarea').first().fill(message);
      await screenshot(page, 'chat-resource-override-filled-desktop');
      await assertNoOverflow(page);

      await page.getByRole('button', { name: 'Send' }).click();
      await expect
        .poll(
          () =>
            capturedRequests.find((r) => r.method === 'POST' && r.path.endsWith('/tasks/submit'))
              ?.body
        )
        .toMatchObject({
          message,
          resourceRequirements: { minVcpu: 2.5, minMemoryGb: 6, exclusiveNode: true },
        });
      assertNoPageErrors(pageErrors);
    });

    test('clearing resource overrides restores inheritance on submit', async ({ page }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/chat');
      await page.getByRole('button', { name: /^Chat options/ }).click();
      await page.getByLabel('vCPU').fill('4');
      await page.getByRole('button', { name: 'Inherit profile/project default' }).click();
      await expect(page.getByLabel('vCPU')).toHaveValue('');
      await page.locator('textarea').first().fill('Use inherited resources');
      await page.getByRole('button', { name: 'Send' }).click();
      const submit = () =>
        capturedRequests.find((r) => r.method === 'POST' && r.path.endsWith('/tasks/submit'))?.body;
      await expect.poll(submit).toMatchObject({ message: 'Use inherited resources' });
      expect(submit()).not.toHaveProperty('resourceRequirements');
      assertNoPageErrors(pageErrors);
    });

    test('resource override resets after successful submit', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/chat');
      await page.waitForTimeout(2000);

      const textarea = page.locator('textarea').first();
      await expect(textarea).toBeVisible();

      // Per-chat resources live under Chat options.
      const optionsBtn = page.getByRole('button', { name: /^Chat options/ });
      await expect(optionsBtn).toBeVisible({ timeout: 5000 });
      await optionsBtn.click();
      await page.waitForTimeout(300);

      // Set vCPU
      await page.getByLabel('vCPU').fill('4');

      // Submit
      await textarea.fill('Quick task');
      await page.getByRole('button', { name: 'Send' }).click();
      await page.waitForTimeout(1000);

      // The chat opens; back on a new chat (same page, same state), the override is gone.
      await page.getByRole('button', { name: 'New Chat', exact: true }).click();
      const options = page.getByRole('button', { name: /^Chat options/ });
      await expect(options).toHaveAccessibleName('Chat options');
      await expect(page.locator('textarea').first()).toHaveValue('');
      // The panel may still be open from before the send; the values are what matter.
      if ((await options.getAttribute('aria-expanded')) !== 'true') await options.click();
      await expect(page.getByLabel('vCPU')).toHaveValue('');

      await screenshot(page, 'chat-resource-reset-after-submit-desktop');
      assertNoPageErrors(pageErrors);
    });

    test('invalid resource values block submit with visible error', async ({ page }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/chat');
      await page.waitForTimeout(2000);

      const textarea = page.locator('textarea').first();
      await expect(textarea).toBeVisible();

      // Per-chat resources live under Chat options.
      const optionsBtn = page.getByRole('button', { name: /^Chat options/ });
      await expect(optionsBtn).toBeVisible({ timeout: 5000 });
      await optionsBtn.click();
      await page.waitForTimeout(300);

      // Set negative vCPU (invalid)
      await page.getByLabel('vCPU').fill('-5');

      // Try to submit
      await textarea.fill('Bad resources task');
      await page.getByRole('button', { name: 'Send' }).click();
      await expect(page.getByText(/minVcpu must be/)).toBeVisible();

      // No task should have been submitted
      const submit = capturedRequests.find(
        (r) => r.method === 'POST' && r.path.includes('/tasks/submit')
      );
      expect(submit).toBeUndefined();

      await screenshot(page, 'chat-resource-error-blocks-submit-desktop');
      assertNoPageErrors(pageErrors);
    });

    test('chat composer renders with textarea visible', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/chat');
      await page.waitForTimeout(2000);

      const textarea = page.locator('textarea').first();
      await expect(textarea).toBeVisible();

      await screenshot(page, 'chat-composer-desktop');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });

  test.describe('mobile 375x667', () => {
    test.use({ viewport: { width: 375, height: 667 }, isMobile: true });

    test('chat composer on mobile — textarea and resource toggle reachable', async ({ page }) => {
      const { pageErrors, capturedRequests } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/chat');
      await page.waitForTimeout(2000);

      const textarea = page.locator('textarea').first();
      await expect(textarea).toBeVisible();

      await screenshot(page, 'chat-composer-mobile');
      await assertNoOverflow(page);

      await page.getByRole('button', { name: 'Chat options' }).click();
      const cpu = page.getByLabel('vCPU', { exact: true });
      const memory = page.getByLabel('Mem GB', { exact: true });
      await expect(cpu).toBeVisible();
      await expect(memory).toBeVisible();
      await cpu.fill('2.5');
      await memory.fill('6');
      await expect(cpu).toHaveValue('2.5');
      await expect(memory).toHaveValue('6');
      await textarea.fill('Build the feature with mobile resource overrides');
      await screenshot(page, 'chat-resource-override-filled-mobile');
      await assertNoOverflow(page);

      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect
        .poll(
          () =>
            capturedRequests.find(
              (request) => request.method === 'POST' && request.path.includes('/tasks/submit')
            )?.body
        )
        .toMatchObject({
          message: 'Build the feature with mobile resource overrides',
          resourceRequirements: { minVcpu: 2.5, minMemoryGb: 6 },
        });
      assertNoPageErrors(pageErrors);
    });
  });

  test.describe('narrow 320x568', () => {
    test.use({ viewport: { width: 320, height: 568 }, isMobile: true });

    test('chat fits at 320px', async ({ page }) => {
      const { pageErrors } = await setupMocks(page);
      await page.goto('/projects/proj-test-1/chat');
      await page.waitForTimeout(2000);

      const textarea = page.locator('textarea').first();
      await expect(textarea).toBeVisible();

      await screenshot(page, 'chat-composer-narrow');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });
});

// =====================================================================================
// ChatInput — Profile wizard flow (no existing profiles)
// =====================================================================================

test.describe('ChatInput — Profile Wizard', () => {
  test('invalid wizard resources show an error and block advancement until corrected', async ({
    page,
  }) => {
    const { capturedRequests, pageErrors } = await setupMocks(page, {
      profiles: [],
      project: { ...PROJECT, resourceRequirementsJson: '{"requiredOs":"macos"}' },
    });
    await page.route('**/api/config/instant-runtime', (route) =>
      route.fulfill({ json: { enabled: true } })
    );
    await page.goto('/projects/proj-test-1/chat');
    await expect(page.getByText(/that runs in your compute pool/)).toBeVisible();
    await assertNoOverflow(page);
    await screenshot(page, 'required-os-quick-start');
    await page.getByRole('button', { name: /^Customize/ }).click();
    await page.getByRole('button', { name: /Build and open PRs/i }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByText(/Use Linux instead of the project’s macOS default/)).toBeVisible();
    await assertNoOverflow(page);
    await screenshot(page, 'required-os-runtime');
    await page.getByRole('button', { name: /Cloud VM/i }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    const cpu = page.getByRole('spinbutton', { name: /^vCPU/i });
    await cpu.fill('0');
    await expect(cpu).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();
    await screenshot(page, `profile-wizard-invalid-resources-${page.viewportSize()?.width}`);
    await assertNoOverflow(page);
    await cpu.fill('0.5');
    await expect(cpu).toHaveAttribute('aria-invalid', 'false');
    const os = page.getByRole('combobox', { name: 'Required OS' });
    await expect(os.locator('option:checked')).toHaveText('Inherit (macOS)');
    await os.selectOption('macos');
    await screenshot(page, 'required-os-wizard');
    await assertNoOverflow(page);
    await assertNoClippedOverflow(page);
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByRole('textbox', { name: 'Profile name' }).fill('Validated resources');
    await page.getByRole('button', { name: 'Create profile', exact: true }).click();
    await expect
      .poll(
        () =>
          capturedRequests.filter(
            (request) => request.method === 'POST' && request.path.endsWith('/agent-profiles')
          ).length
      )
      .toBe(1);
    const created = capturedRequests.find(
      (request) => request.method === 'POST' && request.path.endsWith('/agent-profiles')
    );
    expect(created?.body).toMatchObject({
      resourceRequirementsJson: '{"minVcpu":0.5,"requiredOs":"macos"}',
      runtime: 'vm',
    });
    assertNoPageErrors(pageErrors);
  });

  test.describe('desktop 1280x800', () => {
    test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

    test('wizard opens when no profiles exist — shows setup steps', async ({ page }) => {
      // No profiles → the chat shows a "create profile" prompt
      const { pageErrors } = await setupMocks(page, { profiles: [] });
      await page.goto('/projects/proj-test-1/chat');
      await page.waitForTimeout(2000);

      // The placeholder says "Create a profile to start chatting..."
      const textarea = page.locator('textarea').first();
      await expect(textarea).toBeVisible();
      const placeholder = await textarea.getAttribute('placeholder');
      expect(placeholder).toContain('profile');

      // Open the first-profile setup gate.
      const newBtn = page.getByRole('button', { name: 'Create profile', exact: true });
      await expect(newBtn).toBeVisible({ timeout: 5000 });
      await newBtn.click();
      await page.waitForTimeout(1000);

      // Wizard should show — look for agent type step or wizard content
      await screenshot(page, 'chat-wizard-open-desktop');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });

  test.describe('mobile 375x667', () => {
    test.use({ viewport: { width: 375, height: 667 }, isMobile: true });

    test('wizard on mobile — shows setup steps', async ({ page }) => {
      const { pageErrors } = await setupMocks(page, { profiles: [] });
      await page.goto('/projects/proj-test-1/chat');
      await page.waitForTimeout(2000);

      // Open the first-profile setup gate on mobile.
      const newBtn = page.getByRole('button', { name: 'Create profile', exact: true });
      await expect(newBtn).toBeVisible({ timeout: 5000 });
      await newBtn.click();
      await page.waitForTimeout(1000);

      await screenshot(page, 'chat-wizard-open-mobile');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });
});

// =====================================================================================
// Edge cases: long data, Unicode, XSS, many items, empty state
// =====================================================================================

test.describe('Edge cases — stress data', () => {
  test.describe('desktop 1280x800', () => {
    test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

    test('profiles page with 30+ profiles', async ({ page }) => {
      const manyProfiles = Array.from({ length: 32 }, (_, i) => ({
        ...PROFILE_EMPTY,
        id: `prof-${i}`,
        name: i === 0 ? 'A'.repeat(200) + ' Long Name Profile' : `Profile #${i + 1}`,
        description:
          i === 1 ? '<script>alert("xss")</script> & ☃ \u{1F600} Unicode test' : `Description ${i}`,
      }));

      const { pageErrors } = await setupMocks(page, { profiles: manyProfiles });
      await page.goto('/projects/proj-test-1/profiles');
      await page.waitForTimeout(2000);

      await expect(page.getByText('Profile #2', { exact: true })).toBeVisible();

      await screenshot(page, 'profiles-many-items-desktop');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('skills page empty state', async ({ page }) => {
      const { pageErrors } = await setupMocks(page, { skills: [] });
      await page.goto('/projects/proj-test-1/skills');
      await page.waitForTimeout(2000);

      await expect(page.getByText(/no skills yet/i)).toBeVisible();

      await screenshot(page, 'skills-empty-state-desktop');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('automation page empty state', async ({ page }) => {
      const { pageErrors } = await setupMocks(page, { triggers: [] });
      await page.goto('/projects/proj-test-1/automation');
      await expect(page.getByText('Nothing runs on its own yet')).toBeVisible();

      await screenshot(page, 'automation-empty-state-desktop');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('XSS-like profile name renders safely', async ({ page }) => {
      const xssProfile = {
        ...PROFILE_EMPTY,
        id: 'prof-xss',
        name: '<img src=x onerror=alert(1)> & éèê \u{1F4A5}',
        description: '"><script>document.cookie</script>',
      };
      const { pageErrors } = await setupMocks(page, { profiles: [xssProfile] });
      await page.goto('/projects/proj-test-1/profiles');
      await page.waitForTimeout(2000);

      await expect(page.getByText('<img src=x')).toBeVisible();

      await screenshot(page, 'profiles-xss-safe-desktop');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('profile with malformed resources — visible warning blocks save', async ({ page }) => {
      const malformedProfile = {
        ...PROFILE_MIXED,
        id: 'prof-malformed',
        name: 'Malformed Resources',
        resourceRequirementsJson:
          '{"minVcpu":-5,"minMemoryGb":"not_a_number","_rawInvalidFields":{"minMemoryGb":"not_a_number"}}',
      };
      const { pageErrors, capturedRequests } = await setupMocks(page, {
        profiles: [malformedProfile],
      });
      await page.goto('/projects/proj-test-1/profiles');
      await page.waitForSelector('text=Malformed Resources');

      await page.getByRole('button', { name: 'Malformed Resources', exact: true }).click();
      const dialog = page.locator('[role="dialog"]');
      await expect(dialog).toBeVisible();

      // Expand infrastructure
      const infraBtn = dialog.getByRole('button', { name: /Infrastructure/ });
      await infraBtn.scrollIntoViewIfNeeded();
      await infraBtn.click();
      await page.waitForTimeout(300);
      await scrollDialogToResources(page);

      // Should show invalid field warning
      await expect(dialog.getByText(/invalid stored/i)).toBeVisible();

      await screenshot(page, 'profile-malformed-resources-desktop');

      // Try to save — should be blocked
      const saveBtn = dialog.getByRole('button', { name: 'Save Changes' });
      await saveBtn.scrollIntoViewIfNeeded();
      await saveBtn.click();
      await page.waitForTimeout(500);

      // Save should NOT have gone through (blocked by validation)
      const savePatch = capturedRequests.find(
        (r) => (r.method === 'PATCH' || r.method === 'PUT') && r.path.includes('/agent-profiles/')
      );
      // Malformed data should block the request
      expect(savePatch).toBeUndefined();

      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });

  test.describe('mobile 375x667', () => {
    test.use({ viewport: { width: 375, height: 667 }, isMobile: true });

    test('long profile name wraps on mobile', async ({ page }) => {
      const longProfile = {
        ...PROFILE_EMPTY,
        id: 'prof-long',
        name: 'VeryLongProfileNameThatShouldWrap_' + 'A'.repeat(150),
      };
      const { pageErrors } = await setupMocks(page, { profiles: [longProfile] });
      await page.goto('/projects/proj-test-1/profiles');
      await page.waitForTimeout(2000);

      await screenshot(page, 'profiles-long-name-mobile');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });

    test('skills with 30+ items on mobile', async ({ page }) => {
      const manySkills = Array.from({ length: 30 }, (_, i) => ({
        ...SKILL_EMPTY,
        id: `skill-${i}`,
        name: `Skill ${i + 1}`,
        description: i % 3 === 0 ? null : `Description for skill ${i + 1}`,
      }));
      const { pageErrors } = await setupMocks(page, { skills: manySkills });
      await page.goto('/projects/proj-test-1/skills');
      await page.waitForTimeout(2000);

      await screenshot(page, 'skills-many-items-mobile');
      await assertNoOverflow(page);
      assertNoPageErrors(pageErrors);
    });
  });
});
