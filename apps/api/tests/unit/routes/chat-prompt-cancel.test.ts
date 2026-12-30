import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { takeRejectedBeforeEffects } from '../../../src/lib/operation-effect-boundary';
import { AppError } from '../../../src/middleware/error';
import { chatRoutes } from '../../../src/routes/chat';
import { answerAttention } from '../../../src/routes/chat-attention';
import * as projectDataService from '../../../src/services/project-data';
import { sessionAccessFromGetSession } from '../../helpers/session-access-mock';

const mocks = vi.hoisted(() => ({
  drizzle: vi.fn(),
  requireProjectAccess: vi.fn(),
  requireProjectCapability: vi.fn(),
  sendPromptToAgentOnNode: vi.fn(),
  cancelAgentSessionOnNode: vi.fn(),
  getCfContainerWakeTimeoutMs: vi.fn(() => 120_000),
  enrichMessageWithMentions: vi.fn(),
  parseOptionalBody: vi.fn(),
  cancelScheduledSessionSleep: vi.fn(),
  answerInteraction: vi.fn(),
  deliverAcpInteractionAnswer: vi.fn(),
  getInteractionDetail: vi.fn(),
  recordInteractionDelivery: vi.fn(),
  resolveAcpInteractionDeliveryTarget: vi.fn(),
  snapshotInteractions: vi.fn(),
}));

// These answer routes test questions still held as attention markers (asked before inbox slice G);
// an asks-era question is covered on SQLite in `tests/unit/services/inbox/question-asks.test.ts`.
vi.mock('../../../src/services/inbox/question-asks', async (original) => ({
  ...(await original<typeof import('../../../src/services/inbox/question-asks')>()),
  loadQuestionAsk: vi.fn(async () => null),
}));
vi.mock('drizzle-orm/d1', () => ({
  drizzle: mocks.drizzle,
}));

vi.mock('@simple-agent-manager/shared', async (importActual) => {
  const actual = await importActual<typeof import('@simple-agent-manager/shared')>();
  return {
    ...actual,
    isTaskExecutionStep: () => true,
  };
});

vi.mock('../../../src/middleware/auth', () => ({
  requireAuth: () => vi.fn((_c: unknown, next: () => Promise<void>) => next()),
  requireApproved: () => vi.fn((_c: unknown, next: () => Promise<void>) => next()),
  getUserId: () => 'user-1',
  getAuth: () => ({
    user: {
      id: 'user-1',
      email: 'user@example.com',
      name: null,
      avatarUrl: null,
      role: 'user',
      status: 'active',
    },
    session: {
      id: 'session-1',
      expiresAt: new Date('2030-01-01T00:00:00Z'),
    },
  }),
}));

vi.mock('../../../src/middleware/project-auth', () => ({
  requireProjectAccess: mocks.requireProjectAccess,
  requireProjectCapability: mocks.requireProjectCapability,
  hasProjectCapability: vi.fn(async () => true),
}));

vi.mock('../../../src/services/project-data', () => ({
  listSessions: vi.fn(),
  createSession: vi.fn(),
  forwardWebSocket: vi.fn(),
  getSession: vi.fn(),
  getSessionAccess: vi.fn(),
  getSessionWithAccessGrants: vi.fn(),
  recordActivityEvent: vi.fn(),
  getMessages: vi.fn(),
  resetIdleCleanup: vi.fn(),
  prepareAttentionAnswer: vi.fn(),
  completeAttentionAnswer: vi.fn(),
  releaseAttentionAnswer: vi.fn(),
  listAcpSessions: vi.fn(),
  stopSession: vi.fn(),
  acceptPromptDelivery: vi.fn(),
  getDurableExecutionSnapshot: vi.fn(),
  recordSessionTurnEnd: vi.fn(),
}));

vi.mock('../../../src/services/observability', () => ({
  persistError: vi.fn(async () => undefined),
}));

vi.mock('../../../src/schemas', () => ({
  CreateChatSessionSchema: {},
  LinkTaskToChatSchema: {},
  ResolveAttentionAnswerSchema: {},
  SendChatMessageSchema: {},
  parseOptionalBody: mocks.parseOptionalBody,
}));

vi.mock('../../../src/services/node-agent', () => ({
  sendPromptToAgentOnNode: mocks.sendPromptToAgentOnNode,
  cancelAgentSessionOnNode: mocks.cancelAgentSessionOnNode,
  getCfContainerWakeTimeoutMs: mocks.getCfContainerWakeTimeoutMs,
}));

vi.mock('../../../src/services/mention-enrichment', () => ({
  enrichMessageWithMentions: mocks.enrichMessageWithMentions,
}));

