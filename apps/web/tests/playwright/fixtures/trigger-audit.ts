import type { Page, Route } from '@playwright/test';

import { jsonResponse, makeMockUser } from '../audit-helpers';

export const LONG_NAME =
  'Nightly support inbox triage across every regional mailbox, including escalations, billing disputes and partner integration questions, summarized for the on-call rotation';

export interface TriggerAuditOptions {
  agentEmailEnabled?: boolean;
  triggers?: Array<Record<string, unknown>>;
}

export async function setupTriggerAudit(
  page: Page,
  projectId: string,
  ownerId: string,
  triggers: Array<Record<string, unknown>>,
  agentEmailEnabled = true
) {
  const USER = makeMockUser({
    email: `${ownerId}@example.com`,
    name: 'Owner User',
    sessionId: `session-${ownerId}`,
    userId: ownerId,
  });

  const PROJECT = {
    id: projectId,
    name: 'Support Automations',
    repository: 'acme/support-automations',
    repoProvider: 'github',
    defaultBranch: 'main',
    userId: ownerId,
    installationId: 'inst-1',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    multiplayerActive: false,
    summary: {
      activeWorkspaceCount: 0,
      activeSessionCount: 0,
      lastActivityAt: null,
      taskCountsByStatus: {},
      linkedWorkspaces: 0,
    },
  };

  const PROFILES = [
    { id: 'profile-support', name: 'Support Agent', model: 'claude-opus-5-5', effort: 'auto' },
  ];

  await page.addInitScript((id) => {
    localStorage.setItem(`sam-onboarding-wizard-dismissed-${id}`, 'true');
  }, ownerId);

  function accountResponse(path: string) {
    if (path.startsWith('/api/auth/')) return USER;
    if (path === '/api/config/agent-email') {
      return {
        enabled: agentEmailEnabled,
        domain: agentEmailEnabled
          ? 'agents.a-really-long-self-hosted-staging-domain.example'
          : null,
      };
    }
    if (path === '/api/projects') return { projects: [PROJECT] };
    if (path === '/api/agents') return { agents: [] };
    if (path === '/api/dashboard/active-tasks') return { tasks: [] };
    if (path.startsWith('/api/notifications'))
      return { notifications: [], unreadCount: 0 };
    if (path.startsWith('/api/github')) return [];
    if (path === '/api/credentials') return [];
    if (path.startsWith('/api/credentials/'))
      return { consumers: [], credentials: [] };
    if (path.startsWith('/api/nodes')) return { nodes: [] };
    return {};
  }

  function projectResponse(sub: string) {
    if (sub === '') return PROJECT;
    if (sub === '/members')
      return { members: [], inviteLinks: [], accessRequests: [] };
    if (sub.startsWith('/agent-profiles')) return { items: PROFILES };
    if (sub.startsWith('/skills')) return { items: [] };
    if (sub.startsWith('/sessions')) return { sessions: [], total: 0 };
    if (sub === '/credential-attribution-health')
      return {
        projectId: projectId,
        multiplayerActive: false,
        counts: {
          resources: 0,
          personalResources: 0,
          personalCredentials: 0,
          projectCoveredCredentials: 0,
          unknownCredentials: 0,
        },
        resources: [],
      };
    if (sub === '/triggers') return { triggers };
    return {};
  }

  await page.route('**/api/**', (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    const respond = (status: number, body: unknown) => jsonResponse(route, status, body);
    const match = /^\/api\/projects\/[^/]+(\/.*)?$/.exec(path);
    if (!match) return respond(200, accountResponse(path));
    const sub = match[1] ?? '';
    const runs = /^\/triggers\/[^/]+\/executions/.test(sub);
    if (runs) return respond(200, { executions: [], nextCursor: null });
    const single = /^\/triggers\/([^/]+)$/.exec(sub);
    if (single) {
      const found = triggers.find((item) => item.id === single[1]);
      return found
        ? respond(200, found)
        : respond(404, { error: 'NOT_FOUND', message: 'Trigger not found' });
    }
    if (sub === '/schedules') return respond(200, { schedules: [], nextCursor: null });
    if (sub === '/standing-watches') return respond(200, { watches: [], nextCursor: null });
    if (sub === '/workflows') return respond(200, { runs: [], nextCursor: null });
    if (sub === '/subscriptions' || sub.startsWith('/event-subscriptions'))
      return respond(200, { subscriptions: [], hasMore: false });
    return respond(200, projectResponse(sub));
  });
}
