import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildInjectedInstructions,
  buildTaskAgentSessionLabel,
  buildTaskInitialPrompt,
  handleAgentSession,
} from '../../../src/durable-objects/task-runner/agent-session-step';
import { redactTaskRunnerStatus } from '../../../src/durable-objects/task-runner/status';
import type {
  TaskRunnerContext,
  TaskRunnerState,
} from '../../../src/durable-objects/task-runner/types';

const {
  createAgentSessionOnNodeMock,
  createAcpSessionMock,
  completeSessionSnapshotRecoveryMock,
  dbAgentSessionIds,
  failSessionSnapshotRecoveryMock,
  getAcpSessionMock,
  insertedAgentSessions,
  prepareAcpSessionForFreshStartMock,
  releaseRestoredSourceWorkspacesMock,
  restoredSourceReceiptStampStatementMock,
  lifecycleEvents,
  revokeMcpTokenMock,
  restoreAgentSessionOnNodeMock,
  startAgentSessionOnNodeMock,
  storeMcpTokenMock,
  transitionAcpSessionMock,
  wakeSessionMock,
} = vi.hoisted(() => ({
  createAgentSessionOnNodeMock: vi.fn(async () => undefined),
  createAcpSessionMock: vi.fn(async () => ({ id: 'acp-session-1' })),
  completeSessionSnapshotRecoveryMock: vi.fn(async () => true),
  dbAgentSessionIds: new Set<string>(),
  failSessionSnapshotRecoveryMock: vi.fn(async () => undefined),
  getAcpSessionMock: vi.fn(async () => null),
  insertedAgentSessions: [] as Array<Record<string, unknown>>,
  prepareAcpSessionForFreshStartMock: vi.fn(async () => ({ id: 'agent-session-new' })),
  releaseRestoredSourceWorkspacesMock: vi.fn(async () => 0),
  restoredSourceReceiptStampStatementMock: vi.fn((_database: unknown, input: unknown) => ({
    stamp: input,
  })),
  /** Ordered D1 commit and release events, across the database and the receipt service. */
  lifecycleEvents: [] as string[],
  revokeMcpTokenMock: vi.fn(async () => undefined),
  restoreAgentSessionOnNodeMock: vi.fn(async () => ({ status: 'restored' })),
  startAgentSessionOnNodeMock: vi.fn(async () => undefined),
  storeMcpTokenMock: vi.fn(async () => undefined),
  transitionAcpSessionMock: vi.fn(async () => undefined),
  wakeSessionMock: vi.fn(async () => true),
}));

vi.mock('../../../src/lib/ulid', () => ({
  ulid: () => 'agent-session-new',
}));

vi.mock('../../../src/services/mcp-token', () => ({
  generateMcpToken: () => 'mcp-token-new',
  revokeMcpToken: revokeMcpTokenMock,
  storeMcpToken: storeMcpTokenMock,
}));

vi.mock('../../../src/services/node-agent', () => ({
  createAgentSessionOnNode: createAgentSessionOnNodeMock,
  restoreAgentSessionOnNode: restoreAgentSessionOnNodeMock,
  startAgentSessionOnNode: startAgentSessionOnNodeMock,
}));

vi.mock('../../../src/services/project-data', () => ({
  createAcpSession: createAcpSessionMock,
  // Nothing queued: the wake keeps its recovery prompt (fresh-start-queued-prompt.ts).
  getFreshStartQueuedPrompt: vi.fn(async () => null),
  getAcpSession: getAcpSessionMock,
  persistMessage: vi.fn(async () => undefined),
  prepareAcpSessionForFreshStart: prepareAcpSessionForFreshStartMock,
  transitionAcpSession: transitionAcpSessionMock,
  wakeSession: wakeSessionMock,
  wakeSessionForSnapshotRecovery: wakeSessionMock,
  failSession: vi.fn(async () => undefined),
}));

vi.mock('../../../src/services/session-snapshots', () => ({
  completeSessionSnapshotRecovery: completeSessionSnapshotRecoveryMock,
  // The runner keeps the generation its restore committed (`restoredSnapshotGeneration`).
  completeSessionSnapshotRecoveryGeneration: async (...args: unknown[]) =>
    (await (completeSessionSnapshotRecoveryMock as (...a: unknown[]) => Promise<boolean>)(...args))
      ? { snapshotGeneration: 'generation-1' }
      : null,
  failSessionSnapshotRecovery: failSessionSnapshotRecoveryMock,
}));

vi.mock('../../../src/services/workspace-preservation-receipt', () => ({
  releaseRestoredSourceWorkspaces: releaseRestoredSourceWorkspacesMock,
  restoredSourceReceiptStampStatement: restoredSourceReceiptStampStatementMock,
}));