vi.mock('../../../src/services/session-snapshots', () => ({
  cancelScheduledSessionSleep: (...args: unknown[]) => mocks.cancelScheduledSessionSleep(...args),
}));

vi.mock('../../../src/services/acp-interaction-store', () => ({
  answerInteraction: mocks.answerInteraction,
  getInteractionDetail: mocks.getInteractionDetail,
  recordInteractionDelivery: mocks.recordInteractionDelivery,
  snapshotInteractions: mocks.snapshotInteractions,
}));

vi.mock('../../../src/services/acp-interaction-delivery', () => ({
  deliverAcpInteractionAnswer: mocks.deliverAcpInteractionAnswer,
  resolveAcpInteractionDeliveryTarget: mocks.resolveAcpInteractionDeliveryTarget,
}));

/** Helper to build a drizzle mock that returns workspace + agent session rows. */
function setupDrizzle(opts: {
  workspace?: {
    id: string;
    nodeId: string | null;
    nodeStatus: string | null;
    nodeRuntime?: string | null;
    userId?: string;
    projectId?: string | null;
  } | null;
  agentSession?: { id: string } | null;
}) {
  // Default the workspace owner to the authenticated caller so the
  // defence-in-depth ownership assertion passes for positive cases.
  const workspaceRow = opts.workspace
    ? { userId: 'user-1', projectId: 'proj-1', nodeRuntime: 'vm', ...opts.workspace }
    : null;
  let callCount = 0;
  const selectMock = vi.fn().mockImplementation(() => {
    callCount++;
    const currentCall = callCount;
    return {
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi
              .fn()
              .mockResolvedValue(currentCall === 1 ? (workspaceRow ? [workspaceRow] : []) : []),
          }),
        }),
        where: vi.fn().mockReturnValue({
          limit: vi
            .fn()
            .mockResolvedValue(
              currentCall === 2 ? (opts.agentSession ? [opts.agentSession] : []) : []
            ),
        }),
      }),
    };
  });
  mocks.drizzle.mockReturnValue({ select: selectMock });
}

let app: Hono<{ Bindings: Env }>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireProjectAccess.mockResolvedValue({ id: 'proj-1', userId: 'user-1' });
  mocks.parseOptionalBody.mockResolvedValue({ content: 'hello agent' });
  mocks.enrichMessageWithMentions.mockResolvedValue({ enrichedMessage: 'hello agent' });
  mocks.cancelScheduledSessionSleep.mockResolvedValue(undefined);
  vi.mocked(projectDataService.getSession).mockResolvedValue({
    id: 'chat-1',
    createdByUserId: 'user-1',
    status: 'active',
  });
  vi.mocked(projectDataService.getSessionAccess).mockImplementation(
    sessionAccessFromGetSession(projectDataService.getSession as never)
  );
  mocks.snapshotInteractions.mockResolvedValue({
    pending: [
      {
        interactionId: '11111111-1111-4111-8111-111111111111',
        kind: 'permission',
        state: 'pending',
        createdAt: 1,
        deadlineAt: 2,
        safeSummary: { toolCallId: 'tool-1' },
      },
    ],
    settled: [],
    cursor: null,
  });
  mocks.getInteractionDetail.mockResolvedValue({
    interactionId: '11111111-1111-4111-8111-111111111111',
    kind: 'permission',
    state: 'pending',
    detail: { permissionName: 'SECRET_CANARY_PERMISSION' },
  });
  mocks.answerInteraction.mockResolvedValue({
    status: 'answered',
    summary: { state: 'answered' },
    delivery: { generation: '22222222-2222-4222-8222-222222222222', runtimeIdentity: 'runtime-1' },
  });
  mocks.resolveAcpInteractionDeliveryTarget.mockResolvedValue({
    status: 'interrupted',
    reason: 'no runtime',
  });
  mocks.deliverAcpInteractionAnswer.mockResolvedValue({
    outcome: 'confirmed',
    runtimeStatus: 'consumed',
  });
  mocks.recordInteractionDelivery.mockResolvedValue(undefined);

  app = new Hono<{ Bindings: Env }>();
  app.onError((err, c) => {
    const appError = err as { statusCode?: number; error?: string; message?: string };
    if (typeof appError.statusCode === 'number' && typeof appError.error === 'string') {
      return c.json({ error: appError.error, message: appError.message }, appError.statusCode);
    }
    return c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500);
  });
  app.route('/api/projects/:projectId/sessions', chatRoutes);
});

