/**
 * Documentation screenshot for the workspace terminal tabs (Creating Workspaces guide,
 * "Terminal"): a workspace started from a project chat, so it shows that chat's single Chat
 * tab, beside two terminal tabs, one renamed.
 *
 * Renders the real workspace page and the real MultiTerminal. The terminal WebSocket is
 * routed to a small fake VM agent (same protocol handling as `terminal-geometry-audit.spec.ts`)
 * that prints canned, fictional output for a few commands. Nothing here talks to a real
 * workspace.
 *
 * Write the committed images with:
 *   DOCS_SHOTS=1 npx playwright test docs-screenshots-terminal-tabs \
 *     --project="Desktop (1280x800)" --project="iPhone SE (375x667)"
 */
import { expect, type Page, test, type WebSocketRoute } from '@playwright/test';

import { assertNoOverflow, makeMockUser } from './audit-helpers';
import { docsShot } from './docs-shot';

const WS_ID = 'ws-docs-terminal-1';
const USER_ID = 'user-docs-terminal-1';
const PROJECT_ID = 'proj-docs-terminal-1';
const CHAT_SESSION_ID = 'chat-docs-terminal-1';
const AGENT_SESSION_ID = 'agent-docs-terminal-1';
const NODE_ID = 'node-payments-1';

const MOCK_USER = makeMockUser({
  email: 'dana@example.com',
  name: 'Dana Reyes',
  sessionId: 'session-docs-terminal-1',
  userId: USER_ID,
});

const MOCK_WORKSPACE = {
  id: WS_ID,
  name: 'payments-api',
  displayName: 'Payments API',
  repository: 'northwind/payments-api',
  branch: 'fix/flaky-checkout-tests',
  status: 'running',
  nodeId: NODE_ID,
  projectId: PROJECT_ID,
  userId: USER_ID,
  vmSize: 'medium',
  vmLocation: 'nbg1',
  workspaceProfile: 'full',
  url: 'http://localhost:4173',
  portsPublic: false,
  chatSessionId: CHAT_SESSION_ID,
  cloudProvider: 'hetzner',
  providerInstanceType: 'cx33',
  providerInstanceVcpuCount: 4,
  providerInstanceMemoryMb: 8192,
  providerInstanceDiskGb: 80,
  observedProviderInstanceType: 'cx33',
  observedProviderInstanceVcpuCount: 4,
  observedProviderInstanceMemoryMb: 8192,
  observedProviderInstanceDiskGb: 80,
  resourceRequirementsJson: JSON.stringify({ minVcpu: 2, minMemoryGb: 3, exclusiveNode: false }),
  createdAt: '2026-12-21T09:00:00.000Z',
  updatedAt: '2026-12-21T09:05:00.000Z',
};

const MOCK_NODE = {
  id: NODE_ID,
  name: 'node-payments-1',
  status: 'running',
  healthStatus: 'healthy',
  vmSize: 'medium',
  vmLocation: 'nbg1',
  cloudProvider: 'hetzner',
  lastHeartbeatAt: '2026-12-21T09:05:00.000Z',
  createdAt: '2026-12-21T09:00:00.000Z',
  updatedAt: '2026-12-21T09:05:00.000Z',
};

const MOCK_SYSTEM_INFO = {
  cpu: { loadAvg1: 0.6, loadAvg5: 0.5, loadAvg15: 0.4, numCpu: 4 },
  memory: { usedBytes: 3.1e9, totalBytes: 8e9, availableBytes: 4.9e9, usedPercent: 39 },
  disk: {
    usedBytes: 2.2e10,
    totalBytes: 8e10,
    availableBytes: 5.8e10,
    usedPercent: 28,
    mountPath: '/',
  },
  network: { interface: 'eth0', rxBytes: 1024, txBytes: 2048 },
  uptime: { seconds: 5400, humanFormat: '1h 30m' },
  docker: { version: '27.0.0', containers: 1, containerList: [], error: null },
  software: {
    goVersion: 'go1.26',
    nodeVersion: '24',
    dockerVersion: '27',
    devcontainerCliVersion: '0.75',
  },
  agent: {
    version: '0.1.0',
    buildDate: '2026-12-21',
    goRuntime: 'go1.26',
    goroutines: 12,
    heapBytes: 2.4e7,
  },
};

