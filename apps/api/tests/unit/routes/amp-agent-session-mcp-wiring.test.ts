import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError } from '../../../src/middleware/error';
import * as projectHelpers from '../../../src/routes/projects/_helpers';
import { invalidateAdminSettings, updateAdminSettings } from '../../../src/services/admin-settings';
import { createAdminSettingsEnv } from '../../helpers/admin-settings-env';
import { createSamToolsContainers } from '../../helpers/sam-tools-containers';

const {
  createAgentSessionOnNodeMock,
  storeMcpTokenMock,
  revokeMcpTokenMock,
  insertAgentSessionMock,
  nodeAgentRequestMock,
  getVmAgentContainerMock,
} = vi.hoisted(() => ({
  createAgentSessionOnNodeMock: vi.fn(async () => undefined),
  storeMcpTokenMock: vi.fn(async () => undefined),
  revokeMcpTokenMock: vi.fn(async () => undefined),
  insertAgentSessionMock: vi.fn(async (_value: Record<string, unknown>) => undefined),
  nodeAgentRequestMock: vi.fn(async (): Promise<unknown> => ({ samToolsLocalAddress: true })),
  getVmAgentContainerMock: vi.fn(),
}));

vi.mock('../../../src/auth', () => ({
  createAuth: () => ({
    api: {
      getSession: vi.fn().mockResolvedValue({
        user: {
          id: 'user-123',
          email: 'user@example.com',
          name: 'Test User',
          role: 'user',
          status: 'active',
        },
        session: { id: 'session-123', expiresAt: new Date('2030-01-01T00:00:00Z') },
      }),
    },
  }),
}));

vi.mock('../../../src/lib/ulid', () => ({
  ulid: () => 'agent-session-123',
}));

vi.mock('../../../src/services/mcp-token', () => ({
  generateMcpToken: () => 'mcp-token-123',
  storeMcpToken: storeMcpTokenMock,
  revokeMcpToken: revokeMcpTokenMock,
}));

vi.mock('../../../src/services/node-agent', () => ({
  createAgentSessionOnNode: createAgentSessionOnNodeMock,
  nodeAgentRequest: nodeAgentRequestMock,
  resumeAgentSessionOnNode: vi.fn(),
  stopAgentSessionOnNode: vi.fn(),
  suspendAgentSessionOnNode: vi.fn(),
}));

vi.mock('../../../src/services/vm-agent-container', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/vm-agent-container')>()),
  getVmAgentContainer: getVmAgentContainerMock,
}));

vi.mock('../../../src/routes/projects/_helpers', () => ({
  requireRepositoryOwnerAccess: vi.fn().mockResolvedValue(undefined),
}));

let testWorkspaceRow: Record<string, unknown> = {
  id: 'workspace-123',
  userId: 'user-123',
  nodeId: 'node-123',
  projectId: 'project-123',
  chatSessionId: 'chat-123',
  status: 'running',
};
let testProfileRows: { id: string; projectId: string | null; userId: string; agentType: string }[] =
  [];
let testConversationTaskRow: { id: string; taskMode: string } | null = {
  id: 'task-123',
  taskMode: 'conversation',
};
let insertedAgentSession: Record<string, unknown> | null = null;

const nodeRow: Record<string, unknown> = {
  id: 'node-123',
  userId: 'user-123',
  status: 'running',
  healthStatus: 'healthy',
  runtime: 'vm',
  agentVersion: 'current-agent',
  dockerMode: null,
  dockerModeApplied: null,
  dockerModeProblem: null,
};

const agentSessionRow = {
  id: 'agent-session-123',
  workspaceId: 'workspace-123',
  userId: 'user-123',
  status: 'running',
  label: 'Amp',
  agentType: 'amp',
  worktreePath: null,
  createdAt: '2026-05-21T00:00:00.000Z',
  updatedAt: '2026-05-21T00:00:00.000Z',
  stoppedAt: null,
  suspendedAt: null,
  errorMessage: null,
};

const projectRow = {
  id: 'project-123',
  userId: 'user-123',
  repository: 'octo/repo',
  installationId: 'install-123',
  repoProvider: 'github',
  githubRepoId: 123,
};

