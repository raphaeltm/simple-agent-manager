/**
 * The server checks the effective compute pool. A registered machine can take a
 * task even when neither the user nor the installation has a cloud account.
 *
 * A user with no cloud account of their own may still send when the installation provides
 * machines (`hasInfraCredential: true`), even with the SAM-managed AI proxy off
 * (`available: false`), which is how every self-hosted box runs. Before the fix the composer
 * refused every send there with "Cloud credentials required". Real ProjectChat page, mocked API.
 */
import { expect, type Page, type Route, test } from '@playwright/test';

import { assertNoOverflow, getProjectSuffix, makeMockUser, screenshot } from './audit-helpers';

const PROJECT_ID = 'proj-compute-gate';
const USER_ID = 'user-compute-gate';
const GATE_MESSAGE = /Cloud (?:provider )?credentials required/;
const NO_CAPACITY_MESSAGE =
  'Cloud provider credentials required. Connect your account in Settings.';

const MOCK_USER = makeMockUser({
  email: 'member@example.com',
  name: 'Member',
  role: 'user',
  sessionId: 'session-compute-gate',
  userId: USER_ID,
});

const MOCK_PROJECT = {
  id: PROJECT_ID,
  name: 'Self-hosted project',
  repository: 'acme/self-hosted',
  defaultBranch: 'main',
  userId: USER_ID,
  githubInstallationId: 'inst-1',
  defaultVmSize: null,
  defaultAgentType: null,
  defaultWorkspaceProfile: 'full',
  defaultDevcontainerConfigName: '',
  workspaceIdleTimeoutMs: null,
  nodeIdleTimeoutMs: null,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
};

function makeProfile(id: string, name: string) {
  return {
    id,
    name,
    projectId: PROJECT_ID,
    userId: USER_ID,
    agentType: 'google-antigravity',
    description: 'Default profile for project conversations',
    model: 'gemini-3.8-flash',
    effort: 'auto',
    permissionMode: null,
    systemPromptAppend: null,
    maxTurns: null,
    timeoutMinutes: null,
    vmSizeOverride: null,
    resourceRequirementsJson: null,
    provider: null,
    vmLocation: null,
    workspaceProfile: 'full',
    runtime: null,
    devcontainerConfigName: null,
    taskMode: 'conversation',
    githubCliPolicy: null,
    isBuiltin: false,
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
  };
}

const PROFILES = [makeProfile('p-conv', 'Conversation profile')];
const LONG_PROFILES = [
  makeProfile(
    'p-long',
    `Conversation profile with an unusually long name ${'and more words '.repeat(10)}<b>&amp;</b> 🚀`
  ),
];

/** GET /api/trial-status as a self-hosted box answers it (AI proxy off). */
const SELF_HOST_COMPUTE = {
  available: false,
  agentType: null,
  hasInfraCredential: true,
  hasAgentCredential: false,
  dailyTokenBudget: null,
  dailyTokenUsage: null,
};
const NO_CLOUD = { ...SELF_HOST_COMPUTE, hasInfraCredential: false };

interface Scenario {
  trialStatus: typeof SELF_HOST_COMPUTE;
  profiles: ReturnType<typeof makeProfile>[];
  submits: string[];
  submitResult?: 'registered-machine' | 'no-capacity';
}

async function setupMocks(page: Page, scenario: Scenario) {
  await page.route(/^https?:\/\/[^/]+\/api\//, async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (path.includes('/api/auth/')) return respond(200, MOCK_USER);
    if (path.startsWith('/api/notifications'))
      return respond(200, { notifications: [], unreadCount: 0 });
    // No cloud account of the user's own.
    if (path.startsWith('/api/credentials')) return respond(200, []);
    if (path === '/api/trial-status') return respond(200, scenario.trialStatus);
    if (path === '/api/agents')
      return respond(200, {
        agents: [
          {
            id: 'google-antigravity',
            name: 'Google Antigravity',
            configured: true,
            supportsAcp: true,
          },
        ],
      });
    if (path === '/api/github/installations') return respond(200, []);
    if (path === '/api/workspaces') return respond(200, []);
    if (path === '/api/projects')
      return respond(200, { projects: [MOCK_PROJECT], nextCursor: null });
    if (path.startsWith('/api/provider')) return respond(200, { catalogs: [] });
    const match = path.match(/^\/api\/projects\/([^/]+)(\/.*)?$/);
    if (match) {
      const subPath = match[2] || '';
      if (subPath === '/tasks/submit' && request.method() === 'POST') {
        scenario.submits.push(request.postData() ?? '');
        if (scenario.submitResult === 'registered-machine') {
          return respond(202, { taskId: 'task-mac', sessionId: 'session-mac', status: 'queued' });
        }
        if (scenario.submitResult === 'no-capacity') {
          return respond(403, { error: 'FORBIDDEN', message: NO_CAPACITY_MESSAGE });
        }
        // Answer the submit with an error: the audit is about the gate reaching the server,
        // not provisioning. The red "stopped by audit" text in screenshots is this response.
        return respond(503, { error: 'AUDIT_STOP', message: 'stopped by audit' });
      }
      const projectReads: Record<string, unknown> = {
        '/agent-profiles': { items: scenario.profiles },
        '/agent-profiles/picker': { usageWindowDays: 30, usage: [], hiddenProfileIds: [] },
        '/sessions': { sessions: [], total: 0, hasMore: false },
        '/tasks': { tasks: [], nextCursor: null },
        '/cached-commands': { commands: [] },
        '/skills': { items: [] },
      };
      if (subPath in projectReads) return respond(200, projectReads[subPath]);
      return respond(200, MOCK_PROJECT);
    }
    return respond(200, {});
  });
}