vi.mock('drizzle-orm/d1', () => ({
  drizzle: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          get: async () => null,
          limit: async () => {
            const existingId = [...dbAgentSessionIds][0];
            return existingId ? [{ id: existingId }] : [];
          },
        }),
      }),
    }),
    insert: () => ({
      // Models `INSERT ... ON CONFLICT (id) DO UPDATE`: a row whose id already exists is
      // updated in place rather than inserted a second time.
      values: (row: Record<string, unknown>) => ({
        onConflictDoUpdate: async () => {
          const exists = typeof row.id === 'string' && dbAgentSessionIds.has(row.id);
          if (!exists) insertedAgentSessions.push(row);
          if (typeof row.id === 'string') dbAgentSessionIds.add(row.id);
        },
      }),
    }),
    update: () => ({
      set: () => ({
        where: async () => undefined,
      }),
    }),
  }),
}));

function makeState(overrides: Partial<TaskRunnerState> = {}): TaskRunnerState {
  return {
    version: 1,
    taskId: 'task-1',
    projectId: 'project-1',
    userId: 'user-1',
    currentStep: 'agent_session',
    stepResults: {
      nodeId: 'node-1',
      autoProvisioned: false,
      workspaceId: 'workspace-1',
      chatSessionId: 'chat-1',
      agentSessionId: null,
      agentStarted: false,
      mcpToken: null,
      provisionedVmSize: null,
    },
    config: {
      vmSize: 'medium',
      vmLocation: 'nbg1',
      branch: 'main',
      preferredNodeId: null,
      userName: 'Test User',
      userEmail: 'test@example.com',
      githubId: 'gh-1',
      taskTitle: 'Fix runtime orchestration coverage with a deliberately long title',
      taskDescription: 'Exercise the TaskRunner agent-session path.',
      repository: 'octo/repo',
      installationId: 'install-1',
      outputBranch: 'task-runner-tests',
      defaultBranch: 'main',
      projectDefaultVmSize: null,
      chatSessionId: 'chat-1',
      agentType: 'openai-codex',
      workspaceProfile: null,
      devcontainerConfigName: null,
      cloudProvider: null,
      taskMode: 'task',
      model: 'gpt-5-codex',
      effort: 'high',
      permissionMode: 'acceptEdits',
      opencodeProvider: null,
      opencodeBaseUrl: null,
      systemPromptAppend: 'Use the backend implementation profile.',
      agentProfileHint: 'profile-1',
      attachments: [
        {
          uploadId: 'attachment-1',
          filename: 'evidence.txt',
          contentType: 'text/plain',
          size: 123,
        },
      ],
    },
    retryCount: 0,
    workspaceReadyReceived: true,
    workspaceReadyStatus: 'running',
    workspaceErrorMessage: null,
    createdAt: Date.parse('2026-06-29T10:00:00.000Z'),
    lastStepAt: Date.parse('2026-06-29T10:00:00.000Z'),
    provisioningStartedAt: null,
    agentReadyStartedAt: null,
    workspaceDispatchStartedAt: null,
    workspaceDispatchAttempts: 0,
    workspaceDispatchLastAttemptAt: null,
    workspaceDispatchLastError: null,
    workspaceDispatchAckedAt: null,
    lastD1Step: 'agent_session',
    completed: false,
    ...overrides,
  };
}

function makeContext(
  opts: {
    existingAgentSessionIds?: Set<string>;
    transitionChanges?: number;
    /** The node row is a live own machine (`ownMachineFreshLaunch`'s query). */
    liveOwnMachine?: boolean;
  } = {}
) {
  const existingAgentSessionIds = opts.existingAgentSessionIds ?? new Set<string>();
  const transitionChanges = opts.transitionChanges ?? 1;
  const storageWrites: TaskRunnerState[] = [];
  const statusEvents: Array<{
    taskId: string;
    fromStatus: string;
    toStatus: string;
    reason: string;
  }> = [];

  const database = {
    prepare: vi.fn((sql: string) => ({
      bind: (...params: unknown[]) => ({
        first: async () => {
          if (sql.includes('SELECT id FROM agent_sessions')) {
            const sessionId = String(params[0]);
            return existingAgentSessionIds.has(sessionId) ? { id: sessionId } : null;
          }
          if (sql.includes("node_class = 'user-owned'")) {
            return opts.liveOwnMachine && params[0] === 'node-1' ? { live: 1 } : null;
          }
          return null;
        },
        run: async () => {
          if (/UPDATE tasks\s+SET status = 'in_progress'/.test(sql)) {
            lifecycleEvents.push(transitionChanges ? 'commit' : 'commit-refused');
            return { success: true, meta: { changes: transitionChanges } };
          }
          if (sql.includes('INSERT INTO task_status_events')) {
            statusEvents.push({
              taskId: String(params[1]),
              fromStatus: 'delegated',
              toStatus: 'in_progress',
              reason: String(params[2]),
            });
          }
          return { success: true, meta: { changes: 1 } };
        },
      }),
    })),
    // The wake's commit and its receipt stamp run as one transaction.
    batch: vi.fn(async (statements: Array<{ run?: () => Promise<unknown>; stamp?: unknown }>) =>
      Promise.all(
        statements.map(async (statement) => {
          if (statement.run) return statement.run();
          if (transitionChanges) lifecycleEvents.push('stamp');
          return { success: true, meta: { changes: transitionChanges ? 1 : 0 } };
        })
      )
    ),
  };

  const rc = {
    env: {
      BASE_DOMAIN: 'example.test',
      DATABASE: database,
      DEFAULT_TASK_AGENT_TYPE: 'claude-code',
      KV: { put: vi.fn(), delete: vi.fn(), get: vi.fn() },
    },
    ctx: {
      storage: {
        put: vi.fn(async (_key: string, state: TaskRunnerState) => {
          storageWrites.push(structuredClone(state));
        }),
      },
      // Real `rc.ctx` is a DurableObjectState, which always has waitUntil; the
      // mock previously omitted it, so any code offloading background work here
      // would throw rather than be exercised.
      waitUntil: vi.fn((promise: Promise<unknown>) => {
        void Promise.resolve(promise).catch(() => undefined);
      }),
    },
    assertRecoveryAuthority: vi.fn(async () => undefined),
    updateD1ExecutionStep: vi.fn(async () => undefined),
  } as unknown as TaskRunnerContext;

  return {
    database,
    rc,
    statusEvents,
    storageWrites,
  };
}