vi.mock('drizzle-orm/d1', () => ({
  drizzle: () => {
    let selectCount = 0;
    return {
      select: (fields?: Record<string, unknown>) => {
        if (fields && 'value' in fields) {
          return {
            from: () => ({
              where: () => ({
                get: () => Promise.resolve(undefined),
              }),
            }),
          };
        }

        if (fields && 'agentType' in fields) {
          return {
            from: () => ({
              where: (condition: Parameters<SQLiteSyncDialect['sqlToQuery']>[0]) => ({
                limit: () => {
                  const query = new SQLiteSyncDialect().sqlToQuery(condition);
                  expect(query.sql).toContain('"agent_profiles"."project_id" = ?');
                  const [id, projectId] = query.params;
                  return Promise.resolve(
                    testProfileRows.filter((row) => row.id === id && row.projectId === projectId)
                  );
                },
              }),
            }),
          };
        }

        if (fields && 'taskMode' in fields) {
          return {
            from: () => ({
              where: (condition: Parameters<SQLiteSyncDialect['sqlToQuery']>[0]) => ({
                limit: () => {
                  const query = new SQLiteSyncDialect().sqlToQuery(condition);
                  expect(query.sql).toContain('"tasks"."workspace_id" = ?');
                  expect(query.sql).toContain('"tasks"."chat_session_id" = ?');
                  expect(query.params).toEqual([
                    'workspace-123',
                    'project-123',
                    'user-123',
                    'chat-123',
                    'conversation',
                    'in_progress',
                  ]);
                  return Promise.resolve(testConversationTaskRow ? [testConversationTaskRow] : []);
                },
              }),
            }),
          };
        }

        selectCount += 1;
        return {
          from: () => ({
            where: () => {
              if (selectCount === 1) return { limit: () => Promise.resolve([testWorkspaceRow]) };
              if (selectCount === 2) return { limit: () => Promise.resolve([nodeRow]) };
              if (selectCount === 3 && testWorkspaceRow.projectId) {
                return { limit: () => Promise.resolve([projectRow]) };
              }
              if (selectCount === 3 || (selectCount === 4 && testWorkspaceRow.projectId)) {
                return Promise.resolve([]);
              }
              return { limit: () => Promise.resolve([agentSessionRow]) };
            },
          }),
        };
      },
      run: async (statement: Parameters<SQLiteSyncDialect['sqlToQuery']>[0]) => {
        const { params } = new SQLiteSyncDialect().sqlToQuery(statement);
        const [
          id,
          workspaceId,
          userId,
          label,
          agentType,
          agentProfileId,
          worktreePath,
          createdAt,
          updatedAt,
        ] = params;
        insertedAgentSession = {
          id,
          workspaceId,
          userId,
          status: 'running',
          label,
          agentType,
          agentProfileId,
          worktreePath,
          createdAt,
          updatedAt,
        };
        await insertAgentSessionMock(insertedAgentSession);
        return { meta: { changes: 1 } };
      },
      update: () => ({
        set: () => ({
          where: () => Promise.resolve(),
        }),
      }),
    };
  },
}));

async function createTestApp(): Promise<Hono> {
  const { agentSessionRoutes } = await import('../../../src/routes/workspaces/agent-sessions');
  const app = new Hono();
  app.route('/api/workspaces', agentSessionRoutes);
  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json(err.toJSON(), err.statusCode as 400 | 401 | 403 | 404 | 500);
    }
    return c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500);
  });
  return app;
}

