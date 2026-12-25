import type { Page, Route } from '@playwright/test';

export const NOW = Date.now();

export const MOCK_USER = {
  user: {
    id: 'user-1',
    email: 'test@example.com',
    name: 'Test User',
    image: null,
    role: 'user',
    status: 'active',
    emailVerified: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  },
  session: {
    id: 'session-1',
    userId: 'user-1',
    expiresAt: new Date(NOW + 86400000).toISOString(),
    token: 'mock-token',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  },
};

export const MOCK_PROJECT = {
  id: 'proj-agent-1',
  name: 'Agent Info Test Project',
  repository: 'testuser/test-repo',
  defaultBranch: 'main',
  userId: 'user-1',
  githubInstallationId: 'inst-1',
  defaultVmSize: null,
  defaultAgentType: null,
  workspaceIdleTimeoutMs: null,
  nodeIdleTimeoutMs: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

export function makeWorkspace(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'ws-1',
    nodeId: 'node-1',
    projectId: 'proj-agent-1',
    name: 'ws-test-1',
    displayName: 'Test Workspace',
    repository: 'testuser/test-repo',
    branch: 'main',
    status: 'running',
    vmSize: 'medium',
    vmLocation: 'fsn1',
    workspaceProfile: 'full',
    vmIp: '10.0.0.1',
    url: 'https://ws-ws-1.workspaces.example.com',
    lastActivityAt: new Date(NOW - 30000).toISOString(),
    errorMessage: null,
    createdAt: new Date(NOW - 600000).toISOString(),
    updatedAt: new Date(NOW - 30000).toISOString(),
    ...overrides,
  };
}

export const MOCK_NODE = {
  id: 'node-1',
  name: 'node-test-1',
  status: 'running',
  healthStatus: 'healthy',
  cloudProvider: 'hetzner',
  vmSize: 'medium',
  vmLocation: 'fsn1',
  ipAddress: '10.0.0.1',
  lastHeartbeatAt: new Date(NOW - 10000).toISOString(),
  errorMessage: null,
  createdAt: new Date(NOW - 600000).toISOString(),
  updatedAt: new Date(NOW - 10000).toISOString(),
};

export function makeSession(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'chat-session-1',
    workspaceId: 'ws-1',
    taskId: 'task-1',
    topic: 'Implement feature X',
    status: 'active',
    messageCount: 5,
    startedAt: NOW - 300000,
    endedAt: null,
    createdAt: NOW - 600000,
    lastMessageAt: NOW - 30000,
    isIdle: false,
    isTerminated: false,
    agentSessionId: 'acp-session-1',
    viewerAccess: 'owner',
    agentType: 'claude-code',
    task: {
      id: 'task-1',
      status: 'in_progress',
      executionStep: 'agent_session',
      errorMessage: null,
      outputBranch: 'sam/feature-x',
      outputPrUrl: null,
      outputSummary: null,
      finalizedAt: null,
      taskMode: 'task',
      agentProfileHint: 'default',
    },
    ...overrides,
  };
}

export function makeTask(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'task-1',
    projectId: 'proj-agent-1',
    title: 'Implement feature X',
    description: 'Implement feature X',
    status: 'in_progress',
    priority: 0,
    parentTaskId: null,
    blocked: false,
    triggeredBy: 'user',
    dispatchDepth: 0,
    taskMode: 'task',
    createdAt: new Date(NOW - 600000).toISOString(),
    updatedAt: new Date(NOW - 30000).toISOString(),
    ...overrides,
  };
}