describe('TaskRunner agent-session helpers', () => {
  it('builds the session label from the task title with the production truncation rule', () => {
    expect(buildTaskAgentSessionLabel('Short task')).toBe('Task: Short task');
    expect(buildTaskAgentSessionLabel('x'.repeat(45))).toBe(`Task: ${'x'.repeat(40)}`);
  });

  it('builds the visible initial prompt with task content, attachments, and profile prompt (no injected reminder)', () => {
    const prompt = buildTaskInitialPrompt(makeState());

    expect(prompt).toContain('Exercise the TaskRunner agent-session path.');
    expect(prompt).toContain('/workspaces/.private/attachment-1/evidence.txt');
    expect(prompt).toContain('123 bytes, text/plain');
    expect(prompt).toContain('Use the backend implementation profile.');
    // The get_instructions reminder is now a SEPARATE origin="system" injected
    // block (buildInjectedInstructions), NOT part of the visible user message.
    expect(prompt).not.toContain('get_instructions');
    expect(prompt).not.toContain('IMPORTANT:');
  });

  it('builds the injected system instructions containing the get_instructions reminder', () => {
    const injected = buildInjectedInstructions();
    expect(injected).toContain('get_instructions');
    expect(injected).toContain('IMPORTANT:');
    expect(injected).toContain('sam-mcp');
  });

  it('redacts persisted MCP tokens from status snapshots', () => {
    const state = makeState({
      stepResults: {
        ...makeState().stepResults,
        mcpToken: 'mcp-token-secret',
      },
    });

    const status = redactTaskRunnerStatus(state);

    expect(status?.stepResults.mcpToken).toBe('[redacted]');
    expect(state.stepResults.mcpToken).toBe('mcp-token-secret');
  });
});