const AGENT_SESSIONS = [
  {
    id: AGENT_SESSION_ID,
    workspaceId: WS_ID,
    status: 'running',
    label: 'Claude Code',
    agentType: 'claude-code',
    createdAt: '2026-12-21T09:01:00.000Z',
    updatedAt: '2026-12-21T09:04:00.000Z',
  },
];

const PROMPT = '\x1b[32mdana@payments-api\x1b[0m:\x1b[34m/workspaces/payments-api\x1b[0m$ ';

/** Canned output for the commands the screenshots type. */
const OUTPUT: Record<string, string> = {
  'git status --short --branch': [
    '\x1b[32m## fix/flaky-checkout-tests\x1b[0m...\x1b[31morigin/fix/flaky-checkout-tests\x1b[0m',
    ' \x1b[31mM\x1b[0m src/checkout/retry.ts',
    ' \x1b[31mM\x1b[0m src/checkout/retry.test.ts',
    '\x1b[31m??\x1b[0m src/checkout/fixtures/slow-gateway.json',
    '',
  ].join('\r\n'),
  'pnpm test checkout': [
    '',
    '\x1b[7m\x1b[1m\x1b[36m RUN \x1b[0m \x1b[36mv4.1.2 \x1b[0m\x1b[90m/workspaces/payments-api\x1b[0m',
    '',
    ' \x1b[32m✓\x1b[0m src/checkout/cart.test.ts \x1b[90m(18 tests)\x1b[0m \x1b[33m212ms\x1b[0m',
    ' \x1b[32m✓\x1b[0m src/checkout/tax.test.ts \x1b[90m(24 tests)\x1b[0m \x1b[33m97ms\x1b[0m',
    ' \x1b[32m✓\x1b[0m src/checkout/retry.test.ts \x1b[90m(11 tests)\x1b[0m \x1b[33m1.4s\x1b[0m',
    ' \x1b[32m✓\x1b[0m src/checkout/receipts.test.ts \x1b[90m(9 tests)\x1b[0m \x1b[33m341ms\x1b[0m',
    '',
    '\x1b[2m Test Files \x1b[0m \x1b[1m\x1b[32m4 passed\x1b[0m\x1b[90m (4)\x1b[0m',
    '\x1b[2m      Tests \x1b[0m \x1b[1m\x1b[32m62 passed\x1b[0m\x1b[90m (62)\x1b[0m',
    '\x1b[2m   Duration \x1b[0m 2.81s',
    '',
  ].join('\r\n'),
};

interface PtySession {
  serverId: string;
  name?: string;
  line: string;
  history: string;
}

/** Fake VM agent terminal endpoint: one PTY per session, canned command output. */
class FakeAgent {
  sessions = new Map<string, PtySession>();

  attach(ws: WebSocketRoute) {
    ws.onMessage((raw) => this.handle(ws, String(raw)));
  }

  private send(ws: WebSocketRoute, msg: unknown) {
    ws.send(JSON.stringify(msg));
  }

  private output(ws: WebSocketRoute, s: PtySession, data: string) {
    s.history += data;
    this.send(ws, { type: 'output', sessionId: s.serverId, data: { data } });
  }

  private handle(ws: WebSocketRoute, raw: string) {
    const msg = JSON.parse(raw) as {
      type: string;
      sessionId?: string;
      data?: Record<string, unknown>;
    };
    switch (msg.type) {
      case 'list_sessions':
        this.send(ws, {
          type: 'session_list',
          data: {
            sessions: [...this.sessions.values()].map((s) => ({
              sessionId: s.serverId,
              name: s.name,
              status: 'running',
              createdAt: '2026-12-21T09:00:00.000Z',
            })),
          },
        });
        return;
      case 'create_session': {
        const d = msg.data as { sessionId: string };
        const s: PtySession = { serverId: d.sessionId, line: '', history: '' };
        this.sessions.set(s.serverId, s);
        this.send(ws, {
          type: 'session_created',
          data: { sessionId: s.serverId, workingDirectory: '/workspaces/payments-api' },
        });
        this.output(ws, s, PROMPT);
        return;
      }
      case 'reattach_session': {
        const d = msg.data as { sessionId: string };
        const s = this.sessions.get(d.sessionId);
        if (!s) return;
        this.send(ws, { type: 'session_reattached', data: { sessionId: s.serverId } });
        this.send(ws, { type: 'scrollback', sessionId: s.serverId, data: { data: s.history } });
        return;
      }
      case 'rename_session': {
        const d = msg.data as { sessionId: string; name: string };
        const s = this.sessions.get(d.sessionId);
        if (s) s.name = d.name;
        this.send(ws, { type: 'session_renamed', data: d });
        return;
      }
      case 'input': {
        const s = msg.sessionId ? this.sessions.get(msg.sessionId) : undefined;
        const data = (msg.data as { data: string }).data;
        if (!s || data.startsWith('\x1b')) return;
        for (const ch of data) {
          if (ch === '\r') {
            const command = s.line.trim();
            s.line = '';
            this.output(ws, s, `\r\n${OUTPUT[command] ?? ''}${PROMPT}`);
          } else if (ch >= ' ' && ch !== '\x7f') {
            s.line += ch;
            this.output(ws, s, ch);
          }
        }
        return;
      }
      default:
        return;
    }
  }
}