describe('GET /sessions', () => {
  function setupUserLookup() {
    mocks.drizzle.mockReturnValue({
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            {
              id: 'user-1',
              name: 'Alice',
              email: 'alice@example.com',
              image: null,
              avatarUrl: null,
            },
            { id: 'user-2', name: 'Bob', email: 'bob@example.com', image: null, avatarUrl: null },
          ]),
        }),
      }),
    });
  }

  it('returns all member-visible sessions with creator metadata by default', async () => {
    setupUserLookup();
    vi.mocked(projectDataService.listSessions).mockResolvedValue({
      sessions: [
        { id: 'chat-1', createdByUserId: 'user-1', status: 'active' },
        { id: 'chat-2', createdByUserId: 'user-2', status: 'active' },
      ],
      total: 2,
    });

    const response = await app.request('/api/projects/proj-1/sessions', { method: 'GET' }, {
      DATABASE: {} as D1Database,
    } as Env);

    expect(response.status).toBe(200);
    expect(projectDataService.listSessions).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      null,
      20,
      0,
      null,
      null
    );
    const body = await response.json();
    expect(body.sessions).toMatchObject([
      { id: 'chat-1', createdByUserId: 'user-1', isMine: true, createdBy: { name: 'Alice' } },
      { id: 'chat-2', createdByUserId: 'user-2', isMine: false, createdBy: { name: 'Bob' } },
    ]);
  });

  it('filters to the current creator for scope=my', async () => {
    setupUserLookup();
    vi.mocked(projectDataService.listSessions).mockResolvedValue({
      sessions: [{ id: 'chat-1', createdByUserId: 'user-1', status: 'active' }],
      total: 1,
    });

    const response = await app.request(
      '/api/projects/proj-1/sessions?scope=my',
      { method: 'GET' },
      { DATABASE: {} as D1Database } as Env
    );

    expect(response.status).toBe(200);
    expect(projectDataService.listSessions).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      null,
      20,
      0,
      null,
      'user-1'
    );
  });
});

