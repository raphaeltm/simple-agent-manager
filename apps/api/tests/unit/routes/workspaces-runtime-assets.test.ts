import { drizzle } from 'drizzle-orm/d1';
import type { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { workspacesRoutes } from '../../../src/routes/workspaces';
import { createRouteTestApp } from './route-test-app';

const mocks = vi.hoisted(() => ({
  auditLimit: vi.fn(),
  getWorkspaceRuntimeAssets: vi.fn(),
  verifyCallbackToken: vi.fn(),
}));

vi.mock('drizzle-orm/d1');
vi.mock('../../../src/services/network-audit', () => ({
  networkAuditMaxRows: mocks.auditLimit,
}));
vi.mock('../../../src/middleware/auth', () => ({
  requireAuth: () => vi.fn((c: any, next: any) => next()),
  requireApproved: () => vi.fn((c: any, next: any) => next()),
  getUserId: () => 'user-1',
  getAuth: () => ({ user: { id: 'user-1', name: 'User', email: 'user@example.com' } }),
}));
vi.mock('../../../src/services/jwt', () => ({
  verifyCallbackToken: mocks.verifyCallbackToken,
  signCallbackToken: vi.fn(),
  signCurrentWorkspaceCallbackToken: vi.fn(),
}));
vi.mock('../../../src/services/workspace-runtime-assets', () => ({
  getWorkspaceRuntimeAssets: mocks.getWorkspaceRuntimeAssets,
}));

describe('workspaces runtime-assets callback route', () => {
  let app: Hono<{ Bindings: Env }>;
  const runtimeBindings = {
    DATABASE: {} as any,
    ENCRYPTION_KEY: 'enc-key',
  } as Env;

  const requestRuntimeAssets = (path = '/api/workspaces/WS_1/runtime-assets') =>
    app.request(
      path,
      {
        method: 'GET',
        headers: { Authorization: 'Bearer callback-token' },
      },
      runtimeBindings
    );

  function workspaceRow(status: string) {
    return {
      workspaceId: 'WS_1',
      userId: 'user-1',
      projectId: 'project-1',
      chatSessionId: 'session-1',
      status,
      nodeId: 'node-1',
      nodeStatus: 'running',
    };
  }

  function makeWorkspaceStatusDb(...statuses: string[]) {
    const queued = statuses.map(workspaceRow);
    return {
      select: vi.fn(() => ({
        from: vi.fn(() => {
          const query = {
            leftJoin: vi.fn(() => query),
            where: vi.fn(() => ({
              limit: vi.fn(async () => [queued.shift() ?? workspaceRow('running')]),
            })),
          };
          return query;
        }),
      })),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    (drizzle as any).mockReturnValue(makeWorkspaceStatusDb('running'));
    mocks.verifyCallbackToken.mockResolvedValue({
      workspace: 'WS_1',
      type: 'callback',
      scope: 'workspace',
    });
    mocks.getWorkspaceRuntimeAssets.mockResolvedValue({
      workspaceId: 'WS_1',
      envVars: [{ key: 'API_TOKEN', value: 'decrypted-secret', isSecret: true }],
      files: [{ path: '.env.local', content: 'FOO=bar', isSecret: false }],
    });

    app = createRouteTestApp('/api/workspaces', workspacesRoutes);
  });

  it('requires a workspace-scoped callback token and returns resolved assets', async () => {
    const res = await requestRuntimeAssets();

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      workspaceId: 'WS_1',
      envVars: [{ key: 'API_TOKEN', value: 'decrypted-secret', isSecret: true }],
      files: [{ path: '.env.local', content: 'FOO=bar', isSecret: false }],
    });
    expect(mocks.getWorkspaceRuntimeAssets).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.any(Function) }),
      { workspaceId: 'WS_1', agentSessionId: null },
      'enc-key'
    );
  });

  it('delivers the configured report limit only for launches with network reporting', async () => {
    mocks.auditLimit.mockResolvedValue(101);
    await requestRuntimeAssets();
    expect(mocks.auditLimit).not.toHaveBeenCalled();
    mocks.getWorkspaceRuntimeAssets.mockResolvedValueOnce({
      workspaceId: 'WS_1',
      networkAudit: true,
    });
    const res = await requestRuntimeAssets();
    expect(await res.json()).toMatchObject({ networkAudit: true, networkAuditMaxRows: 101 });
  });

  it('passes taskless agent session context to the resolver', async () => {
    const res = await requestRuntimeAssets(
      '/api/workspaces/WS_1/runtime-assets?agentSessionId=agent-session-1'
    );

    expect(res.status).toBe(200);
    expect(mocks.getWorkspaceRuntimeAssets).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.any(Function) }),
      { workspaceId: 'WS_1', agentSessionId: 'agent-session-1' },
      'enc-key'
    );
  });

  it('returns 410 and does not resolve assets when the callback workspace is stopped', async () => {
    (drizzle as any).mockReturnValue(makeWorkspaceStatusDb('stopped'));

    const res = await requestRuntimeAssets();

    expect(res.status).toBe(410);
    expect(mocks.getWorkspaceRuntimeAssets).not.toHaveBeenCalled();
  });

  it('returns 410 without a secret when deletion starts while assets are resolving', async () => {
    (drizzle as any).mockReturnValue(makeWorkspaceStatusDb('running', 'stopping'));

    const res = await requestRuntimeAssets();

    expect(mocks.getWorkspaceRuntimeAssets).toHaveBeenCalledOnce();
    expect(res.status).toBe(410);
    expect(await res.text()).not.toContain('decrypted-secret');
  });

  it('rejects node-scoped callback tokens', async () => {
    mocks.verifyCallbackToken.mockResolvedValueOnce({
      workspace: 'WS_1',
      type: 'callback',
      scope: 'node',
    });

    const res = await requestRuntimeAssets();

    expect(res.status).toBe(403);
    expect(mocks.getWorkspaceRuntimeAssets).not.toHaveBeenCalled();
  });
});