async function setupMocks(page: Page, agent: FakeAgent) {
  await page.addInitScript((userId) => {
    window.localStorage.setItem(`sam-onboarding-wizard-dismissed-${userId}`, 'true');
  }, USER_ID);

  await page.routeWebSocket(/\/terminal\/ws/, (ws) => agent.attach(ws));
  // Any other socket (agent chat, notifications) is accepted and left silent.
  await page.routeWebSocket(
    (url) => !url.pathname.includes('/terminal/ws'),
    () => undefined
  );

  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

    if (path.includes('/api/auth/')) return json(MOCK_USER);
    if (path.startsWith('/api/notifications')) return json({ notifications: [], unreadCount: 0 });
    if (path === '/api/terminal/token') {
      return json({
        token: 'docs-terminal-token',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        workspaceUrl: MOCK_WORKSPACE.url,
      });
    }
    if (path === `/api/workspaces/${WS_ID}`) return json(MOCK_WORKSPACE);
    if (path === `/api/workspaces/${WS_ID}/agent-sessions`) return json(AGENT_SESSIONS);
    if (path === '/api/workspaces') return json([MOCK_WORKSPACE]);
    if (path === `/api/nodes/${MOCK_NODE.id}`) return json(MOCK_NODE);
    if (path === `/api/nodes/${MOCK_NODE.id}/system-info`) return json(MOCK_SYSTEM_INFO);
    if (path.startsWith(`/api/nodes/${MOCK_NODE.id}/`)) {
      return json({ events: [], entries: [], nextCursor: null });
    }
    if (path === '/api/projects') return json({ projects: [], nextCursor: null });
    if (path === `/api/projects/${PROJECT_ID}/capacity-pools/defaults`) {
      return json({
        effectiveSummary: {
          scope: 'installation',
          state: 'configured-ready',
          strategy: null,
          exhaustionPolicy: null,
          availableCandidateCount: 4,
        },
      });
    }
    // The project chat this workspace serves: its agent session is the running one.
    if (path === `/api/projects/${PROJECT_ID}/sessions/${CHAT_SESSION_ID}/state`) {
      return json({ state: null, agentSessionId: AGENT_SESSION_ID, agentType: 'claude-code' });
    }
    if (path.startsWith(`/api/projects/${PROJECT_ID}/sessions/${CHAT_SESSION_ID}`)) {
      return json({
        session: {
          id: CHAT_SESSION_ID,
          workspaceId: WS_ID,
          topic: 'Fix the flaky checkout tests',
          status: 'active',
          viewerAccess: 'owner',
          messageCount: 0,
          startedAt: 0,
          endedAt: null,
          createdAt: 0,
        },
        messages: [],
        hasMore: false,
        state: null,
      });
    }
    if (path === '/api/agents') {
      return json({
        agents: [
          { id: 'claude-code', name: 'Claude Code', configured: true, supportsAcp: true },
          { id: 'openai-codex', name: 'Codex', configured: true, supportsAcp: true },
        ],
      });
    }
    if (path === '/api/credentials') return json([]);
    if (path === '/api/credentials/agent') return json({ credentials: [] });
    if (path === '/api/github/installations') return json([]);
    return json({});
  });

  await page.route(`**/workspaces/${WS_ID}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/')) return route.fallback();
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (path.endsWith('/agent-sessions')) return json({ sessions: AGENT_SESSIONS });
    if (path.endsWith('/events')) return json({ events: [], nextCursor: null });
    if (path.endsWith('/ports')) return json({ ports: [] });
    // The primary checkout, as the VM agent reports it: terminal tabs opened in it carry
    // its branch as a badge (deriveWorktreeBadge).
    if (path.endsWith('/worktrees')) {
      return json({
        worktrees: [
          {
            path: '/workspaces/payments-api',
            branch: 'fix/flaky-checkout-tests',
            headCommit: '3f9c2e7',
            isPrimary: true,
            isDirty: true,
            dirtyFileCount: 3,
          },
        ],
      });
    }
    if (path.endsWith('/git/status')) {
      return json({
        staged: [],
        unstaged: [
          { path: 'src/checkout/retry.ts', status: 'M' },
          { path: 'src/checkout/retry.test.ts', status: 'M' },
        ],
        untracked: [{ path: 'src/checkout/fixtures/slow-gateway.json', status: '??' }],
      });
    }
    return json({});
  });
}

async function runInVisibleTerminal(page: Page, command: string) {
  await page.locator('.xterm').filter({ visible: true }).click();
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
}

async function openWorkspace(page: Page) {
  const agent = new FakeAgent();
  await setupMocks(page, agent);
  await page.goto(`/workspaces/${WS_ID}`);
  await expect(page.getByRole('button', { name: 'Create terminal or chat session' })).toBeVisible({
    timeout: 15_000,
  });
  // The chat tab opens first; switch to the workspace's first shell.
  await page.getByRole('tab', { name: 'Terminal tab: Terminal 1' }).click();
  await expect(page.locator('.xterm-rows').filter({ visible: true })).toContainText('payments-api');
  return agent;
}

test.describe('Docs: workspace terminal tabs', () => {
  test.describe.configure({ timeout: 60_000 });

  test('two terminal tabs beside an agent chat', async ({ page }) => {
    await openWorkspace(page);

    await runInVisibleTerminal(page, 'git status --short --branch');
    await expect(page.locator('.xterm-rows').filter({ visible: true })).toContainText(
      'slow-gateway.json'
    );

    // Second shell from the + menu, renamed by double-clicking its tab.
    await page.getByRole('button', { name: 'Create terminal or chat session' }).click();
    await page.getByRole('button', { name: 'Terminal', exact: true }).click();
    const terminalTabs = page.getByRole('tab', { name: /Terminal tab:/ });
    await expect(terminalTabs).toHaveCount(2);
    const isMobile = (page.viewportSize()?.width ?? 1280) < 768;
    if (isMobile) {
      // Phones rename on a long press (WorkspaceTabStrip handleTouchStart).
      await terminalTabs.nth(1).dispatchEvent('touchstart');
      await page.waitForTimeout(800);
      await terminalTabs.nth(1).dispatchEvent('touchend');
    } else {
      await terminalTabs.nth(1).dblclick();
    }
    // A tab's children are presentational in ARIA, so the input has no textbox role.
    const rename = page.locator('input[aria-label="Rename tab"]');
    // The input opens focused with its text selected. dnd-kit marks the sortable tab
    // aria-disabled while renaming, which Playwright's fill() treats as disabled, so type.
    await expect(rename).toBeFocused();
    await page.keyboard.type('tests');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('tab', { name: 'Terminal tab: tests' })).toBeVisible();

    await runInVisibleTerminal(page, 'pnpm test checkout');
    await expect(page.locator('.xterm-rows').filter({ visible: true })).toContainText('62 passed');
    // A workspace started from a project chat shows that chat as one tab named Chat.
    await expect(page.getByRole('tab', { name: 'Chat tab: Chat' })).toHaveCount(1);

    // On a phone the strip scrolls to the selected (last) tab; bring the Chat tab back into
    // view so the image shows every tab the guide describes.
    await page.getByRole('tablist', { name: 'Workspace sessions' }).evaluate((list) => {
      for (let el: HTMLElement | null = list as HTMLElement; el; el = el.parentElement) {
        el.scrollLeft = 0;
      }
    });
    await expect(page.getByRole('tab', { name: 'Chat tab: Chat' })).toBeInViewport();

    await assertNoOverflow(page);
    await docsShot(page, isMobile ? 'workspace-terminal-tabs-mobile' : 'workspace-terminal-tabs');
  });
});