describe('POST /sessions/:sessionId/prompt', () => {
  function postPrompt(envOverrides: Partial<Env> = {}) {
    return app.request(
      '/api/projects/proj-1/sessions/chat-1/prompt',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'hello agent' }),
      },
      {
        DATABASE: {} as D1Database,
        DURABLE_PROMPT_DELIVERY_ENABLED: 'false',
        ...envOverrides,
      } as Env
    );
  }

  it('forwards a prompt to the running agent session', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });
    mocks.sendPromptToAgentOnNode.mockResolvedValue({ ok: true });

    const response = await postPrompt();

    expect(response.status).toBe(200);
    expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledWith(
      'node-1',
      'ws-1',
      'agent-sess-1',
      'hello agent',
      expect.anything(),
      'user-1',
      undefined,
      undefined
    );
  });

  it('durably accepts a prompt before runtime resolution when the feature is enabled', async () => {
    vi.mocked(projectDataService.acceptPromptDelivery).mockResolvedValue({
      message: { id: 'delivery-1' },
      transcriptMessageId: 'delivery-1',
    } as Awaited<ReturnType<typeof projectDataService.acceptPromptDelivery>>);

    const response = await postPrompt({ DURABLE_PROMPT_DELIVERY_ENABLED: 'true' });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      accepted: true,
      status: 'queued',
      deliveryIntent: 'queue',
      deliveryId: 'delivery-1',
      messageId: 'delivery-1',
    });
    expect(projectDataService.acceptPromptDelivery).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      expect.objectContaining({
        targetSessionId: 'chat-1',
        displayContent: 'hello agent',
        sourceKind: 'user_followup',
        deliveryIntent: 'queue',
      })
    );
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
    expect(mocks.drizzle).toHaveBeenCalledTimes(2);
  });

  it('uses the extended wake budget for a sleeping session', async () => {
    setupDrizzle({
      workspace: {
        id: 'ws-1',
        nodeId: 'node-1',
        nodeStatus: 'sleeping',
        nodeRuntime: 'cf-container',
      },
      agentSession: { id: 'agent-sess-1' },
    });
    mocks.sendPromptToAgentOnNode.mockResolvedValue({ ok: true });

    const response = await postPrompt();

    expect(response.status).toBe(200);
    expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledWith(
      'node-1',
      'ws-1',
      'agent-sess-1',
      'hello agent',
      expect.anything(),
      'user-1',
      undefined,
      { requestTimeoutMs: 120_000 }
    );
  });

  it.each(['recovery', 'error'])(
    'routes cf-container %s state to bounded recovery',
    async (nodeStatus) => {
      setupDrizzle({
        workspace: {
          id: 'ws-1',
          nodeId: 'node-1',
          nodeStatus,
          nodeRuntime: 'cf-container',
        },
        agentSession: { id: 'agent-sess-1' },
      });
      mocks.sendPromptToAgentOnNode.mockResolvedValue({ ok: true });

      const response = await postPrompt();

      expect(response.status).toBe(200);
      expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledWith(
        'node-1',
        'ws-1',
        'agent-sess-1',
        'hello agent',
        expect.anything(),
        'user-1',
        undefined,
        { requestTimeoutMs: 120_000 }
      );
    }
  );

  it('returns the stable sanitized interruption error without replaying', async () => {
    setupDrizzle({
      workspace: {
        id: 'ws-1',
        nodeId: 'node-1',
        nodeStatus: 'running',
        nodeRuntime: 'cf-container',
      },
      agentSession: { id: 'agent-sess-1' },
    });
    mocks.sendPromptToAgentOnNode.mockRejectedValue(
      new AppError(
        409,
        'RUNTIME_REQUEST_INTERRUPTED',
        'Your message is saved, but it was not replayed automatically.'
      )
    );

    const response = await postPrompt();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'RUNTIME_REQUEST_INTERRUPTED',
      message: 'Your message is saved, but it was not replayed automatically.',
    });
  });

  it('returns 404 when no active workspace is found', async () => {
    setupDrizzle({ workspace: null, agentSession: null });

    const response = await postPrompt();

    expect(response.status).toBe(404);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('returns 409 when node is not running', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'destroyed' },
      agentSession: null,
    });

    const response = await postPrompt();

    expect(response.status).toBe(409);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('returns 404 when the workspace has no node (nodeId null)', async () => {
    // A workspace whose node was destroyed (FK set null) resolves but has no
    // node to drive — the handler must 404, not contact any agent.
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: null, nodeStatus: null },
      agentSession: { id: 'agent-sess-1' },
    });

    const response = await postPrompt();

    expect(response.status).toBe(404);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('returns 400 when the prompt content is empty', async () => {
    mocks.parseOptionalBody.mockResolvedValue({ content: '' });
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });

    const response = await postPrompt();

    expect(response.status).toBe(400);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('blocks a non-creator member before contacting the VM agent', async () => {
    vi.mocked(projectDataService.getSession).mockResolvedValue({
      id: 'chat-1',
      createdByUserId: 'other-user',
      status: 'active',
    });
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });

    const response = await postPrompt();

    expect(response.status).toBe(403);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('returns 404 when no running agent session is found', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: null,
    });

    const response = await postPrompt();

    expect(response.status).toBe(404);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('rejects a workspace row owned by another user (404, no prompt sent)', async () => {
    // Defence-in-depth: a mismatched owner row must be rejected and the VM
    // agent must never be contacted.
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running', userId: 'attacker' },
      agentSession: { id: 'agent-sess-1' },
    });

    const response = await postPrompt();

    expect(response.status).toBe(404);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('does not let an admin member prompt the project owner session', async () => {
    // Project membership grants visibility/write capability, but message
    // submission still resolves the live workspace by the active creator user.
    setupDrizzle({
      workspace: { id: 'ws-owner', nodeId: 'node-1', nodeStatus: 'running', userId: 'owner-user' },
      agentSession: { id: 'agent-sess-owner' },
    });

    const response = await postPrompt();

    expect(mocks.requireProjectCapability).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      'user-1',
      'task:write'
    );
    expect(response.status).toBe(404);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('rejects a workspace row belonging to another project (404, no prompt sent)', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running', projectId: 'other-proj' },
      agentSession: { id: 'agent-sess-1' },
    });

    const response = await postPrompt();

    expect(response.status).toBe(404);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });
});

