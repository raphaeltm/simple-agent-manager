/**
 * Mock data and a small stateful server for a person's own machines, shared by
 * `own-machines-audit.spec.ts` (stress cases) and `docs-screenshots-machines.spec.ts` (the
 * documentation images).
 */
import type { Page, Route } from '@playwright/test';

import { makeNode, makeSession, NOW, setupApiMocks } from './nodes-usage-fixtures';

export const LONG_PROJECT =
  'Customer portal rewrite with a very long project name that nobody shortened in time';
export const COMMAND =
  '{ echo SAM_JOIN_CODE=smj_EXAMPLEexampleEXAMPLEexampleEXAMPLEexample; curl -fsSL https://api.sam.example.com/api/machines/install.sh; } | sudo sh';

export const ownNode = (overrides: Record<string, unknown> = {}) =>
  makeNode({
    id: 'node-own',
    name: 'Office workstation',
    nodeClass: 'user-owned',
    cloudProvider: null,
    vmLocation: 'own-machine',
    providerInstanceType: null,
    providerInstanceVcpuCount: null,
    providerInstanceMemoryMb: null,
    providerInstanceDiskGb: null,
    providerInstancePriceDisplay: null,
    observedProviderInstanceVcpuCount: 12,
    observedProviderInstanceMemoryMb: 65536,
    observedProviderInstanceDiskGb: 931,
    ipAddress: null,
    ...overrides,
  });

export const machine = (overrides: Record<string, unknown> = {}) => ({
  id: 'join-own',
  nodeId: 'node-own',
  name: 'Office workstation',
  poolScope: 'user',
  projectId: null,
  projectName: null,
  codeExpiresAt: null,
  status: 'running',
  healthStatus: 'healthy',
  lastHeartbeatAt: new Date(NOW - 20_000).toISOString(),
  agentVersion: 'v1',
  os: 'linux',
  arch: 'amd64',
  ...overrides,
});

export const offline = {
  healthStatus: 'unhealthy',
  lastHeartbeatAt: new Date(NOW - 3 * 3_600_000).toISOString(),
};

export const oldDocker = {
  tools: [{ id: 'docker', version: '27.3.1', latest: '29.1.2', old: true, canUpdate: true }],
};
export const toolUpdate = (overrides: Record<string, unknown> = {}) => ({
  id: 'u-1',
  tool: 'docker',
  status: 'succeeded',
  fromVersion: '27.3.1',
  toVersion: null,
  problem: null,
  packages: [],
  requestedAt: new Date(NOW - 60_000).toISOString(),
  finishedAt: null,
  ...overrides,
});

export interface Server {
  nodes: unknown[];
  sessions: unknown[];
  machines: unknown[];
  registrationEnabled: boolean;
  toolUpdates: Record<string, unknown>;
  poolProjects: { id: string; name: string }[];
  effectiveScope: string;
  createError?: string;
  codeSeconds?: number;
  /** The signed-in person; the shared one by default. */
  user?: unknown;
  /** The person used their second factor just now. */
  proved?: boolean;
  created: unknown[];
  changed: unknown[];
  removed: string[];
}

export async function setup(page: Page, overrides: Partial<Server> = {}): Promise<Server> {
  const server: Server = {
    nodes: [],
    sessions: [makeSession({ nodeId: 'node-own', workspaceId: 'ws-1' })],
    machines: [],
    registrationEnabled: true,
    toolUpdates: { enabled: true, secondFactor: true, waitHours: 24, waitUntil: null },
    poolProjects: [
      { id: 'proj-web', name: 'Website' },
      { id: 'proj-long', name: LONG_PROJECT },
    ],
    effectiveScope: 'user',
    created: [],
    changed: [],
    removed: [],
    ...overrides,
  };
  await page.addInitScript(() => {
    window.localStorage.setItem('sam-onboarding-wizard-dismissed-user-1', 'true');
  });
  await setupApiMocks(page, { sessions: server.sessions, user: server.user });
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body });
  await page.route('**/api/nodes', (route) => json(route, server.nodes));
  await page.route('**/api/workspaces**', (route) => json(route, []));
  await page.route('**/api/nodes/node-own**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'DELETE') {
      server.removed.push(path);
      server.nodes = [];
      server.machines = [];
      return json(route, { success: true });
    }
    if (path.endsWith('/logs/stream')) return route.abort();
    if (path.endsWith('/logs')) return json(route, { entries: [], nextCursor: null });
    if (path.endsWith('/events')) return json(route, { events: [], nextCursor: null });
    if (path.endsWith('/system-info')) return json(route, { message: 'Unreachable' }, 502);
    return json(route, server.nodes[0]);
  });
  await page.route('**/api/capacity-pools/defaults', (route) =>
    json(route, {
      effective: null,
      defaults: [],
      policyMutationSupported: true,
      effectiveSummary: {
        scope: server.effectiveScope,
        state: 'configured-ready',
        strategy: 'pack',
        exhaustionPolicy: 'fail',
        availableCandidateCount: 1,
        nativeOfferings: [],
      },
    })
  );
  await page.route('**/api/two-factor/challenge', (route) =>
    json(route, { pending: false, methods: { totp: true, passkey: true, recoveryCode: true } })
  );
  await page.route('**/api/two-factor/verify/totp', (route) => {
    server.proved = true;
    return json(route, { success: true });
  });
  await page.route('**/api/machines**', (route) => {
    const method = route.request().method();
    if (method === 'PATCH') {
      server.changed.push(route.request().postDataJSON());
      return json(route, { success: true });
    }
    if (method === 'POST' && route.request().url().endsWith('/tool-updates')) {
      if (!server.proved) {
        const error = 'SECOND_FACTOR_STEP_UP_REQUIRED';
        return json(route, { error, message: 'Verify your second factor again' }, 403);
      }
      server.machines = [
        machine({ ...oldDocker, toolUpdate: toolUpdate({ status: 'requested' }) }),
      ];
      return json(route, { id: 'u-1' }, 202);
    }
    if (method === 'POST') {
      if (server.createError) {
        return json(route, { error: 'RATE_LIMITED', message: server.createError }, 429);
      }
      const body = route.request().postDataJSON() as { name: string };
      server.created.push(body);
      server.machines = [
        machine({ id: 'join-new', nodeId: null, name: body.name, status: null, ...offline }),
        ...server.machines,
      ];
      const expiresAt = new Date(Date.now() + (server.codeSeconds ?? 3600) * 1000).toISOString();
      return json(route, { id: 'join-new', code: 'x', expiresAt, command: COMMAND }, 201);
    }
    return json(route, {
      machines: server.machines,
      toolUpdates: server.toolUpdates,
      registrationEnabled: server.registrationEnabled,
      maxMachines: 5,
      poolProjects: server.poolProjects,
    });
  });
  return server;
}
