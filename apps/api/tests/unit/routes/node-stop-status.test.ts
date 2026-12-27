/**
 * Behavioral test for the node stop endpoint response.
 *
 * Verifies that POST /:id/stop returns { status: 'stopped' } (not 'deleted').
 * This was a bug where the stop endpoint incorrectly returned 'deleted' status
 * despite only stopping the node.
 */
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

vi.mock('drizzle-orm/d1');

const mocks = {
  requireNodeOwnership: vi.fn(),
  stopNodeResources: vi.fn(),
  deleteNodeResources: vi.fn(),
  stopWorkspaceOnNode: vi.fn(),
  getUserId: vi.fn(() => 'user-123'),
};

vi.mock('../../../src/middleware/auth', () => ({
  requireAuth: () => vi.fn((_c: any, next: any) => next()),
  requireApproved: () => vi.fn((_c: any, next: any) => next()),
  getUserId: () => mocks.getUserId(),
}));

vi.mock('../../../src/middleware/node-auth', () => ({
  requireNodeOwnership: (...args: any[]) => mocks.requireNodeOwnership(...args),
}));

vi.mock('../../../src/services/nodes', () => ({
  stopNodeResources: (...args: any[]) => mocks.stopNodeResources(...args),
  createNodeRecord: vi.fn(),
  deleteNodeResources: (...args: any[]) => mocks.deleteNodeResources(...args),
  provisionNode: vi.fn(),
}));

vi.mock('../../../src/services/node-agent', () => ({
  stopWorkspaceOnNode: (...args: any[]) => mocks.stopWorkspaceOnNode(...args),
  getNodeLogsFromNode: vi.fn(),
  getNodeSystemInfoFromNode: vi.fn(),
  listNodeEventsOnNode: vi.fn(),
  nodeAgentRawRequest: vi.fn(),
}));

vi.mock('../../../src/services/jwt', () => ({
  signNodeManagementToken: vi.fn(),
}));

vi.mock('../../../src/services/limits', () => ({
  getRuntimeLimits: vi.fn(() => ({
    maxNodes: 10,
    canCreateNode: true,
  })),
}));

vi.mock('../../../src/services/telemetry', () => ({
  recordNodeRoutingMetric: vi.fn(),
}));

vi.mock('../../../src/services/node-stranded-tasks', () => ({
  listStrandedNodeTasks: vi.fn(async () => []),
  terminalizeStrandedNodeTasks: vi.fn(async () => 0),
}));

vi.mock('../../../src/services/node-health', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/node-health')>()),
  recordNodeHealthEvent: vi.fn(async () => undefined),
}));

vi.mock('../../../src/services/owner-node-deletion-audit', () => ({
  recordOwnerNodeDeletionAudit: vi.fn(async () => undefined),
}));

vi.mock('../../../src/lib/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/logger')>()),
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

// ---------------------------------------------------------------------------
// Import the route after mocks are set up
// ---------------------------------------------------------------------------

import { nodesRoutes } from '../../../src/routes/nodes';

// ---------------------------------------------------------------------------
// App setup
// ---------------------------------------------------------------------------

function createApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.onError((err, c) => {
    const appError = err as { statusCode?: number; error?: string; message?: string };
    if (typeof appError.statusCode === 'number') {
      return c.json(
        { error: appError.error, message: appError.message },
        appError.statusCode as any
      );
    }
    return c.json({ error: 'INTERNAL_ERROR', message: String(err) }, 500);
  });
  app.route('/api/nodes', nodesRoutes);
  return app;
}