describe('handleAgentSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lifecycleEvents.length = 0;
    releaseRestoredSourceWorkspacesMock.mockImplementation(async () => 0);
    dbAgentSessionIds.clear();
    getAcpSessionMock.mockResolvedValue(null);
    insertedAgentSessions.length = 0;
    completeSessionSnapshotRecoveryMock.mockResolvedValue(true);
    prepareAcpSessionForFreshStartMock.mockResolvedValue({ id: 'agent-session-new' });
    restoreAgentSessionOnNodeMock.mockResolvedValue({ status: 'restored' });
    transitionAcpSessionMock.mockResolvedValue(undefined);
    wakeSessionMock.mockResolvedValue(true);
  });

  it('delivers archived context separately from the visible user prompt at the VM boundary', async () => {
    const state = makeState();
    state.config.historicalContext = 'ARCHIVED_HISTORY_DATA';
    const { rc } = makeContext();
    await handleAgentSession(state, rc);
    const args = startAgentSessionOnNodeMock.mock.calls[0] as unknown as unknown[];
    expect(args[4]).toBe(state.config.taskDescription);
    expect(args[4]).not.toContain('ARCHIVED_HISTORY_DATA');
    expect(args[4]).not.toContain('/workspaces/.private/attachment-1/evidence.txt');
    expect(args[4]).not.toContain('Use the backend implementation profile.');
    expect(args[10]).toContain('ARCHIVED_HISTORY_DATA');
    expect(args[10]).toContain('/workspaces/.private/attachment-1/evidence.txt');
    expect(args[10]).toContain('Use the backend implementation profile.');
    expect(args[10]).not.toContain(state.config.taskDescription);
  });

  it('creates the D1 agent-session row, starts the VM session, persists MCP token state, and transitions the task to running', async () => {
    const state = makeState();
    const { rc, statusEvents, storageWrites } = makeContext();

    await handleAgentSession(state, rc);

    expect(insertedAgentSessions).toHaveLength(1);
    expect(insertedAgentSessions[0]).toMatchObject({
      id: 'agent-session-new',
      workspaceId: 'workspace-1',
      userId: 'user-1',
      status: 'running',
      label: 'Task: Fix runtime orchestration coverage with ',
      agentType: 'openai-codex',
      agentProfileId: 'profile-1',
    });

    expect(createAgentSessionOnNodeMock).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'agent-session-new',
      'Task: Fix runtime orchestration coverage with ',
      expect.objectContaining({ BASE_DOMAIN: 'example.test' }),
      'user-1',
      'chat-1',
      'project-1',
      [{ url: 'https://api.example.test/mcp', token: 'mcp-token-new', name: 'sam-mcp' }],
      expect.objectContaining({
        beforeExternalMutation: expect.any(Function),
        sourceTaskGuard: undefined,
      })
    );

    expect(storeMcpTokenMock).toHaveBeenCalledWith(
      expect.anything(),
      'mcp-token-new',
      expect.objectContaining({
        taskId: 'task-1',
        projectId: 'project-1',
        userId: 'user-1',
        workspaceId: 'workspace-1',
      }),
      expect.objectContaining({ BASE_DOMAIN: 'example.test' })
    );

    expect(startAgentSessionOnNodeMock).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'agent-session-new',
      'openai-codex',
      expect.stringContaining('Exercise the TaskRunner agent-session path.'),
      expect.objectContaining({ BASE_DOMAIN: 'example.test' }),
      'user-1',
      [{ url: 'https://api.example.test/mcp', token: 'mcp-token-new', name: 'sam-mcp' }],
      expect.objectContaining({
        model: 'gpt-5-codex',
        effort: 'high',
        permissionMode: 'acceptEdits',
      }),
      { projectId: 'project-1', taskId: 'task-1', taskMode: 'task', freshWorkspace: false },
      // Injected system instructions (get_instructions reminder) sent as a
      // separate origin="system" prompt block.
      expect.stringContaining('get_instructions'),
      expect.objectContaining({
        beforeExternalMutation: expect.any(Function),
        sourceTaskGuard: undefined,
      }),
      expect.objectContaining({ protocolVersion: 1 })
    );

    const startArgs = startAgentSessionOnNodeMock.mock.calls[0]!;
    expect(startArgs[4]).not.toContain('get_instructions');
    expect(startArgs[4]).toContain('Exercise the TaskRunner agent-session path.');
    expect(startArgs[10]).toContain('get_instructions');

    expect(state.stepResults.agentSessionId).toBe('agent-session-new');
    expect(state.stepResults.mcpToken).toBe('mcp-token-new');
    expect(state.stepResults.agentStarted).toBe(true);
    expect(state.currentStep).toBe('running');
    expect(state.completed).toBe(true);
    expect(statusEvents).toEqual([
      {
        taskId: 'task-1',
        fromStatus: 'delegated',
        toStatus: 'in_progress',
        reason: 'Agent session agent-session-new created. Task execution started.',
      },
    ]);
    expect(storageWrites.some((write) => write.stepResults.mcpToken === 'mcp-token-new')).toBe(
      true
    );
    expect(storageWrites.at(-1)?.completed).toBe(true);
  });

  it.each(['sol-runtime-profile', 'another-project-profile', null])(
    'persists the selected profile %s before starting the VM agent',
    async (profileId) => {
      const state = makeState();
      state.config.agentProfileHint = profileId;
      const { rc } = makeContext();
      createAgentSessionOnNodeMock.mockImplementationOnce(async () => {
        // Runtime-assets callbacks read the session row, not the workspace hint.
        expect(insertedAgentSessions).toEqual([
          expect.objectContaining({
            id: 'agent-session-new',
            workspaceId: 'workspace-1',
            agentProfileId: profileId,
          }),
        ]);
      });

      await handleAgentSession(state, rc);

      expect(createAgentSessionOnNodeMock).toHaveBeenCalledOnce();
      expect(startAgentSessionOnNodeMock).toHaveBeenCalledOnce();
      expect(state.currentStep).toBe('running');
    }
  );

  it('rechecks source authority at the agent boundary and never sends a stale initial prompt', async () => {
    restoreAgentSessionOnNodeMock.mockResolvedValueOnce({
      status: 'degraded',
      message: 'Restore requires a fresh session.',
    });
    const state = makeState({
      config: {
        ...makeState().config,
        resumeSnapshotChatSessionId: 'chat-1',
        recoverySourceTaskId: 'parent-task-1',
      },
    });
    const { rc } = makeContext();
    const revoked = Object.assign(new Error('Session recovery authority was revoked'), {
      permanent: true,
    });
    vi.mocked(rc.assertRecoveryAuthority).mockImplementation(async () => {
      if (restoreAgentSessionOnNodeMock.mock.calls.length > 0) throw revoked;
    });

    await expect(handleAgentSession(state, rc)).rejects.toBe(revoked);

    expect(restoreAgentSessionOnNodeMock).toHaveBeenCalledOnce();
    expect(restoreAgentSessionOnNodeMock.mock.calls[0]?.at(-1)).toMatchObject({
      sourceTaskGuard: {
        taskId: 'parent-task-1',
        projectId: 'project-1',
        chatSessionId: 'chat-1',
      },
      beforeExternalMutation: expect.any(Function),
    });
    expect(startAgentSessionOnNodeMock).not.toHaveBeenCalled();
    expect(completeSessionSnapshotRecoveryMock).not.toHaveBeenCalled();
  });

  it('is idempotent on retry when agentSessionId already exists in D1', async () => {
    const state = makeState({
      stepResults: {
        ...makeState().stepResults,
        agentSessionId: 'agent-session-existing',
      },
    });
    const { rc } = makeContext({
      existingAgentSessionIds: new Set(['agent-session-existing']),
    });
    dbAgentSessionIds.add('agent-session-existing');

    await handleAgentSession(state, rc);

    expect(insertedAgentSessions).toHaveLength(0);
    expect(createAgentSessionOnNodeMock).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'agent-session-existing',
      'Task: Fix runtime orchestration coverage with ',
      expect.objectContaining({ BASE_DOMAIN: 'example.test' }),
      'user-1',
      'chat-1',
      'project-1',
      [{ url: 'https://api.example.test/mcp', token: 'mcp-token-new', name: 'sam-mcp' }],
      expect.objectContaining({
        beforeExternalMutation: expect.any(Function),
        sourceTaskGuard: undefined,
      })
    );
    expect(startAgentSessionOnNodeMock).toHaveBeenCalledOnce();
    expect(state.stepResults.agentSessionId).toBe('agent-session-existing');
  });

  it('resets a stale stored agentSessionId when the D1 row is gone and recreates it', async () => {
    const state = makeState({
      stepResults: {
        ...makeState().stepResults,
        agentSessionId: 'agent-session-missing',
        agentStarted: true,
      },
    });
    const { rc, storageWrites } = makeContext();

    await handleAgentSession(state, rc);

    expect(insertedAgentSessions).toHaveLength(1);
    expect(state.stepResults.agentSessionId).toBe('agent-session-new');
    expect(state.stepResults.agentStarted).toBe(true);
    expect(storageWrites.some((write) => write.stepResults.agentSessionId === null)).toBe(true);
  });

  it('does not start the VM agent again once agentStarted is true', async () => {
    const state = makeState({
      stepResults: {
        ...makeState().stepResults,
        agentSessionId: 'agent-session-existing',
        agentStarted: true,
        mcpToken: 'mcp-token-existing',
      },
    });
    const { rc } = makeContext({
      existingAgentSessionIds: new Set(['agent-session-existing']),
    });

    await handleAgentSession(state, rc);

    expect(insertedAgentSessions).toHaveLength(0);
    expect(createAgentSessionOnNodeMock).not.toHaveBeenCalled();
    expect(storeMcpTokenMock).not.toHaveBeenCalled();
    expect(startAgentSessionOnNodeMock).not.toHaveBeenCalled();
    expect(state.currentStep).toBe('running');
    expect(state.completed).toBe(true);
  });

  it('links ProjectData with deferred activation before clearing the exact sleeping snapshot claim', async () => {
    const state = makeState({
      config: {
        ...makeState().config,
        resumeSnapshotChatSessionId: 'chat-1',
        recoveryAttemptId: 'recovery-attempt-1',
      },
    });
    const { rc } = makeContext();

    await handleAgentSession(state, rc);

    expect(restoreAgentSessionOnNodeMock).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'agent-session-new',
      expect.objectContaining({ BASE_DOMAIN: 'example.test' }),
      'user-1',
      expect.objectContaining({ chatSessionId: 'chat-1', agentType: 'openai-codex' }),
      expect.objectContaining({
        beforeExternalMutation: expect.any(Function),
        sourceTaskGuard: undefined,
      })
    );
    expect(startAgentSessionOnNodeMock).not.toHaveBeenCalled();
    expect(wakeSessionMock).toHaveBeenCalledWith(
      rc.env,
      'project-1',
      'chat-1',
      'workspace-1',
      'task-1',
      { deferActivation: true, recoveryAttemptId: 'recovery-attempt-1' }
    );
    expect(wakeSessionMock.mock.invocationCallOrder[0]).toBeLessThan(
      completeSessionSnapshotRecoveryMock.mock.invocationCallOrder[0]
    );
    expect(completeSessionSnapshotRecoveryMock).toHaveBeenCalledWith(
      expect.anything(),
      'chat-1',
      'task-1',
      'workspace-1',
      undefined,
      'recovery-attempt-1'
    );
    expect(state.config.resumeSnapshotChatSessionId).toBeNull();
  });

  it('commits snapshot recovery when a retry sees the agent session already started', async () => {
    const state = makeState({
      stepResults: {
        ...makeState().stepResults,
        agentSessionId: 'agent-session-existing',
        agentStarted: true,
        mcpToken: 'mcp-token-existing',
      },
      config: {
        ...makeState().config,
        resumeSnapshotChatSessionId: 'chat-1',
        recoveryAttemptId: 'recovery-attempt-1',
      },
    });
    const { rc } = makeContext({
      existingAgentSessionIds: new Set(['agent-session-existing']),
    });

    await handleAgentSession(state, rc);

    expect(createAgentSessionOnNodeMock).not.toHaveBeenCalled();
    expect(startAgentSessionOnNodeMock).not.toHaveBeenCalled();
    expect(wakeSessionMock).toHaveBeenCalledWith(
      rc.env,
      'project-1',
      'chat-1',
      'workspace-1',
      'task-1',
      { deferActivation: true, recoveryAttemptId: 'recovery-attempt-1' }
    );
    expect(completeSessionSnapshotRecoveryMock).toHaveBeenCalledWith(
      expect.anything(),
      'chat-1',
      'task-1',
      'workspace-1',
      undefined,
      'recovery-attempt-1'
    );
    expect(state.config.resumeSnapshotChatSessionId).toBeNull();
    expect(state.currentStep).toBe('running');
  });

  it('repairs a failed ACP row when strict snapshot restore reports restored before marking running', async () => {
    let rejectedRunning = false;
    getAcpSessionMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'agent-session-new', status: 'failed' });
    transitionAcpSessionMock.mockImplementation(async (...args: unknown[]) => {
      if (args[3] === 'running' && !rejectedRunning) {
        rejectedRunning = true;
        throw new Error('Invalid ACP session transition: failed → running');
      }
      return undefined;
    });
    const state = makeState({
      config: {
        ...makeState().config,
        resumeSnapshotChatSessionId: 'chat-1',
      },
    });
    const { rc } = makeContext();

    await handleAgentSession(state, rc);

    expect(restoreAgentSessionOnNodeMock).toHaveBeenCalledOnce();
    expect(startAgentSessionOnNodeMock).not.toHaveBeenCalled();
    expect(prepareAcpSessionForFreshStartMock).toHaveBeenCalledWith(
      rc.env,
      'project-1',
      'agent-session-new',
      expect.objectContaining({
        workspaceId: 'workspace-1',
        nodeId: 'node-1',
      })
    );
    expect(
      transitionAcpSessionMock.mock.calls.filter((call) => call[3] === 'running')
    ).toHaveLength(2);
    expect(completeSessionSnapshotRecoveryMock).toHaveBeenCalledWith(
      expect.anything(),
      'chat-1',
      'task-1',
      'workspace-1',
      undefined,
      undefined
    );
    expect(state.config.resumeSnapshotChatSessionId).toBeNull();
  });

  it('falls back to a fresh ACP session when snapshot restore is degraded', async () => {
    createAcpSessionMock.mockResolvedValueOnce({ id: 'agent-session-new' });
    restoreAgentSessionOnNodeMock.mockResolvedValueOnce({
      status: 'degraded',
      message: 'The saved workspace was restored, but the agent context could not be resumed.',
    });
    const state = makeState({
      config: {
        ...makeState().config,
        resumeSnapshotChatSessionId: 'chat-1',
      },
    });
    const { rc } = makeContext();

    await handleAgentSession(state, rc);

    expect(createAcpSessionMock).toHaveBeenCalledTimes(1);
    expect(createAcpSessionMock.mock.calls[0][7]).toBe('agent-session-new');
    expect(prepareAcpSessionForFreshStartMock).toHaveBeenCalledWith(
      rc.env,
      'project-1',
      'agent-session-new',
      expect.objectContaining({
        actorType: 'system',
        actorId: 'task-runner',
        workspaceId: 'workspace-1',
        nodeId: 'node-1',
      })
    );
    expect(restoreAgentSessionOnNodeMock).toHaveBeenCalledOnce();
    expect(startAgentSessionOnNodeMock).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'agent-session-new',
      'openai-codex',
      expect.stringContaining('Exercise the TaskRunner agent-session path.'),
      expect.objectContaining({ BASE_DOMAIN: 'example.test' }),
      'user-1',
      [{ url: 'https://api.example.test/mcp', token: 'mcp-token-new', name: 'sam-mcp' }],
      expect.objectContaining({
        model: 'gpt-5-codex',
        effort: 'high',
        permissionMode: 'default',
      }),
      { projectId: 'project-1', taskId: 'task-1', taskMode: 'task', freshWorkspace: false },
      expect.stringContaining('get_instructions'),
      expect.objectContaining({
        beforeExternalMutation: expect.any(Function),
        sourceTaskGuard: undefined,
      }),
      expect.objectContaining({ protocolVersion: 1 })
    );
    expect(transitionAcpSessionMock).toHaveBeenCalledWith(
      rc.env,
      'project-1',
      'agent-session-new',
      'running',
      expect.objectContaining({
        acpSdkSessionId: 'agent-session-new',
        reason: 'Task runner agent session started',
      })
    );
    expect(completeSessionSnapshotRecoveryMock).toHaveBeenCalledWith(
      expect.anything(),
      'chat-1',
      'task-1',
      'workspace-1',
      undefined,
      undefined
    );
    expect(state.config.resumeSnapshotChatSessionId).toBeNull();
  });

  it('prepares the ACP row when degraded fallback recovers it after an initial create failure', async () => {
    createAcpSessionMock
      .mockRejectedValueOnce(new Error('transient ProjectData create failure'))
      .mockResolvedValueOnce({ id: 'agent-session-new' });
    restoreAgentSessionOnNodeMock.mockResolvedValueOnce({
      status: 'degraded',
      message: 'The saved workspace was restored, but the agent context could not be resumed.',
    });
    const state = makeState({
      config: {
        ...makeState().config,
        resumeSnapshotChatSessionId: 'chat-1',
      },
    });
    const { rc } = makeContext();

    await handleAgentSession(state, rc);

    expect(createAcpSessionMock).toHaveBeenCalledTimes(2);
    expect(prepareAcpSessionForFreshStartMock).toHaveBeenCalledWith(
      rc.env,
      'project-1',
      'agent-session-new',
      expect.objectContaining({
        workspaceId: 'workspace-1',
        nodeId: 'node-1',
      })
    );
    expect(transitionAcpSessionMock).toHaveBeenCalledWith(
      rc.env,
      'project-1',
      'agent-session-new',
      'running',
      expect.objectContaining({
        acpSdkSessionId: 'agent-session-new',
      })
    );
    expect(state.config.resumeSnapshotChatSessionId).toBeNull();
  });

  it('does not clear sleepingAt when ProjectData refuses the wake transition', async () => {
    wakeSessionMock.mockResolvedValueOnce(false);
    const state = makeState({
      config: {
        ...makeState().config,
        resumeSnapshotChatSessionId: 'chat-1',
      },
    });
    const { rc } = makeContext();

    await expect(handleAgentSession(state, rc)).rejects.toThrow(
      'Strict session restore succeeded but lifecycle recovery commit refused'
    );

    expect(completeSessionSnapshotRecoveryMock).not.toHaveBeenCalled();
    expect(releaseRestoredSourceWorkspacesMock).not.toHaveBeenCalled();
  });

  it('stamps the source receipt in the commit and releases the source only after it', async () => {
    // Staging 2026-11-05: the release ran before the final authority check, the source was
    // deleted within seconds, and the eviction fence (source must stay `evicted`) failed the wake.
    let sourceStatus = 'evicted';
    releaseRestoredSourceWorkspacesMock.mockImplementation(async () => {
      lifecycleEvents.push('release');
      sourceStatus = 'deleted';
      return 1;
    });
    const state = makeState({
      config: {
        ...makeState().config,
        resumeSnapshotChatSessionId: 'chat-1',
        evictionFence: { workspaceId: 'source', nodeId: 'source-node', generation: 'g' },
      },
    });
    const { rc, statusEvents } = makeContext();
    // `assertRecoveryAuthority`'s fence: `evictionRecoveryFenceMatches` requires status 'evicted'.
    vi.mocked(rc.assertRecoveryAuthority).mockImplementation(async (checked: TaskRunnerState) => {
      if (checked.config.evictionFence && sourceStatus !== 'evicted') {
        throw new Error('Eviction generation changed before replacement allocation');
      }
    });

    await handleAgentSession(state, rc);

    expect(statusEvents.map((event) => event.toStatus)).toEqual(['in_progress']);
    // The commit and the receipt stamp share one transaction; deletion is queued after it.
    expect(lifecycleEvents).toEqual(['commit', 'stamp', 'release']);
    // Both name exactly the generation the restore committed, not the row's live one.
    expect(restoredSourceReceiptStampStatementMock.mock.calls[0]?.[1]).toEqual({
      chatSessionId: 'chat-1',
      restoredWorkspaceId: 'workspace-1',
      snapshotGeneration: 'generation-1',
    });
    expect(releaseRestoredSourceWorkspacesMock.mock.calls.map((call) => call[1])).toEqual([
      {
        chatSessionId: 'chat-1',
        restoredWorkspaceId: 'workspace-1',
        snapshotGeneration: 'generation-1',
      },
    ]);
    expect(sourceStatus).toBe('deleted');
    expect(state.config.evictionFence).toBeNull();
    // Every later alarm re-runs the authority check; the released source must not fail it.
    await expect(rc.assertRecoveryAuthority(state)).resolves.toBeUndefined();
  });

  it('commits a degraded restore but neither stamps nor releases its source', async () => {
    // `degraded` covers HOME, WIP and git restore failures: the replacement may lack files the
    // source still holds.
    restoreAgentSessionOnNodeMock.mockResolvedValueOnce({ status: 'degraded' });
    const state = makeState({
      config: {
        ...makeState().config,
        resumeSnapshotChatSessionId: 'chat-1',
        evictionFence: { workspaceId: 'source', nodeId: 'source-node', generation: 'g' },
      },
    });
    const { rc, statusEvents } = makeContext();

    await handleAgentSession(state, rc);

    expect(statusEvents.map((event) => event.toStatus)).toEqual(['in_progress']);
    expect(lifecycleEvents).toEqual(['commit']);
    expect(restoredSourceReceiptStampStatementMock).not.toHaveBeenCalled();
    expect(releaseRestoredSourceWorkspacesMock).not.toHaveBeenCalled();
    expect(state.stepResults.snapshotRestoreComplete).toBe(false);
  });

  it('neither stamps nor releases the source when the commit is refused', async () => {
    const state = makeState({
      config: {
        ...makeState().config,
        resumeSnapshotChatSessionId: 'chat-1',
        evictionFence: { workspaceId: 'source', nodeId: 'source-node', generation: 'g' },
      },
    });
    const { rc } = makeContext({ transitionChanges: 0 });

    await handleAgentSession(state, rc);

    expect(lifecycleEvents).toEqual(['commit-refused']);
    expect(releaseRestoredSourceWorkspacesMock).not.toHaveBeenCalled();
    // Liveness: the restore itself did complete, so only the commit gated the release.
    expect(completeSessionSnapshotRecoveryMock).toHaveBeenCalledOnce();
  });
});