describe('POST /sessions/:sessionId/attention/:markerId/resolve', () => {
  function postAnswer() {
    return app.request(
      '/api/projects/proj-1/sessions/chat-1/attention/marker-1/resolve',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: 'Approve' }),
      },
      { DATABASE: {} as D1Database } as Env
    );
  }

  beforeEach(() => {
    mocks.parseOptionalBody.mockResolvedValue({ answer: 'Approve' });
    vi.mocked(projectDataService.prepareAttentionAnswer).mockResolvedValue({ status: 'ready' });
    vi.mocked(projectDataService.completeAttentionAnswer).mockResolvedValue(1);
    vi.mocked(projectDataService.releaseAttentionAnswer).mockResolvedValue(1);
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });
    mocks.enrichMessageWithMentions.mockResolvedValue({ enrichedMessage: 'Approve' });
    mocks.sendPromptToAgentOnNode.mockResolvedValue({ ok: true });
  });

  it.each([
    { status: 'invalid_option', options: ['Reject'] },
    { status: 'unsupported_source', source: 'acp_interaction' },
    { status: 'not_found' },
  ] as const)(
    'marks definitive $status rejection safe for Connector receipt retry',
    async (result) => {
      vi.mocked(projectDataService.prepareAttentionAnswer).mockResolvedValue(
        result as Awaited<ReturnType<typeof projectDataService.prepareAttentionAnswer>>
      );
      const error = await answerAttention(
        { DATABASE: {} } as Env,
        'user-1',
        'proj-1',
        'chat-1',
        'marker-1',
        'Approve'
      ).catch((cause: unknown) => cause);
      expect(takeRejectedBeforeEffects(error)).toBe(true);
      expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
    }
  );

  it('marks released preparation failures but never uncertain dispatch failures retryable', async () => {
    const env = { DATABASE: {} } as Env;
    const preparationError = new Error('lookup unavailable');
    mocks.enrichMessageWithMentions.mockRejectedValueOnce(preparationError);
    await expect(
      answerAttention(env, 'user-1', 'proj-1', 'chat-1', 'marker-1', 'Approve')
    ).rejects.toBe(preparationError);
    expect(projectDataService.releaseAttentionAnswer).toHaveBeenCalledOnce();
    expect(takeRejectedBeforeEffects(preparationError)).toBe(true);
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });
    const dispatchError = new AppError(409, 'UNKNOWN', 'dispatch may have succeeded');
    mocks.sendPromptToAgentOnNode.mockRejectedValueOnce(dispatchError);
    await expect(
      answerAttention(env, 'user-1', 'proj-1', 'chat-1', 'marker-1', 'Approve')
    ).rejects.toBe(dispatchError);
    expect(takeRejectedBeforeEffects(dispatchError)).toBe(false);
    expect(projectDataService.releaseAttentionAnswer).toHaveBeenCalledOnce();
  });

  it.each([
    ['its turn could not be saved', 409, { status: 'not_ready', reason: 'turn_not_saved' }],
    ['another prompt holds the agent', 409, { status: 'busy' }],
    ['the chat has no session host yet', 404, { error: 'no active agent session found' }],
  ])(
    'releases the answer for a retry when the agent refused it before running it (%s)',
    async (_name, status, refusal) => {
      // The VM agent's own 409 and its missing-host 404 on the unversioned prompt path come before
      // it dispatches anything (handleSendPrompt), so the answer did not run.
      const { NodeAgentHttpError } = await vi.importActual<
        typeof import('../../../src/services/node-agent')
      >('../../../src/services/node-agent');
      const refused = new NodeAgentHttpError(status, JSON.stringify(refusal));
      mocks.sendPromptToAgentOnNode.mockRejectedValueOnce(refused);
      await expect(
        answerAttention(
          { DATABASE: {} } as Env,
          'user-1',
          'proj-1',
          'chat-1',
          'marker-1',
          'Approve'
        )
      ).rejects.toBe(refused);
      expect(projectDataService.releaseAttentionAnswer).toHaveBeenCalledOnce();
      expect(projectDataService.completeAttentionAnswer).not.toHaveBeenCalled();
      expect(takeRejectedBeforeEffects(refused)).toBe(true);
    }
  );

  it.each([
    ['the agent failed after taking it', 500, { error: 'internal error' }],
    ['the gateway lost the answer', 502, { error: 'bad gateway' }],
    ['some other route was not found', 404, { error: 'workspace not found' }],
  ])(
    'keeps the answer claimed when the agent may have run it (%s)',
    async (_name, status, body) => {
      const { NodeAgentHttpError } = await vi.importActual<
        typeof import('../../../src/services/node-agent')
      >('../../../src/services/node-agent');
      const uncertain = new NodeAgentHttpError(status, JSON.stringify(body));
      mocks.sendPromptToAgentOnNode.mockRejectedValueOnce(uncertain);
      await expect(
        answerAttention(
          { DATABASE: {} } as Env,
          'user-1',
          'proj-1',
          'chat-1',
          'marker-1',
          'Approve'
        )
      ).rejects.toBe(uncertain);
      expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledOnce();
      expect(projectDataService.releaseAttentionAnswer).not.toHaveBeenCalled();
      expect(projectDataService.completeAttentionAnswer).not.toHaveBeenCalled();
      expect(takeRejectedBeforeEffects(uncertain)).toBe(false);
    }
  );

  it('forwards an allowed answer before finalizing the marker', async () => {
    const response = await postAnswer();

    expect(response.status).toBe(200);
    // As a person: this also closes SAM's question about going to sleep.
    expect(mocks.cancelScheduledSessionSleep.mock.calls).toEqual([[expect.anything(), 'chat-1']]);
    expect(projectDataService.prepareAttentionAnswer).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      'chat-1',
      'marker-1',
      'Approve'
    );
    expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledWith(
      'node-1',
      'ws-1',
      'agent-sess-1',
      'Approve',
      expect.anything(),
      'user-1',
      'marker-1',
      undefined
    );
    expect(projectDataService.completeAttentionAnswer).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      'chat-1',
      'marker-1',
      'Approve'
    );
    await expect(response.json()).resolves.toEqual({
      resolved: true,
      alreadyResolved: false,
      answer: 'Approve',
    });
  });

  it('records who woke the agent when a teammate with shared access answers', async () => {
    // The live agent runs as the owner, so its workspace is the owner's.
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running', userId: 'owner-1' },
      agentSession: { id: 'agent-sess-1' },
    });
    vi.mocked(projectDataService.getSessionAccess).mockResolvedValue({
      session: { id: 'chat-1', createdByUserId: 'owner-1', status: 'active' },
      access: {
        found: true,
        ownerUserId: 'owner-1',
        sessionStatus: 'active',
        role: 'grantee',
        grant: {
          id: 'grant-1',
          sessionId: 'chat-1',
          granteeUserId: 'user-1',
          grantedByUserId: 'owner-1',
          parentGrantId: null,
          createdAt: 1,
        },
      },
    } as never);

    const response = await postAnswer();

    expect(response.status).toBe(200);
    expect(mocks.sendPromptToAgentOnNode).toHaveBeenCalledOnce();
    expect(projectDataService.recordActivityEvent).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      'session.shared_answer',
      'user',
      'user-1',
      null,
      'chat-1',
      null,
      expect.objectContaining({
        markerId: 'marker-1',
        grantId: 'grant-1',
        wake: expect.objectContaining({
          trigger: 'attention_answer',
          triggeredByUserId: 'user-1',
          onBehalfOfUserId: 'owner-1',
          actorRole: 'grantee',
          teammateInput: true,
          grantId: 'grant-1',
        }),
      })
    );
  });

  it('rejects an answer outside the stored options without contacting the agent', async () => {
    vi.mocked(projectDataService.prepareAttentionAnswer).mockResolvedValue({
      status: 'invalid_option',
      options: ['Approve', 'Reject'],
    });

    const response = await postAnswer();

    expect(response.status).toBe(400);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
    expect(projectDataService.completeAttentionAnswer).not.toHaveBeenCalled();
  });

  it('rejects ACP projection markers without forwarding them as chat prompts', async () => {
    vi.mocked(projectDataService.prepareAttentionAnswer).mockResolvedValue({
      status: 'unsupported_source',
      source: 'acp_interaction',
    });

    const response = await postAnswer();

    expect(response.status).toBe(400);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
    expect(projectDataService.completeAttentionAnswer).not.toHaveBeenCalled();
  });

  it('preserves the claim when delivery to the agent has an ambiguous generic failure', async () => {
    mocks.sendPromptToAgentOnNode.mockRejectedValue(new Error('runtime unavailable'));

    const response = await postAnswer();

    expect(response.status).toBe(500);
    expect(projectDataService.completeAttentionAnswer).not.toHaveBeenCalled();
    expect(projectDataService.releaseAttentionAnswer).not.toHaveBeenCalled();
  });

  it('keeps the answer claimed when an interrupted runtime has an unknown delivery outcome', async () => {
    mocks.sendPromptToAgentOnNode.mockRejectedValue(
      new AppError(
        409,
        'RUNTIME_REQUEST_INTERRUPTED',
        'The prompt outcome is unknown and must not be replayed automatically.'
      )
    );

    const response = await postAnswer();

    expect(response.status).toBe(409);
    expect(projectDataService.completeAttentionAnswer).not.toHaveBeenCalled();
    expect(projectDataService.releaseAttentionAnswer).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      error: 'RUNTIME_REQUEST_INTERRUPTED',
    });
  });

  it('releases the claim when preparation fails before any prompt dispatch', async () => {
    mocks.enrichMessageWithMentions.mockRejectedValueOnce(new Error('mention lookup unavailable'));

    const response = await postAnswer();

    expect(response.status).toBe(500);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
    expect(projectDataService.completeAttentionAnswer).not.toHaveBeenCalled();
    expect(projectDataService.releaseAttentionAnswer).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      'chat-1',
      'marker-1',
      'Approve'
    );
  });

  it('does not forward a same-answer replay while the first delivery is in flight', async () => {
    vi.mocked(projectDataService.prepareAttentionAnswer).mockResolvedValue({
      status: 'in_flight',
      answer: 'Approve',
    });

    const response = await postAnswer();

    expect(response.status).toBe(202);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ resolved: false, inFlight: true });
  });

  it('rejects a conflicting staged answer without forwarding it', async () => {
    vi.mocked(projectDataService.prepareAttentionAnswer).mockResolvedValue({
      status: 'conflicting_answer',
      answer: 'Reject',
    });

    const response = await postAnswer();

    expect(response.status).toBe(409);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
  });

  it('is idempotent after the same structured answer was already recorded', async () => {
    vi.mocked(projectDataService.prepareAttentionAnswer).mockResolvedValue({
      status: 'already_resolved',
      answer: 'Approve',
    });

    const response = await postAnswer();

    expect(response.status).toBe(200);
    expect(mocks.sendPromptToAgentOnNode).not.toHaveBeenCalled();
    expect(projectDataService.completeAttentionAnswer).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ alreadyResolved: true });
  });
});