describe('Amp project-chat MCP wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nodeAgentRequestMock.mockResolvedValue({ samToolsLocalAddress: true });
    testProfileRows = [];
    testConversationTaskRow = { id: 'task-123', taskMode: 'conversation' };
    insertedAgentSession = null;
    nodeRow.agentVersion = 'current-agent';
    nodeRow.dockerMode = null;
    nodeRow.dockerModeApplied = null;
    nodeRow.dockerModeProblem = null;
    nodeRow.runtime = 'vm';
    testWorkspaceRow = {
      id: 'workspace-123',
      userId: 'user-123',
      nodeId: 'node-123',
      projectId: 'project-123',
      chatSessionId: 'chat-123',
      status: 'running',
    };
  });

  it.each([
    { name: 'other-project profile', projectId: 'project-elsewhere', userId: 'other-user' },
    { name: 'another user personal profile', projectId: null, userId: 'other-user' },
    { name: 'the caller personal profile', projectId: null, userId: 'user-123' },
  ])('rejects $name before side effects', async ({ projectId, userId }) => {
    testProfileRows = [{ id: 'profile-123', projectId, userId, agentType: 'openai-codex' }];
    const app = await createTestApp();
    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentProfileId: 'profile-123' }),
      },
      { DATABASE: {}, KV: {}, BASE_DOMAIN: 'example.com' }
    );

    expect(res.status).toBe(404);
    expect(insertedAgentSession).toBeNull();
    expect(storeMcpTokenMock).not.toHaveBeenCalled();
    expect(createAgentSessionOnNodeMock).not.toHaveBeenCalled();
  });

  it('binds a project profile to a manual session and uses its agent type', async () => {
    testProfileRows = [
      {
        id: 'profile-123',
        projectId: 'project-123',
        userId: 'other-user',
        agentType: 'openai-codex',
      },
    ];
    const app = await createTestApp();
    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentProfileId: ' profile-123 ', agentType: ' openai-codex ' }),
      },
      { DATABASE: {}, KV: {}, BASE_DOMAIN: 'example.com' }
    );

    expect(res.status).toBe(201);
    expect(insertedAgentSession).toMatchObject({
      agentType: 'openai-codex',
      agentProfileId: 'profile-123',
    });
    expect(storeMcpTokenMock).toHaveBeenCalledWith(
      {},
      'mcp-token-123',
      expect.objectContaining({
        contextType: 'conversation',
        taskMode: 'conversation',
        projectId: 'project-123',
        workspaceId: 'workspace-123',
        chatSessionId: 'chat-123',
        agentSessionId: 'agent-session-123',
      }),
      expect.anything()
    );
    expect(createAgentSessionOnNodeMock).toHaveBeenCalledWith(
      'node-123',
      'workspace-123',
      'agent-session-123',
      null,
      expect.anything(),
      'user-123',
      'chat-123',
      'project-123',
      expect.any(Array),
      undefined,
      'conversation'
    );
  });

  it('rejects an unknown profile before creating or starting a session', async () => {
    const app = await createTestApp();
    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentProfileId: 'profile-from-other-project' }),
      },
      { DATABASE: {}, KV: {}, BASE_DOMAIN: 'example.com' }
    );

    expect(res.status).toBe(404);
    expect(insertedAgentSession).toBeNull();
    expect(storeMcpTokenMock).not.toHaveBeenCalled();
    expect(createAgentSessionOnNodeMock).not.toHaveBeenCalled();
  });

  it.each(['', '  '])(
    'rejects an empty profile ID %j before side effects',
    async (agentProfileId) => {
      const app = await createTestApp();
      const res = await app.request(
        '/api/workspaces/workspace-123/agent-sessions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentProfileId }),
        },
        { DATABASE: {}, KV: {}, BASE_DOMAIN: 'example.com' }
      );

      expect(res.status).toBe(400);
      expect(insertedAgentSession).toBeNull();
      expect(storeMcpTokenMock).not.toHaveBeenCalled();
      expect(createAgentSessionOnNodeMock).not.toHaveBeenCalled();
    }
  );

  it('rejects a profile for a non-project workspace before side effects', async () => {
    testWorkspaceRow = { ...testWorkspaceRow, projectId: null, chatSessionId: null };
    testProfileRows = [
      {
        id: 'profile-123',
        projectId: 'project-123',
        userId: 'user-123',
        agentType: 'openai-codex',
      },
    ];
    const app = await createTestApp();
    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentProfileId: 'profile-123' }),
      },
      { DATABASE: {}, KV: {}, BASE_DOMAIN: 'example.com' }
    );

    expect(res.status).toBe(400);
    expect(insertedAgentSession).toBeNull();
    expect(storeMcpTokenMock).not.toHaveBeenCalled();
    expect(createAgentSessionOnNodeMock).not.toHaveBeenCalled();
  });

  it('keeps no-profile blank agent type normalized to null', async () => {
    const app = await createTestApp();
    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentType: '  ' }),
      },
      { DATABASE: {}, KV: {}, BASE_DOMAIN: 'example.com' }
    );

    expect(res.status).toBe(201);
    expect(insertedAgentSession).toMatchObject({ agentType: null, agentProfileId: null });
  });

  it('does not enable conversation interactions from a chat ID without a matching task', async () => {
    testConversationTaskRow = null;
    const app = await createTestApp();
    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentType: 'openai-codex' }),
      },
      { DATABASE: {}, KV: {}, BASE_DOMAIN: 'example.com' }
    );

    expect(res.status).toBe(201);
    expect(createAgentSessionOnNodeMock.mock.lastCall?.at(-1)).toBeUndefined();
  });

  it('rejects an agent type that disagrees with the selected profile', async () => {
    testProfileRows = [
      {
        id: 'profile-123',
        projectId: 'project-123',
        userId: 'other-user',
        agentType: 'openai-codex',
      },
    ];
    const app = await createTestApp();
    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentProfileId: 'profile-123', agentType: 'claude-code' }),
      },
      { DATABASE: {}, KV: {}, BASE_DOMAIN: 'example.com' }
    );

    expect(res.status).toBe(400);
    expect(insertedAgentSession).toBeNull();
    expect(createAgentSessionOnNodeMock).not.toHaveBeenCalled();
  });

  it('mints a scoped MCP token and sends MCP config during direct agent-session creation', async () => {
    const app = await createTestApp();

    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Amp', agentType: 'amp' }),
      },
      {
        DATABASE: {},
        KV: {},
        BASE_DOMAIN: 'example.com',
      }
    );

    expect(res.status).toBe(201);
    expect(storeMcpTokenMock).toHaveBeenCalledWith(
      {},
      'mcp-token-123',
      expect.objectContaining({
        taskId: '',
        projectId: 'project-123',
        userId: 'user-123',
        workspaceId: 'workspace-123',
        chatSessionId: 'chat-123',
        agentSessionId: 'agent-session-123',
      }),
      expect.objectContaining({ BASE_DOMAIN: 'example.com' })
    );
    expect(createAgentSessionOnNodeMock).toHaveBeenCalledWith(
      'node-123',
      'workspace-123',
      'agent-session-123',
      'Amp',
      expect.objectContaining({ BASE_DOMAIN: 'example.com' }),
      'user-123',
      'chat-123',
      'project-123',
      [
        {
          url: 'https://api.example.com/mcp',
          token: 'mcp-token-123',
          name: 'sam-mcp',
        },
      ],
      undefined,
      'conversation'
    );
    expect(revokeMcpTokenMock).not.toHaveBeenCalled();
  });

  describe('SAM tools entry per runtime', () => {
    let settings: ReturnType<typeof createAdminSettingsEnv>;
    let containers: ReturnType<typeof createSamToolsContainers>;

    beforeEach(() => {
      settings = createAdminSettingsEnv({ BASE_DOMAIN: 'example.com' });
      invalidateAdminSettings(settings.env);
      containers = createSamToolsContainers('example.com');
      getVmAgentContainerMock.mockImplementation((_env: unknown, nodeId: string) =>
        containers.of(nodeId)
      );
    });
    afterEach(() => settings.sqlite.close());

    async function createSession(): Promise<Response> {
      const app = await createTestApp();
      return app.request(
        '/api/workspaces/workspace-123/agent-sessions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: 'Amp', agentType: 'amp' }),
        },
        settings.env
      );
    }
    const sentEntries = () => createAgentSessionOnNodeMock.mock.lastCall?.at(8);
    const directEntry = {
      url: 'https://api.example.com/mcp',
      token: 'mcp-token-123',
      name: 'sam-mcp',
    };
    const internalEntry = {
      url: 'http://sam-tools.internal/s/agent-session-123/mcp',
      token: 'sam-slot-stand-in.internal',
      name: 'sam-mcp',
    };

    it('Instant: records the token outside the container first and delivers only the address', async () => {
      nodeRow.runtime = 'cf-container';
      const res = await createSession();

      expect(res.status).toBe(201);
      const { recordSamToolsAuth } = containers.of('node-123');
      expect(recordSamToolsAuth).toHaveBeenCalledWith('agent-session-123', 'mcp-token-123');
      expect(recordSamToolsAuth.mock.invocationCallOrder[0]).toBeLessThan(
        createAgentSessionOnNodeMock.mock.invocationCallOrder[0]!
      );
      expect(sentEntries()).toEqual([internalEntry]);
      expect(JSON.stringify(createAgentSessionOnNodeMock.mock.lastCall)).not.toContain(
        'mcp-token-123'
      );
      expect(nodeAgentRequestMock).toHaveBeenCalledExactlyOnceWith(
        'node-123',
        settings.env,
        '/workspaces/workspace-123/agent-capabilities',
        expect.objectContaining({ userId: 'user-123', workspaceId: 'workspace-123' })
      );
    });

    it('Instant: the added session’s first call is answered with its own token', async () => {
      nodeRow.runtime = 'cf-container';
      expect((await createSession()).status).toBe(201);

      expect((await containers.callFrom('node-123', internalEntry.url)).status).toBe(200);
      const [forwarded] = containers.loopback.mock.calls[0]!;
      expect(forwarded.headers.get('authorization')).toBe('Bearer mcp-token-123');
    });

    it('Instant: what the container’s own Durable Object holds decides before the container', async () => {
      nodeRow.runtime = 'cf-container';
      nodeAgentRequestMock.mockResolvedValue({});
      await containers.of('node-123').recordSamToolsAuth('first-session', 'first-token');

      expect((await createSession()).status).toBe(201);
      expect(sentEntries()).toEqual([internalEntry]);
      expect(nodeAgentRequestMock).not.toHaveBeenCalled();
    });

    it('Instant: an agent without the capability keeps the direct entry', async () => {
      nodeRow.runtime = 'cf-container';
      nodeAgentRequestMock.mockResolvedValue({});

      expect((await createSession()).status).toBe(201);
      expect(sentEntries()).toEqual([directEntry]);
    });

    it('Instant: starts nothing when the token cannot be recorded', async () => {
      nodeRow.runtime = 'cf-container';
      containers
        .of('node-123')
        .recordSamToolsAuth.mockRejectedValueOnce(new Error('object unavailable'));
      const res = await createSession();

      expect(res.status).toBe(500);
      expect(createAgentSessionOnNodeMock).not.toHaveBeenCalled();
      expect(revokeMcpTokenMock).toHaveBeenCalledWith(settings.env.KV, 'mcp-token-123');
    });

    it('Instant with the setting off keeps the direct entry', async () => {
      nodeRow.runtime = 'cf-container';
      await updateAdminSettings(settings.env, {
        changes: [{ name: 'chat.instantSamToolsLocalAddressEnabled', value: false }],
        actorUserId: 'admin',
      });
      const res = await createSession();

      expect(res.status).toBe(201);
      expect(containers.of('node-123').recordSamToolsAuth).not.toHaveBeenCalled();
      expect(sentEntries()).toEqual([directEntry]);
    });

    it('VM: is never asked and keeps the direct entry', async () => {
      const res = await createSession();

      expect(res.status).toBe(201);
      expect(nodeAgentRequestMock).not.toHaveBeenCalled();
      expect(getVmAgentContainerMock).not.toHaveBeenCalled();
      expect(sentEntries()).toEqual([directEntry]);
    });
  });

  it('refuses a direct new session on an incompatible existing VM before minting a token', async () => {
    nodeRow.agentVersion = 'old-agent';
    const app = await createTestApp();
    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Amp', agentType: 'amp' }),
      },
      {
        DATABASE: {},
        KV: {},
        BASE_DOMAIN: 'example.com',
        VM_AGENT_REQUIRED_VERSION: 'current-agent',
      }
    );

    expect(res.status).toBe(409);
    expect(storeMcpTokenMock).not.toHaveBeenCalled();
    expect(createAgentSessionOnNodeMock).not.toHaveBeenCalled();
    expect(insertAgentSessionMock).not.toHaveBeenCalled();
  });

  it('revokes MCP token when createAgentSessionOnNode fails', async () => {
    createAgentSessionOnNodeMock.mockRejectedValueOnce(new Error('VM agent unreachable'));

    const app = await createTestApp();
    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Amp', agentType: 'amp' }),
      },
      {
        DATABASE: {},
        KV: {},
        BASE_DOMAIN: 'example.com',
      }
    );

    expect(res.status).toBe(500);
    expect(storeMcpTokenMock).toHaveBeenCalledTimes(1);
    expect(revokeMcpTokenMock).toHaveBeenCalledWith({}, 'mcp-token-123');
  });

  it('skips MCP token minting when workspace has no projectId', async () => {
    testWorkspaceRow = {
      id: 'workspace-123',
      userId: 'user-123',
      nodeId: 'node-123',
      projectId: null,
      chatSessionId: null,
      status: 'running',
    };

    const app = await createTestApp();
    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Amp', agentType: 'amp' }),
      },
      {
        DATABASE: {},
        KV: {},
        BASE_DOMAIN: 'example.com',
      }
    );

    expect(res.status).toBe(201);
    expect(storeMcpTokenMock).not.toHaveBeenCalled();
    expect(createAgentSessionOnNodeMock).toHaveBeenCalledWith(
      'node-123',
      'workspace-123',
      'agent-session-123',
      'Amp',
      expect.anything(),
      'user-123',
      null,
      null,
      undefined,
      undefined,
      undefined
    );
  });

  it('blocks before direct agent-session provisioning when GitHub owner access is revoked', async () => {
    vi.mocked(projectHelpers.requireRepositoryOwnerAccess).mockRejectedValueOnce(
      new AppError(
        403,
        'Repository access is no longer available',
        'GITHUB_REPOSITORY_ACCESS_DENIED'
      )
    );

    const app = await createTestApp();
    const res = await app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Amp', agentType: 'amp' }),
      },
      {
        DATABASE: {},
        KV: {},
        BASE_DOMAIN: 'example.com',
      }
    );

    expect(res.status).toBe(403);
    expect(projectHelpers.requireRepositoryOwnerAccess).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ id: 'project-123', repository: 'octo/repo' }),
      'user-123',
      'workspace-agent-session'
    );
    expect(storeMcpTokenMock).not.toHaveBeenCalled();
    expect(createAgentSessionOnNodeMock).not.toHaveBeenCalled();
  });
});