export async function setupApiMocks(
  page: Page,
  opts: {
    ports?: Array<Record<string, unknown>>;
    detailMessages?: Array<Record<string, unknown>>;
    detailHasMore?: boolean;
    messageLookupMessages?: Array<Record<string, unknown>>;
    session?: Record<string, unknown>;
    sessions?: Array<Record<string, unknown>>;
    tasks?: Array<Record<string, unknown>>;
    workspace?: Record<string, unknown>;
    /** Body of GET /sessions/:id/agent-credential (which account ran the session). */
    credential?: Record<string, unknown> | null;
    /** The session's effective configuration (model, effort, permissions, skill). */
    runtime?: Record<string, unknown> | null;
  } = {}
) {
  const session = opts.session ?? makeSession();
  const sessions = opts.sessions ?? [session];
  const tasks = opts.tasks ?? [makeTask()];
  const workspace = makeWorkspace(opts.workspace);
  const ports = opts.ports ?? [];
  const detailMessages = opts.detailMessages ?? [];
  const messageLookupMessages = opts.messageLookupMessages ?? detailMessages;
  const detailHasMore = opts.detailHasMore ?? false;

  await page.route('**/workspaces/ws-1/ports**', (route: Route) => respondJson(route, { ports }));

  function messagePage(url: URL) {
    const roles = url.searchParams.get('roles')?.split(',').filter(Boolean);
    const limit = Number.parseInt(
      url.searchParams.get('limit') ?? String(messageLookupMessages.length),
      10
    );
    const order = url.searchParams.get('order') === 'asc' ? 'asc' : 'desc';
    const filtered =
      roles && roles.length > 0
        ? messageLookupMessages.filter((msg) => roles.includes(String(msg.role)))
        : messageLookupMessages;
    const sorted = filtered.slice().sort((a, b) => {
      const timeA = Number(a.createdAt ?? 0);
      const timeB = Number(b.createdAt ?? 0);
      return order === 'asc' ? timeA - timeB : timeB - timeA;
    });
    return { messages: sorted.slice(0, limit), hasMore: sorted.length > limit };
  }

  function projectResponse(subPath: string, url: URL) {
    if (subPath === '/sessions') {
      return { sessions, total: sessions.length };
    }
    // Session detail
    if (/\/sessions\/[^/]+$/.test(subPath) && !subPath.includes('/messages')) {
      return { session, messages: detailMessages, hasMore: detailHasMore };
    }
    if (/\/sessions\/[^/]+\/messages/.test(subPath)) {
      return messagePage(url);
    }
    if (/\/sessions\/[^/]+\/agent-credential$/.test(subPath)) {
      return { credential: opts.credential ?? null, runtime: opts.runtime ?? null };
    }
    if (subPath === '/tasks') return { tasks, nextCursor: null };
    if (subPath.includes('/tasks/')) return { id: 'task-1', status: 'in_progress' };
    if (subPath === '/agents') return { agents: [] };
    if (subPath === '/agent-profiles') return { items: [] };
    if (subPath === '/cached-commands') return { items: [] };
    if (subPath === '/triggers') return { items: [] };
    if (subPath === '/knowledge') return { entities: [], total: 0 };
    return MOCK_PROJECT;
  }

  function accountResponse(path: string) {
    if (path === '/api/workspace-connection/token') {
      return {
        token: 'terminal-token',
        expiresAt: new Date(NOW + 600000).toISOString(),
      };
    }
    if (path.startsWith('/api/notifications')) return { notifications: [], unreadCount: 0 };
    if (path === '/api/credentials/agent') {
      return {
        credentials: [
          {
            agentType: 'claude-code',
            provider: 'anthropic',
            credentialKind: 'oauth-token',
            isActive: true,
            maskedKey: 'oauth-••••',
            label: 'Mock subscription',
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
      };
    }
    if (path.startsWith('/api/credentials')) {
      return [
        {
          id: 'cred-hetzner-1',
          provider: 'hetzner',
          connected: true,
          createdAt: '2026-01-01T00:00:00Z',
        },
      ];
    }
    if (path.startsWith('/api/provider-catalog')) return { catalogs: [] };
    if (path.startsWith('/api/github/installations')) {
      return [
        {
          id: 'inst-1',
          accountLogin: 'testuser',
          accountType: 'User',
          repositorySelection: 'all',
        },
      ];
    }
    if (path.startsWith('/api/trial-status')) {
      return {
        available: false,
        agentType: null,
        hasInfraCredential: false,
        hasAgentCredential: false,
        dailyTokenBudget: null,
        dailyTokenUsage: null,
      };
    }
    if (path === '/api/agents') return { agents: [] };
    if (path === '/api/projects') return { projects: [MOCK_PROJECT], nextCursor: null };
    return {};
  }

  await page.route('**/api/**', (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path.includes('/api/auth/')) return respondJson(route, MOCK_USER);
    // Workspace and node routes
    if (path === '/api/workspaces/ws-1') return respondJson(route, workspace);
    if (path === '/api/workspaces/ws-1/ports-public') {
      const body = route.request().postDataJSON() as { enabled?: boolean };
      workspace.portsPublicEnabled = Boolean(body.enabled);
      return respondJson(route, workspace);
    }
    if (path.startsWith('/api/workspaces/ws-1/ports')) return respondJson(route, { ports });
    if (path === '/api/nodes/node-1') return respondJson(route, MOCK_NODE);
    const project = /^\/api\/projects\/[^/]+(\/.*)?$/.exec(path);
    return respondJson(
      route,
      project ? projectResponse(project[1] ?? '', url) : accountResponse(path)
    );
  });
}

export function respondJson(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}