describe('POST /sessions/:sessionId/cancel', () => {
  function postCancel() {
    return app.request('/api/projects/proj-1/sessions/chat-1/cancel', { method: 'POST' }, {
      DATABASE: {} as D1Database,
    } as Env);
  }

  it('cancels a running prompt successfully', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });
    mocks.cancelAgentSessionOnNode.mockResolvedValue({ success: true, status: 200 });

    const response = await postCancel();

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe('cancelled');
    expect(body.message).toBe('Prompt cancel signal sent');
    expect(mocks.cancelAgentSessionOnNode).toHaveBeenCalledWith(
      'node-1',
      'ws-1',
      'agent-sess-1',
      expect.anything(),
      'user-1'
    );
  });

  it('returns idle status when no prompt is in flight (409)', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });
    mocks.cancelAgentSessionOnNode.mockResolvedValue({ success: false, status: 409 });

    const response = await postCancel();

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe('idle');
    expect(body.message).toBe('No prompt in flight to cancel');
  });

  it('records a terminal turn-end transition after a successful cancel', async () => {
    // A cancel/interrupt is a turn ending. Pre-fix the route relied entirely on
    // the VM's follow-up `idle` activity report — the report that goes missing
    // on abnormal endings — so the state wedged and the stop button, message
    // delivery, and idle scheduling all stayed stuck together.
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });
    mocks.cancelAgentSessionOnNode.mockResolvedValue({ success: true, status: 200 });
    vi.mocked(projectDataService.recordSessionTurnEnd).mockResolvedValue(true);

    const before = Date.now();
    const response = await postCancel();
    const after = Date.now();

    expect(response.status).toBe(200);
    expect(projectDataService.recordSessionTurnEnd).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      'agent-sess-1',
      expect.objectContaining({ reason: 'cancelled' })
    );
    // rule 49: the observation instant is captured BEFORE the slow VM call, so
    // a prompt accepted while the cancel was in flight is never stomped.
    const call = vi.mocked(projectDataService.recordSessionTurnEnd).mock.calls[0];
    const observedAt = (call?.[3] as { observedAt: number }).observedAt;
    expect(observedAt).toBeGreaterThanOrEqual(before);
    expect(observedAt).toBeLessThanOrEqual(after);
  });

  it('records the terminal transition even when the VM reports no prompt in flight', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });
    mocks.cancelAgentSessionOnNode.mockResolvedValue({ success: false, status: 409 });
    vi.mocked(projectDataService.recordSessionTurnEnd).mockResolvedValue(false);

    const response = await postCancel();

    expect(response.status).toBe(200);
    expect(projectDataService.recordSessionTurnEnd).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      'agent-sess-1',
      expect.objectContaining({ reason: 'cancelled' })
    );
  });

  it('still returns success when recording the turn end fails', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });
    mocks.cancelAgentSessionOnNode.mockResolvedValue({ success: true, status: 200 });
    vi.mocked(projectDataService.recordSessionTurnEnd).mockRejectedValue(new Error('do down'));

    const response = await postCancel();

    expect(response.status).toBe(200);
  });

  it('does not record a turn end when the cancel signal fails', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });
    mocks.cancelAgentSessionOnNode.mockResolvedValue({ success: false, status: 500 });

    const response = await postCancel();

    expect(response.status).toBe(500);
    expect(projectDataService.recordSessionTurnEnd).not.toHaveBeenCalled();
  });

  it('returns 500 when the cancel signal fails for a non-idle reason', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });
    mocks.cancelAgentSessionOnNode.mockResolvedValue({ success: false, status: 500 });

    const response = await postCancel();

    expect(response.status).toBe(500);
  });

  it('returns 404 when no active workspace is found', async () => {
    setupDrizzle({ workspace: null, agentSession: null });

    const response = await postCancel();

    expect(response.status).toBe(404);
  });

  it('returns 409 when node is not running', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'destroyed' },
      agentSession: null,
    });

    const response = await postCancel();

    expect(response.status).toBe(409);
  });

  it('returns 404 when no running agent session is found', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: null,
    });

    const response = await postCancel();

    expect(response.status).toBe(404);
  });

  it('blocks non-creator cancellation before contacting the VM agent', async () => {
    vi.mocked(projectDataService.getSession).mockResolvedValue({
      id: 'chat-1',
      createdByUserId: 'other-user',
      status: 'active',
    });
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running' },
      agentSession: { id: 'agent-sess-1' },
    });

    const response = await postCancel();

    expect(response.status).toBe(403);
    expect(mocks.cancelAgentSessionOnNode).not.toHaveBeenCalled();
  });

  it('rejects a workspace row owned by another user (404, no cancel sent)', async () => {
    // Defence-in-depth: even if a row leaks past the WHERE clause (regression),
    // a mismatched owner must be rejected and the VM agent never contacted.
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running', userId: 'attacker' },
      agentSession: { id: 'agent-sess-1' },
    });

    const response = await postCancel();

    expect(response.status).toBe(404);
    expect(mocks.cancelAgentSessionOnNode).not.toHaveBeenCalled();
  });

  it('rejects a workspace row belonging to another project (404, no cancel sent)', async () => {
    setupDrizzle({
      workspace: { id: 'ws-1', nodeId: 'node-1', nodeStatus: 'running', projectId: 'other-proj' },
      agentSession: { id: 'agent-sess-1' },
    });

    const response = await postCancel();

    expect(response.status).toBe(404);
    expect(mocks.cancelAgentSessionOnNode).not.toHaveBeenCalled();
  });
});