async function openNewChat(page: Page, scenario: Scenario) {
  await page.addInitScript((userId) => {
    localStorage.setItem(`sam-onboarding-wizard-dismissed-${userId}`, 'true');
  }, USER_ID);
  await setupMocks(page, scenario);
  // Exercise the state after both credential reads have settled.
  const computeReads = ['/api/trial-status', '/api/credentials'].map((suffix) =>
    page.waitForResponse((r) => new URL(r.url()).pathname.endsWith(suffix))
  );
  await page.goto(`/projects/${PROJECT_ID}/chat`);
  await expect(page.locator('textarea[role="combobox"]')).toBeVisible();
  await Promise.all((await Promise.all(computeReads)).map((response) => response.finished()));
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))
  );
}

async function send(page: Page, text: string) {
  await page.locator('textarea[role="combobox"]').fill(text);
  await page.getByRole('button', { name: 'Send' }).click();
}

test.describe('New-chat compute gate', () => {
  test('installation machines with the AI proxy off: the send goes out', async ({
    page,
  }, testInfo) => {
    const scenario: Scenario = { trialStatus: SELF_HOST_COMPUTE, profiles: PROFILES, submits: [] };
    await openNewChat(page, scenario);
    await expect(page.getByRole('button', { name: /^To / })).toContainText('Conversation profile');

    await send(page, 'Reply with the single word: hello');

    await expect.poll(() => scenario.submits.length).toBe(1);
    expect(scenario.submits[0]).toContain('Reply with the single word: hello');
    await expect(page.getByText(GATE_MESSAGE)).toHaveCount(0);
    await screenshot(
      page,
      `new-chat-compute-gate-installation-${getProjectSuffix(testInfo.project.name)}`
    );
    await assertNoOverflow(page);
  });

  test('long profile name and long prompt stay inside the screen', async ({ page }, testInfo) => {
    const scenario: Scenario = {
      trialStatus: SELF_HOST_COMPUTE,
      profiles: LONG_PROFILES,
      submits: [],
    };
    await openNewChat(page, scenario);
    const prompt = `Check https://example.com/${'very-long-path-segment-'.repeat(12)} ${'and wrap '.repeat(60)}`;
    await page.locator('textarea[role="combobox"]').fill(prompt);
    await screenshot(page, `new-chat-compute-gate-long-${getProjectSuffix(testInfo.project.name)}`);
    await assertNoOverflow(page);
    await page.getByRole('button', { name: 'Send' }).click();
    await expect.poll(() => scenario.submits.length).toBe(1);
    await expect(page.getByText(GATE_MESSAGE)).toHaveCount(0);
  });

  test('a registered Mac can accept a chat without any cloud credentials', async ({ page }) => {
    const scenario: Scenario = {
      trialStatus: NO_CLOUD,
      profiles: PROFILES,
      submits: [],
      submitResult: 'registered-machine',
    };
    await openNewChat(page, scenario);
    await page.getByRole('button', { name: 'Chat options' }).click();
    await page.getByRole('combobox', { name: 'Required OS' }).selectOption('macos');
    await assertNoOverflow(page);
    await send(page, 'Run the simulator');
    await expect(page).toHaveURL(`/projects/${PROJECT_ID}/chat/session-mac`);
    expect(scenario.submits).toHaveLength(1);
    expect(JSON.parse(scenario.submits[0]!)).toMatchObject({
      resourceRequirements: { requiredOs: 'macos' },
    });
  });

  test('without available compute the composer shows the server error and keeps the draft', async ({
    page,
  }, testInfo) => {
    const scenario: Scenario = {
      trialStatus: NO_CLOUD,
      profiles: PROFILES,
      submits: [],
      submitResult: 'no-capacity',
    };
    await openNewChat(page, scenario);
    await expect(page.getByRole('button', { name: /^To / })).toContainText('Conversation profile');

    await send(page, 'Reply with the single word: hello');

    await expect(page.getByText(NO_CAPACITY_MESSAGE)).toBeVisible();
    expect(scenario.submits).toHaveLength(1);
    await expect(page.locator('textarea[role="combobox"]')).toHaveValue(
      'Reply with the single word: hello'
    );
    await screenshot(
      page,
      `new-chat-compute-gate-refused-${getProjectSuffix(testInfo.project.name)}`
    );
    await assertNoOverflow(page);
  });
});