describe("handleAgentSession on a person's own machine", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbAgentSessionIds.clear();
    insertedAgentSessions.length = 0;
    prepareAcpSessionForFreshStartMock.mockResolvedValue({ id: 'agent-session-new' });
  });

  function sentTaskContext() {
    const args = startAgentSessionOnNodeMock.mock.calls[0] as unknown as unknown[];
    return args[9] as { freshWorkspace?: boolean } | undefined;
  }

  it('records a fresh launch before the request, then sends it', async () => {
    const state = makeState();
    state.config.attachments = null;
    const { rc, storageWrites } = makeContext({ liveOwnMachine: true });
    startAgentSessionOnNodeMock.mockImplementationOnce(async () => {
      // The record is durable before the machine can answer the launch.
      expect(storageWrites.some((w) => w.stepResults.ownMachineFreshLaunch === true)).toBe(true);
    });

    await handleAgentSession(state, rc);

    expect(sentTaskContext()?.freshWorkspace).toBe(true);
    expect(state.stepResults.ownMachineFreshLaunch).toBe(true);
  });

  it.each([
    ['a rented VM', { liveOwnMachine: false }, {}],
    // A wake whose restore fell short starts a fresh agent in the workspace that holds the person's
    // kept files: the one start failure that must never end it.
    [
      'a wake that starts a fresh agent over kept files',
      { liveOwnMachine: true },
      { resume: true },
    ],
    ['a first message with attachments', { liveOwnMachine: true }, { attachments: true }],
  ])('sends no fresh launch for %s', async (_case, context, kind) => {
    const state = makeState();
    if (!('attachments' in kind)) state.config.attachments = null;
    if ('resume' in kind) {
      state.config.resumeSnapshotChatSessionId = 'chat-1';
      restoreAgentSessionOnNodeMock.mockResolvedValueOnce({ status: 'degraded' });
    }
    const { rc } = makeContext(context);

    await handleAgentSession(state, rc);

    // The launch happened, without the flag.
    expect(startAgentSessionOnNodeMock).toHaveBeenCalledTimes(1);
    expect(restoreAgentSessionOnNodeMock).toHaveBeenCalledTimes('resume' in kind ? 1 : 0);
    expect(sentTaskContext()?.freshWorkspace).toBe(false);
    expect(state.stepResults.ownMachineFreshLaunch ?? false).toBe(false);
  });
});