describe('manual agent session on a node that has not confirmed its Docker mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testProfileRows = [];
    testConversationTaskRow = { id: 'task-123', taskMode: 'conversation' };
    insertedAgentSession = null;
    nodeRow.agentVersion = 'current-agent';
    nodeRow.dockerMode = 'rootless';
    nodeRow.dockerModeApplied = null;
    nodeRow.dockerModeProblem = null;
    testWorkspaceRow = {
      id: 'workspace-123',
      userId: 'user-123',
      nodeId: 'node-123',
      projectId: 'project-123',
      chatSessionId: 'chat-123',
      status: 'running',
    };
  });

  async function createSession(): Promise<Response> {
    const app = await createTestApp();
    return app.request(
      '/api/workspaces/workspace-123/agent-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Amp', agentType: 'amp' }),
      },
      { DATABASE: {}, KV: {}, BASE_DOMAIN: 'example.com' }
    );
  }

  it.each([
    { name: 'no report yet', applied: null, problem: null },
    { name: 'a reported problem', applied: 'rootless', problem: 'metadata rule missing' },
    { name: 'the root daemon reported', applied: 'root', problem: null },
  ])('refuses with 409 before any side effect: $name', async ({ applied, problem }) => {
    nodeRow.dockerModeApplied = applied;
    nodeRow.dockerModeProblem = problem;

    const res = await createSession();

    expect(res.status).toBe(409);
    expect(insertedAgentSession).toBeNull();
    expect(storeMcpTokenMock).not.toHaveBeenCalled();
    expect(createAgentSessionOnNodeMock).not.toHaveBeenCalled();
  });

  it('creates the session once the node reports the mode it was created for', async () => {
    nodeRow.dockerModeApplied = 'rootless';

    const res = await createSession();

    expect(res.status).toBe(201);
    expect(createAgentSessionOnNodeMock).toHaveBeenCalledTimes(1);
  });
});
