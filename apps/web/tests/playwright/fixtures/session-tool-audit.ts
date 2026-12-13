import type { Page } from '@playwright/test';

import type { makeMockUser } from '../audit-helpers';

interface ToolAudit {
  user: ReturnType<typeof makeMockUser>;
  project: { id: string; repository: string };
  session: { id: string; workspaceId: string; task: { outputBranch: string } };
  messages: { messages: unknown[]; hasMore: boolean };
  now: number;
  workspaceName: string;
  stripMode?: 'icons' | 'labels' | 'hidden';
}

/** The real chat shell's reads. Specs register the tool's own routes after this fallback. */
export async function setupSessionToolAudit(page: Page, fixture: ToolAudit) {
  const { user, project, session, messages, now, workspaceName, stripMode = 'labels' } = fixture;
  await page.addInitScript(
    ({ userId, mode }) => {
      window.localStorage.setItem(`sam-onboarding-wizard-dismissed-${userId}`, 'true');
      window.localStorage.setItem('sam-session-tool-strip-mode', mode);
    },
    { userId: user.user.id, mode: stripMode }
  );

  const base = `/api/projects/${project.id}`;
  const detail = `${base}/sessions/${session.id}`;
  const state = { activity: 'idle', activityAt: now, statusError: null, currentPlan: null };
  const responses: Record<string, unknown> = {
    '/api/auth/session': user,
    '/api/auth/get-session': user,
    '/api/projects': { projects: [project], nextCursor: null },
    [base]: project,
    '/api/report-issue/config': { enabled: true },
    [`${detail}/messages`]: messages,
    [`${detail}/state`]: state,
    [detail]: { session, ...messages, state },
    [`${base}/sessions`]: { sessions: [session], total: 1 },
    [`/api/workspaces/${session.workspaceId}`]: {
      id: session.workspaceId,
      nodeId: null,
      projectId: project.id,
      name: workspaceName,
      repository: project.repository,
      branch: session.task.outputBranch,
      status: 'running',
      vmSize: 'medium',
      vmLocation: 'nbg1',
      workspaceProfile: 'lightweight',
      vmIp: '203.0.113.42',
      lastActivityAt: new Date(now - 60_000).toISOString(),
      errorMessage: null,
      createdAt: new Date(now - 3_600_000).toISOString(),
      updatedAt: new Date(now - 60_000).toISOString(),
      chatSessionId: session.id,
    },
    '/api/nodes': [],
    '/api/credentials': [],
    '/api/notifications': [],
    '/api/github/installations': [],
    '/api/credentials/agent': { credentials: [] },
    [`${base}/credential-attribution-health`]: { healthy: true },
    '/api/notifications/preferences': { email: false, push: false },
    [`${base}/agent-profiles`]: { items: [] },
    [`${base}/tasks`]: { tasks: [], nextCursor: null },
    '/api/chats': { sessions: [], total: 0 },
    '/api/agents': { agents: [] },
  };
  await page.route('**/api/**', (route) => {
    const url = route.request().url();
    const { pathname } = new URL(url);
    if (pathname.endsWith('/ws') || url.includes('websocket')) return route.abort();
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
}