function createMockEnv(): Env {
  return {
    DATABASE: {} as any,
    AUTH_KV: {} as any,
    NODE_LIFECYCLE: {
      idFromName: vi.fn((nodeId: string) => nodeId),
      get: vi.fn(() => ({ finalizeDeletion: vi.fn() })),
    } as any,
    ANALYTICS: {} as any,
  } as Env;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('POST /api/nodes/:id/stop', () => {
  let app: ReturnType<typeof createApp>;
  let env: Env;
  let mockDeleteWhere: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    app = createApp();
    env = createMockEnv();

    // Default: node exists, running, healthy
    mocks.requireNodeOwnership.mockResolvedValue({
      id: 'node-1',
      status: 'running',
      healthStatus: 'healthy',
      userId: 'user-123',
    });
    mocks.stopNodeResources.mockResolvedValue(undefined);
    mocks.deleteNodeResources.mockResolvedValue({
      nodeFound: true,
      runtimeTerminationConfirmed: true,
      providerVmDeleted: true,
      providerVmDeleteSkippedReason: null,
      backendDnsDeleted: true,
      errors: [],
    });

    // Mock drizzle to return chainable query builders
    const mockUpdateChain: any = {};
    mockUpdateChain.set = vi.fn(() => mockUpdateChain);
    mockUpdateChain.where = vi.fn(() => Promise.resolve());

    const mockSelectChain: any = {};
    mockSelectChain.from = vi.fn(() => mockSelectChain);
    mockSelectChain.where = vi.fn(() =>
      Object.assign(Promise.resolve([]), { limit: vi.fn(async () => []) })
    );

    mockDeleteWhere = vi.fn(() => Promise.resolve());

    (drizzle as any).mockReturnValue({
      select: vi.fn(() => mockSelectChain),
      update: vi.fn(() => mockUpdateChain),
      delete: vi.fn(() => ({ where: mockDeleteWhere })),
    });
  });

  it('returns { status: "stopped" } (not "deleted")', async () => {
    const response = await app.request('/api/nodes/node-1/stop', { method: 'POST' }, env);

    expect(response.status).toBe(200);
    const body = await response.json<{ status: string }>();
    expect(body.status).toBe('stopped');
  });

  it('calls stopNodeResources exactly once with correct arguments', async () => {
    await app.request('/api/nodes/node-1/stop', { method: 'POST' }, env);

    expect(mocks.stopNodeResources).toHaveBeenCalledTimes(1);
    expect(mocks.stopNodeResources).toHaveBeenCalledWith('node-1', 'user-123', env);
  });

  it('refuses to stop a machine its owner added', async () => {
    const node = await mocks.requireNodeOwnership();
    mocks.requireNodeOwnership.mockResolvedValue({ ...node, nodeClass: 'user-owned' });
    const response = await app.request('/api/nodes/node-1/stop', { method: 'POST' }, env);
    expect(response.status).toBe(409);
    expect(mocks.stopNodeResources).not.toHaveBeenCalled();
  });

  it('returns 404 when node is not found', async () => {
    mocks.requireNodeOwnership.mockRejectedValue(
      Object.assign(new Error('Node not found'), {
        statusCode: 404,
        error: 'NOT_FOUND',
        message: 'Node not found',
      })
    );

    const response = await app.request('/api/nodes/node-1/stop', { method: 'POST' }, env);
    expect(response.status).toBe(404);
  });
});