describe('ACP interaction browser routes', () => {
  const interactionId = '11111111-1111-4111-8111-111111111111';
  const answerBody = {
    answerKey: 'answer-key-1',
    decision: { kind: 'accepted', answerHash: 'a'.repeat(64) },
  };
  const env = { DATABASE: {} as D1Database, BASE_DOMAIN: 'example.test' } as Env;

  it('requires exact configured browser Origin before accepting a human answer', async () => {
    const response = await app.request(
      `/api/projects/proj-1/sessions/chat-1/interactions/${interactionId}/answer`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.test' },
        body: JSON.stringify(answerBody),
      },
      env
    );

    expect(response.status).toBe(403);
    expect(mocks.answerInteraction).not.toHaveBeenCalled();
  });

  it('answers only through task:write plus session-creator authorization', async () => {
    const response = await app.request(
      `/api/projects/proj-1/sessions/chat-1/interactions/${interactionId}/answer`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.test' },
        body: JSON.stringify(answerBody),
      },
      env
    );

    expect(response.status).toBe(200);
    expect(mocks.requireProjectCapability).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      'user-1',
      'task:write'
    );
    expect(projectDataService.getSession).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      'chat-1'
    );
    expect(mocks.answerInteraction).toHaveBeenCalledWith(expect.anything(), {
      projectId: 'proj-1',
      chatSessionId: 'chat-1',
      interactionId,
      answerKey: 'answer-key-1',
      answerBodyHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
      decision: answerBody.decision,
    });
    expect(mocks.answerInteraction.mock.calls.at(-1)?.[1].answerBodyHash).not.toBe(
      answerBody.decision.answerHash
    );
  });

  it('rejects a project writer who did not create the session', async () => {
    vi.mocked(projectDataService.getSession).mockResolvedValueOnce({
      id: 'chat-1',
      createdByUserId: 'other-user',
      status: 'active',
    });

    const response = await app.request(
      `/api/projects/proj-1/sessions/chat-1/interactions/${interactionId}/answer`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.test' },
        body: JSON.stringify(answerBody),
      },
      env
    );

    expect(response.status).toBe(403);
    expect(mocks.answerInteraction).not.toHaveBeenCalled();
  });

  it('returns decrypted detail only to the creator with no-store caching', async () => {
    const response = await app.request(
      `/api/projects/proj-1/sessions/chat-1/interactions/${interactionId}`,
      { method: 'GET' },
      env
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(mocks.requireProjectCapability).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      'user-1',
      'task:read'
    );
    await expect(response.json()).resolves.toMatchObject({
      detail: { permissionName: 'SECRET_CANARY_PERMISSION' },
    });
  });

  it('keeps noncreator snapshots generic and omits settled history', async () => {
    vi.mocked(projectDataService.getSession).mockResolvedValueOnce({
      id: 'chat-1',
      createdByUserId: 'other-user',
      status: 'active',
    });

    const response = await app.request(
      '/api/projects/proj-1/sessions/chat-1/interactions',
      { method: 'GET' },
      env
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      pending: [
        {
          interactionId,
          kind: 'permission',
          state: 'pending',
          createdAt: 1,
          deadlineAt: 2,
        },
      ],
      settled: [],
      cursor: null,
    });
    expect(JSON.stringify(body)).not.toContain('tool-1');
  });
});