describe('DELETE /api/nodes/:id', () => {
  let app: ReturnType<typeof createApp>;
  let env: Env;
  let mockDeleteWhere: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    app = createApp();
    env = createMockEnv();

    mocks.requireNodeOwnership.mockResolvedValue({
      id: 'node-1',
      status: 'running',
      healthStatus: 'healthy',
      userId: 'user-123',
      nodeRole: 'workspace',
    });
    mocks.deleteNodeResources.mockResolvedValue({
      nodeFound: true,
      runtimeTerminationConfirmed: false,
      providerVmDeleted: false,
      providerVmDeleteSkippedReason: null,
      backendDnsDeleted: false,
      errors: ['provider cleanup failed'],
    });

    const mockSelectChain: any = {};
    mockSelectChain.from = vi.fn(() => mockSelectChain);
    mockSelectChain.where = vi.fn(() =>
      Object.assign(Promise.resolve([]), { limit: vi.fn(async () => []) })
    );
    mockDeleteWhere = vi.fn(() => Promise.resolve());

    (drizzle as any).mockReturnValue({
      select: vi.fn(() => mockSelectChain),
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })) })),
      delete: vi.fn(() => ({ where: mockDeleteWhere })),
    });
  });

  it('returns conflict and preserves deployment node row when provider cleanup fails', async () => {
    mocks.requireNodeOwnership.mockResolvedValue({
      id: 'node-deploy-1',
      status: 'running',
      healthStatus: 'healthy',
      userId: 'user-123',
      nodeRole: 'deployment',
    });

    const response = await app.request('/api/nodes/node-deploy-1', { method: 'DELETE' }, env);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      message: 'Deployment node could not be fully deprovisioned: provider cleanup failed',
    });
    expect(mocks.deleteNodeResources).toHaveBeenCalledWith('node-deploy-1', 'user-123', env);
    expect(mockDeleteWhere).not.toHaveBeenCalled();
  });

  it('returns conflict and preserves workspace/node records when runtime deletion is unconfirmed', async () => {
    const response = await app.request('/api/nodes/node-1', { method: 'DELETE' }, env);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      message: 'Node runtime termination is not confirmed: provider cleanup failed',
    });
    expect(mocks.deleteNodeResources).toHaveBeenCalledWith('node-1', 'user-123', env);
    expect(mockDeleteWhere).not.toHaveBeenCalled();
  });

  it('routes managed workspace deletion through the NodeLifecycle terminal boundary', async () => {
    const operations: string[] = [];
    const finalizeDeletion = vi.fn(async (nodeId: string, userId: string) => {
      operations.push(`lifecycle:${nodeId}:${userId}`);
    });
    env.NODE_LIFECYCLE = {
      idFromName: vi.fn((nodeId: string) => nodeId),
      get: vi.fn(() => ({ finalizeDeletion })),
    } as any;
    mocks.requireNodeOwnership.mockResolvedValue({
      id: 'node-1',
      userId: 'user-123',
      status: 'running',
      healthStatus: 'healthy',
      nodeRole: 'workspace',
      nodeClass: 'managed',
      cloudProvider: 'hetzner',
      providerInstanceId: '424242',
      ipAddress: '192.0.2.10',
    });
    mocks.deleteNodeResources.mockResolvedValue({
      nodeFound: true,
      runtimeTerminationConfirmed: true,
      runtimeTerminationConfirmedAt: '2026-09-04T09:00:00.000Z',
      runtimeIncarnationId: 'runtime-node-1',
      providerVmDeleted: true,
      providerVmDeleteSkippedReason: null,
      backendDnsDeleted: true,
      errors: [],
    });

    let selectIndex = 0;
    const selectResults = [
      // The Delete route reads the consumed proof's provenance first; strict here.
      [
        {
          runtimeTerminationConfirmedAt: '2026-09-04T09:00:00.000Z',
          runtimeTerminationAttestedAt: null,
        },
      ],
      [],
      [{ id: 'workspace-node-1' }],
    ];
    const deleteRun = vi.fn(async () => ({ meta: { changes: 1 } }));
    const deleteWhere = vi.fn(() => {
      operations.push('d1-delete');
      return Object.assign(Promise.resolve(), { run: deleteRun });
    });
    (drizzle as any).mockReturnValue({
      select: vi.fn(() => {
        let result: any[] = [];
        const chain: any = {};
        chain.from = vi.fn((table: any) => {
          // Reservation preflights have their own table; do not consume proof fixtures.
          result =
            table?.[Symbol.for('drizzle:Name')] === 'deployment_publish_jobs'
              ? []
              : (selectResults[selectIndex++] ?? []);
          return chain;
        });
        chain.where = vi.fn(() =>
          Object.assign(Promise.resolve(result), { limit: vi.fn(async () => result) })
        );
        return chain;
      }),
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(async () => undefined) })) })),
      delete: vi.fn(() => ({ where: deleteWhere })),
    });

    const response = await app.request('/api/nodes/node-1', { method: 'DELETE' }, env);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
    expect(mocks.deleteNodeResources).toHaveBeenCalledWith('node-1', 'user-123', env);
    expect(deleteWhere).toHaveBeenCalledTimes(2);
    expect(finalizeDeletion).toHaveBeenCalledWith('node-1', 'user-123');
    expect(operations).toEqual(['d1-delete', 'd1-delete', 'lifecycle:node-1:user-123']);
  });
});
