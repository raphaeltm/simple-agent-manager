import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  jwt: {
    signCallbackToken: vi.fn(),
    signCurrentWorkspaceCallbackToken: vi.fn(),
    signNodeCallbackToken: vi.fn(),
    signCurrentNodeCallbackToken: vi.fn(),
    signWorkspaceConnectionToken: vi.fn(),
  },
  mcp: {
    generateMcpToken: vi.fn(),
    revokeMcpToken: vi.fn(),
    storeMcpToken: vi.fn(),
  },
  nodeAgent: {
    createAgentSessionOnNode: vi.fn(),
    createWorkspaceOnNode: vi.fn(),
    fetchNodeAgent: vi.fn(),
    getCfContainerCreateWorkspaceTimeoutMs: vi.fn(),
    nodeAgentRequest: vi.fn(async () => ({ samToolsLocalAddress: true })),
    startAgentSessionOnNode: vi.fn(),
    waitForNodeAgentReady: vi.fn(),
  },
  nodes: {
    createNodeRecord: vi.fn(),
  },
  projectData: {
    createAcpSession: vi.fn(),
    createSession: vi.fn(),
    getAcpSession: vi.fn(),
    persistMessage: vi.fn(),
    recordInitialAttachmentDelivery: vi.fn(),
    transitionAcpSession: vi.fn(),
    failSession: vi.fn(),
  },
  container: {
    destroyVmAgentContainer: vi.fn(),
    getVmAgentContainer: vi.fn(() => ({ recordSamToolsAuth: vi.fn() })),
    getVmAgentContainerConfig: vi.fn(),
    launchVmAgentContainer: vi.fn(),
    requireVmAgentContainer: vi.fn(),
    runContainerPhase: vi.fn(),
  },
  ulid: vi.fn(),
  transitionTaskToTerminal: vi.fn(),
}));

vi.mock('../../../src/services/jwt', () => ({
  ...mocks.jwt,
  signCurrentWorkspaceCallbackToken: mocks.jwt.signCallbackToken,
  signCurrentNodeCallbackToken: mocks.jwt.signNodeCallbackToken,
}));
vi.mock('../../../src/services/mcp-token', () => mocks.mcp);
vi.mock('../../../src/services/node-agent', () => mocks.nodeAgent);
vi.mock('../../../src/services/nodes', () => mocks.nodes);
vi.mock('../../../src/services/project-data', () => mocks.projectData);
vi.mock('../../../src/services/vm-agent-container', () => mocks.container);
vi.mock('../../../src/lib/ulid', () => ({ ulid: mocks.ulid }));

vi.mock('../../../src/services/task-terminal-transition', () => ({
  transitionTaskToTerminal: mocks.transitionTaskToTerminal,
}));

import {
  acceptInstantSession,
  continueInstantSessionLaunch,
  launchInstantSession,
  type LaunchInstantSessionInput,
} from '../../../src/services/instant-session';

function makeDb(selectResults: unknown[][] = []) {
  const inserts: unknown[] = [];
  const updates: unknown[] = [];
  let selectIndex = 0;
  return {
    inserts,
    updates,
    db: {
      insert: vi.fn(() => ({
        values: vi.fn((value: unknown) => {
          inserts.push(value);
          return Object.assign(Promise.resolve(), {
            onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
          });
        }),
      })),
      update: vi.fn(() => ({
        set: vi.fn((value: unknown) => {
          updates.push(value);
          return { where: vi.fn().mockResolvedValue(undefined) };
        }),
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            get: vi.fn().mockResolvedValue(null),
            limit: vi
              .fn()
              .mockImplementation(() => Promise.resolve(selectResults[selectIndex++] ?? [])),
          })),
        })),
      })),
    },
  };
}

const project = {
  id: 'project-1',
  repository: 'owner/repo',
  defaultBranch: 'main',
  installationId: 'installation-1',
} as never;

const env = {
  BASE_DOMAIN: 'example.com',
  KV: {},
  CF_CONTAINER_ENABLED: 'true',
  CF_CONTAINER_PORT_READY_TIMEOUT_MS: '30000',
  CF_CONTAINER_VM_AGENT_PORT: '8080',
} as never;

function baseLaunchInput() {
  return {
    taskId: 'task-1',
    project,
    userId: 'user-1',
    initialPrompt: 'prompt',
    displayMessage: 'prompt',
    agentType: 'claude-code',
  } as never;
}

describe('launchInstantSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.transitionTaskToTerminal.mockResolvedValue('transitioned');
    mocks.ulid
      .mockReset()
      .mockReturnValueOnce('workspace-1')
      .mockReturnValueOnce('agent-session-1');
    mocks.jwt.signCallbackToken.mockResolvedValue('workspace-callback-token');
    mocks.jwt.signNodeCallbackToken.mockResolvedValue('node-callback-token');
    mocks.jwt.signWorkspaceConnectionToken.mockResolvedValue({
      token: 'attachment-workspace-connection-token',
    });
    mocks.nodeAgent.fetchNodeAgent.mockResolvedValue(new Response('{}'));
    mocks.mcp.generateMcpToken.mockReturnValue('mcp-token');
    mocks.mcp.revokeMcpToken.mockResolvedValue(undefined);
    mocks.mcp.storeMcpToken.mockResolvedValue(undefined);
    mocks.nodeAgent.createAgentSessionOnNode.mockResolvedValue({});
    mocks.nodeAgent.createWorkspaceOnNode.mockResolvedValue({});
    mocks.nodeAgent.getCfContainerCreateWorkspaceTimeoutMs.mockReturnValue(120_000);
    mocks.nodeAgent.startAgentSessionOnNode.mockResolvedValue({});
    mocks.nodeAgent.waitForNodeAgentReady.mockResolvedValue(undefined);
    mocks.nodes.createNodeRecord.mockResolvedValue({ id: 'node-1' });
    mocks.projectData.createAcpSession.mockResolvedValue({ id: 'agent-session-1' });
    mocks.projectData.getAcpSession.mockResolvedValue(null);
    mocks.projectData.createSession.mockResolvedValue('chat-session-1');
    mocks.projectData.persistMessage.mockResolvedValue(undefined);
    mocks.projectData.transitionAcpSession.mockResolvedValue({});
    mocks.projectData.failSession.mockResolvedValue(undefined);
    mocks.container.getVmAgentContainerConfig.mockReturnValue({
      vmAgentPort: 8080,
      enabled: true,
      sleepAfter: '10m',
    });
    mocks.container.destroyVmAgentContainer.mockResolvedValue(undefined);
    mocks.container.launchVmAgentContainer.mockResolvedValue(undefined);
    mocks.container.runContainerPhase.mockImplementation((_phase, _detail, fn) => fn());
  });

  it('checks the server effect fence before Instant node allocation', async () => {
    const { db } = makeDb();
    const fence = vi.fn().mockRejectedValue(new Error('SAM disabled'));
    await expect(
      acceptInstantSession(db as never, env, {
        ...(baseLaunchInput() as LaunchInstantSessionInput),
        assertLaunchAllowed: fence,
      })
    ).rejects.toThrow('SAM disabled');
    expect(fence).toHaveBeenCalledTimes(1);
    expect(mocks.nodes.createNodeRecord).not.toHaveBeenCalled();
    expect(mocks.container.launchVmAgentContainer).not.toHaveBeenCalled();
  });

  it('checks the server effect fence again before physical Instant launch', async () => {
    const { db } = makeDb();
    const fence = vi.fn().mockRejectedValue(new Error('SAM disabled'));
    await expect(
      continueInstantSessionLaunch(
        db as never,
        env,
        {
          ...(baseLaunchInput() as LaunchInstantSessionInput),
          assertLaunchAllowed: fence,
        },
        {} as never
      )
    ).rejects.toThrow('SAM disabled');
    expect(fence).toHaveBeenCalledTimes(1);
    expect(mocks.container.launchVmAgentContainer).not.toHaveBeenCalled();
    expect(mocks.nodeAgent.createWorkspaceOnNode).not.toHaveBeenCalled();
  });

  it('preserves SAM reserved session and message identities on Instant admission', async () => {
    const { db } = makeDb();
    await acceptInstantSession(db as never, env, {
      ...(baseLaunchInput() as LaunchInstantSessionInput),
      chatSessionId: 'reserved-session',
      initialMessageId: 'reserved-message',
    });
    expect(mocks.projectData.createSession).toHaveBeenCalledWith(
      env,
      'project-1',
      'workspace-1',
      expect.any(String),
      'task-1',
      'user-1',
      'reserved-session'
    );
    expect(mocks.projectData.persistMessage).toHaveBeenCalledWith(
      env,
      'project-1',
      'chat-session-1',
      'user',
      'prompt',
      null,
      'reserved-message'
    );
  });

  it('creates a linked cf-container workspace, ACP session, and running agent session', async () => {
    const { db, inserts, updates } = makeDb();

    const result = await launchInstantSession(db as never, env, {
      taskId: 'task-1',
      project,
      userId: 'user-1',
      initialPrompt: 'enriched prompt',
      displayMessage: 'clean prompt',
      contextSummary: 'fork context',
      historicalContext: 'ARCHIVED_INSTANT_HISTORY_DATA',
      agentType: 'claude-code',
      agentProfileId: 'profile-1',
      skillId: 'skill-1',
      overrides: { model: 'claude-sonnet-4-5-20250929', effort: 'auto' },
    });

    expect(result).toMatchObject({
      runtime: 'cf-container',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      chatSessionId: 'chat-session-1',
      agentSessionId: 'agent-session-1',
    });
    expect(result.timings).toEqual(
      expect.objectContaining({
        totalDurationMs: expect.any(Number),
        preContainerDurationMs: expect.any(Number),
        containerLaunchDurationMs: expect.any(Number),
        setupDurationMs: expect.any(Number),
        installDurationMs: expect.any(Number),
        agentReadyDurationMs: expect.any(Number),
        workspaceCreateDurationMs: expect.any(Number),
        acpSessionCreateDurationMs: expect.any(Number),
        acpSessionStartDurationMs: expect.any(Number),
      })
    );
    expect(result.timings.setupDurationMs).toBe(result.timings.totalDurationMs);
    expect(result.timings.installDurationMs).toBe(result.timings.containerLaunchDurationMs);
    // Bounded phase timings must be non-negative and never exceed the total.
    expect(result.timings.preContainerDurationMs).toBeGreaterThanOrEqual(0);
    expect(result.timings.containerLaunchDurationMs).toBeGreaterThanOrEqual(0);
    expect(result.timings.preContainerDurationMs).toBeLessThanOrEqual(
      result.timings.totalDurationMs
    );

    expect(mocks.nodes.createNodeRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        runtime: 'cf-container',
        vmLocation: 'cf-container',
        credentialAttributionSource: 'platform',
      })
    );
    expect(inserts[0]).toMatchObject({
      id: 'workspace-1',
      nodeId: 'node-1',
      installationId: 'installation-1',
      repository: 'owner/repo',
      workspaceProfile: 'lightweight',
      agentProfileHint: 'profile-1',
    });
    // No reserved identity: ProjectData generates the session id.
    expect(mocks.projectData.createSession).toHaveBeenCalledWith(
      expect.anything(),
      'project-1',
      'workspace-1',
      'clean prompt',
      'task-1',
      'user-1',
      null
    );
    expect(mocks.projectData.persistMessage).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      'project-1',
      'chat-session-1',
      'system',
      'fork context',
      // Tagged so the chat quotes the caller's words instead of showing them as SAM's.
      { source: 'context_summary' }
    );
    expect(mocks.projectData.persistMessage).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      'project-1',
      'chat-session-1',
      'user',
      'clean prompt',
      null
    );
    expect(inserts[1]).toMatchObject({
      id: 'agent-session-1',
      workspaceId: 'workspace-1',
      status: 'running',
      agentType: 'claude-code',
      agentProfileId: 'profile-1',
      skillId: 'skill-1',
    });
    expect(updates).toContainEqual(
      expect.objectContaining({
        agentProfileId: 'profile-1',
        skillId: 'skill-1',
      })
    );
    expect(mocks.mcp.storeMcpToken).toHaveBeenCalledWith(
      expect.anything(),
      'mcp-token',
      expect.objectContaining({
        taskId: 'task-1',
        contextType: 'conversation',
        taskMode: 'conversation',
        projectId: 'project-1',
        workspaceId: 'workspace-1',
        chatSessionId: 'chat-session-1',
        agentSessionId: 'agent-session-1',
      }),
      expect.anything()
    );
    expect(mocks.projectData.createAcpSession).toHaveBeenCalledWith(
      expect.anything(),
      'project-1',
      'chat-session-1',
      null,
      'claude-code',
      null,
      0,
      'agent-session-1'
    );
    expect(mocks.nodeAgent.startAgentSessionOnNode).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'agent-session-1',
      'claude-code',
      'enriched prompt',
      expect.anything(),
      'user-1',
      [
        {
          url: 'http://sam-tools.internal/s/agent-session-1/mcp',
          token: 'sam-slot-stand-in.internal',
          name: 'sam-mcp',
        },
      ],
      expect.objectContaining({
        model: 'claude-sonnet-4-5-20250929',
        effort: 'auto',
        settingsResolved: true,
        permissionMode: 'bypassPermissions',
        taskContext: { projectId: 'project-1', taskId: 'task-1', taskMode: 'conversation' },
      }),
      { projectId: 'project-1', taskId: 'task-1', taskMode: 'conversation', freshWorkspace: true },
      expect.stringContaining('MUST call'),
      undefined,
      expect.objectContaining({
        enabled: false,
        protocolVersion: 1,
        formsEnabled: false,
        urlsEnabled: false,
      })
    );
    // The runtime contract is written by the agent-session row's upsert.
    const persistedContractUpdate = inserts.find((row) =>
      Boolean((row as { runtimeContractJson?: string }).runtimeContractJson)
    ) as { runtimeContractJson: string };
    const persistedContract = JSON.parse(persistedContractUpdate.runtimeContractJson);
    expect(mocks.nodeAgent.startAgentSessionOnNode.mock.calls[0][8]).toEqual(persistedContract);
    expect(mocks.nodeAgent.startAgentSessionOnNode.mock.calls[0][12]).toEqual(
      persistedContract.acpInteractions
    );
    expect(mocks.nodeAgent.startAgentSessionOnNode.mock.calls[0][4]).toBe('enriched prompt');
    expect(mocks.nodeAgent.startAgentSessionOnNode.mock.calls[0][10]).toContain(
      'ARCHIVED_INSTANT_HISTORY_DATA'
    );
    expect(mocks.nodeAgent.startAgentSessionOnNode.mock.calls[0][10]).not.toContain(
      'enriched prompt'
    );
    expect(mocks.container.launchVmAgentContainer).toHaveBeenCalledWith(
      expect.anything(),
      'node-1',
      expect.objectContaining({
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        projectId: 'project-1',
        chatSessionId: 'chat-session-1',
        repository: 'owner/repo',
        branch: 'main',
        workspaceDir: '/workspaces/repo',
        controlPlaneUrl: 'https://api.example.com',
        vmAgentPort: 8080,
      }),
      { nodeCallbackToken: 'node-callback-token' }
    );
    const launchConfig = mocks.container.launchVmAgentContainer.mock.calls[0][2];
    expect(JSON.stringify(launchConfig)).not.toContain('node-callback-token');
    expect(JSON.stringify(launchConfig)).not.toContain('profile-1');
    expect(JSON.stringify(launchConfig)).not.toContain('skill-1');
    expect(updates).toContainEqual(expect.objectContaining({ dispatchedAt: expect.any(String) }));
    expect(updates).toContainEqual(
      expect.objectContaining({
        status: 'in_progress',
        executionStep: 'running',
        workspaceId: 'workspace-1',
      })
    );
  });

  it('passes task mode through to task prompt and MCP token context exactly once', async () => {
    const { db, inserts } = makeDb();

    await launchInstantSession(db as never, env, {
      ...baseLaunchInput(),
      taskMode: 'task',
    });

    expect(mocks.projectData.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.projectData.persistMessage).toHaveBeenCalledTimes(1);
    expect(mocks.projectData.persistMessage).toHaveBeenCalledWith(
      expect.anything(),
      'project-1',
      'chat-session-1',
      'user',
      'prompt',
      null
    );
    expect(mocks.mcp.storeMcpToken).toHaveBeenCalledWith(
      expect.anything(),
      'mcp-token',
      expect.objectContaining({
        taskId: 'task-1',
        contextType: 'task',
        taskMode: 'task',
      }),
      expect.anything()
    );
    expect(mocks.nodeAgent.startAgentSessionOnNode).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        settingsResolved: true,
        model: null,
        effort: null,
        taskContext: { projectId: 'project-1', taskId: 'task-1', taskMode: 'task' },
      }),
      { projectId: 'project-1', taskId: 'task-1', taskMode: 'task', freshWorkspace: true },
      expect.anything(),
      undefined,
      expect.objectContaining({ formsEnabled: false, urlsEnabled: false, protocolVersion: 1 })
    );
    // The runtime contract is written by the agent-session row's upsert.
    const persistedContractUpdate = inserts.find((row) =>
      Boolean((row as { runtimeContractJson?: string }).runtimeContractJson)
    ) as { runtimeContractJson: string };
    const persistedContract = JSON.parse(persistedContractUpdate.runtimeContractJson);
    expect(persistedContract).toMatchObject({
      promptKind: 'task',
      taskContext: { projectId: 'project-1', taskId: 'task-1', taskMode: 'task' },
    });
    expect(mocks.nodeAgent.startAgentSessionOnNode.mock.calls[0][8]).toEqual(persistedContract);
    expect(mocks.nodeAgent.startAgentSessionOnNode.mock.calls[0][12]).toEqual(
      persistedContract.acpInteractions
    );
  });

  it('creates the session under the identity the task row already carries', async () => {
    const { db, updates } = makeDb();
    mocks.projectData.createSession.mockImplementationOnce(
      async (...args: unknown[]) => args[6] as string
    );

    const result = await launchInstantSession(db as never, env, {
      ...baseLaunchInput(),
      chatSessionId: 'reserved-chat-session',
    });

    expect(mocks.projectData.createSession).toHaveBeenCalledWith(
      expect.anything(),
      'project-1',
      'workspace-1',
      expect.any(String),
      'task-1',
      'user-1',
      'reserved-chat-session'
    );
    expect(result.chatSessionId).toBe('reserved-chat-session');
    expect(updates).toContainEqual(
      expect.objectContaining({
        chatSessionId: 'reserved-chat-session',
        workspaceId: 'workspace-1',
      })
    );
  });

  it('passes GitLab repository metadata to the VM agent create-workspace request', async () => {
    const gitlabMetadata = {
      userId: 'user-1',
      host: 'gitlab.com',
      gitlabProjectId: 12345,
      pathWithNamespace: 'group/gitlab-repo',
      webUrl: 'https://gitlab.com/group/gitlab-repo',
      httpUrlToRepo: 'https://gitlab.com/group/gitlab-repo.git',
      defaultBranch: 'main',
    };
    const { db } = makeDb([[gitlabMetadata]]);

    await launchInstantSession(db as never, env, {
      taskId: 'task-1',
      project: {
        ...project,
        id: 'gitlab-project-1',
        repository: 'group/gitlab-repo',
        repoProvider: 'gitlab',
        installationId: '',
      } as never,
      userId: 'user-1',
      initialPrompt: 'prompt',
      displayMessage: 'prompt',
      agentType: 'claude-code',
    });

    expect(mocks.nodeAgent.createWorkspaceOnNode).toHaveBeenCalledWith(
      'node-1',
      env,
      'user-1',
      expect.objectContaining({
        workspaceId: 'workspace-1',
        repository: 'group/gitlab-repo',
        branch: 'main',
        defaultBranch: 'main',
        baseBranch: 'main',
        repoProvider: 'gitlab',
        cloneUrl: 'https://gitlab.com/group/gitlab-repo.git',
        repositoryHost: 'gitlab.com',
        repositoryPath: 'group/gitlab-repo',
        callbackToken: 'workspace-callback-token',
        lightweight: true,
      }),
      { requestTimeoutMs: 120_000 }
    );
  });

  // Regression test for the 2026-07-18 instant-container outage: the standalone
  // vm-agent clones synchronously inside the create-workspace request, so the
  // instant path MUST use the cf-container create budget instead of the
  // interactive node-agent default (30s). This fails on pre-fix code, which
  // passed no timeout override.
  it('runs create-workspace under the configured cf-container create budget', async () => {
    const { db } = makeDb();
    mocks.nodeAgent.getCfContainerCreateWorkspaceTimeoutMs.mockReturnValue(90_000);

    await launchInstantSession(db as never, env, baseLaunchInput());

    expect(mocks.nodeAgent.getCfContainerCreateWorkspaceTimeoutMs).toHaveBeenCalledWith(env);
    expect(mocks.nodeAgent.createWorkspaceOnNode).toHaveBeenCalledWith(
      'node-1',
      env,
      'user-1',
      expect.objectContaining({
        workspaceId: 'workspace-1',
        lightweight: true,
        defaultBranch: 'main',
        baseBranch: 'main',
      }),
      { requestTimeoutMs: 90_000 }
    );
  });

  it.each([200, 403])(
    'uploads attachments between workspace creation and agent startup (upload status %s)',
    async (status) => {
      const { db } = makeDb();
      const key = 'temp-uploads/user-1/upload-1/debug.txt';
      const objects = new Map([[key, 'test']]);
      const get = vi.fn(async (objectKey: string) => {
        const bytes = objects.get(objectKey);
        return bytes === undefined
          ? null
          : {
              body: new Blob([bytes]).stream(),
              size: bytes.length,
              httpMetadata: { contentType: 'text/plain' },
            };
      });
      const remove = vi.fn(async (objectKey: string) => {
        objects.delete(objectKey);
      });
      const kept = new Map<string, string>();
      const head = vi.fn(async (objectKey: string) => (kept.has(objectKey) ? {} : null));
      const put = vi.fn(async (objectKey: string, body: ReadableStream) => {
        kept.set(objectKey, await new Response(body).text());
      });
      const attachmentEnv = { ...env, R2: { get, head, put, delete: remove } } as never;
      const attachment = {
        uploadId: 'upload-1',
        filename: 'debug.txt',
        size: 4,
        contentType: 'text/plain',
      };
      let upload: FormData;
      mocks.nodeAgent.fetchNodeAgent.mockImplementation(async (_node, _env, _url, request) => {
        upload = await new Response(request.body, { headers: request.headers }).formData();
        return new Response('{}', { status });
      });
      const launch = launchInstantSession(db as never, attachmentEnv, {
        taskId: 'task-1',
        project,
        userId: 'user-1',
        initialPrompt: 'Read debug.txt',
        displayMessage: 'Read debug.txt',
        agentType: 'claude-code',
        attachments: [attachment],
      });
      if (status === 200) {
        await expect(launch).resolves.toMatchObject({
          workspaceId: 'workspace-1',
          chatSessionId: 'chat-session-1',
        });
        // The person can open the file again from the chat: a copy is kept under the chat,
        // and the first message says which files it carried.
        expect([...kept]).toEqual([['chat-attachments/project-1/chat-session-1/upload-1', 'test']]);
        // Before the message exists: its card reads the copy as soon as the message is shown.
        expect(put.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.projectData.persistMessage.mock.invocationCallOrder[0]!
        );
        expect(mocks.projectData.persistMessage).toHaveBeenCalledWith(
          attachmentEnv,
          'project-1',
          'chat-session-1',
          'user',
          'Read debug.txt',
          { attachments: [attachment] }
        );
        expect(mocks.nodeAgent.fetchNodeAgent.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.nodeAgent.startAgentSessionOnNode.mock.invocationCallOrder[0]!
        );
        // A rejected initial agent handshake can delete its new container; the
        // staged upload must remain available until the R2 retention deadline.
        expect(remove).not.toHaveBeenCalled();
        expect(objects.get(key)).toBe('test');
        expect(await (upload!.get('files') as File).text()).toBe('test');
        expect(mocks.nodeAgent.startAgentSessionOnNode.mock.calls[0]?.[9]).toMatchObject({
          freshWorkspace: true,
        });
      } else {
        await expect(launch).rejects.toThrow('Attachment transfer failed for debug.txt: 403');
        expect(mocks.nodeAgent.createAgentSessionOnNode).not.toHaveBeenCalled();
        expect(mocks.nodeAgent.startAgentSessionOnNode).not.toHaveBeenCalled();
        expect(mocks.container.destroyVmAgentContainer).toHaveBeenCalledWith(
          attachmentEnv,
          'node-1'
        );
        expect(mocks.projectData.failSession).toHaveBeenCalledWith(
          attachmentEnv,
          'project-1',
          'chat-session-1',
          'Attachment transfer failed for debug.txt: 403'
        );
        expect(mocks.transitionTaskToTerminal).toHaveBeenCalledWith(
          attachmentEnv,
          expect.objectContaining({
            taskId: 'task-1',
            status: 'failed',
            executionStep: 'launch_failed',
            expectedWorkspaceId: 'workspace-1',
            expectedChatSessionId: 'chat-session-1',
            reason: 'Attachment transfer failed for debug.txt: 403',
            fillMissingStartedAt: false,
            stopWorkspace: false,
          })
        );
        expect(remove).not.toHaveBeenCalled();
      }
      expect(mocks.nodeAgent.createWorkspaceOnNode.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.nodeAgent.fetchNodeAgent.mock.invocationCallOrder[0]!
      );
      expect(get).toHaveBeenCalledWith('temp-uploads/user-1/upload-1/debug.txt');
      const [nodeId, , url, request] = mocks.nodeAgent.fetchNodeAgent.mock.calls[0]!;
      expect(nodeId).toBe('node-1');
      expect(new URL(url).pathname).toBe('/workspaces/workspace-1/files/upload');
      expect(request.body).toBeInstanceOf(ReadableStream);
      expect(await (upload!.get('files') as File).text()).toBe('test');
      expect(mocks.projectData.recordInitialAttachmentDelivery).toHaveBeenCalledWith(
        attachmentEnv,
        'project-1',
        'chat-session-1',
        'workspace-1',
        status === 200 ? 'queued' : 'failed'
      );
    }
  );

  it('marks the workspace error and destroys the container when launch fails', async () => {
    const { db, updates } = makeDb();
    mocks.nodeAgent.waitForNodeAgentReady.mockRejectedValueOnce(
      new Error('agent never became ready')
    );

    await expect(
      launchInstantSession(db as never, env, {
        taskId: 'task-1',
        project,
        userId: 'user-1',
        initialPrompt: 'prompt',
        displayMessage: 'prompt',
        agentType: 'claude-code',
        agentProfileId: 'profile-1',
        skillId: 'skill-1',
        overrides: { model: 'claude-sonnet-4-5-20250929', effort: 'auto' },
      })
    ).rejects.toThrow('agent never became ready');

    // The best-effort cleanup must tear down the launched container and mark
    // the workspace errored so a failed cold start does not leak resources.
    expect(mocks.container.destroyVmAgentContainer).toHaveBeenCalledWith(env, 'node-1');
    expect(updates).toContainEqual(expect.objectContaining({ status: 'error' }));
  });

  // Capacity containment for the create-workspace timeout (security review):
  // the Worker-side race does not abort the in-container clone, so the ONLY
  // bound on a stalled create's container-slot hold is this immediate destroy.
  // A timed-out create must tear the container down, not leave it running.
  it('destroys the container when create-workspace times out', async () => {
    const { db, updates } = makeDb();
    mocks.nodeAgent.createWorkspaceOnNode.mockRejectedValueOnce(
      new Error('Request timed out after 120000ms')
    );

    await expect(launchInstantSession(db as never, env, baseLaunchInput())).rejects.toThrow(
      'Request timed out after 120000ms'
    );

    expect(mocks.container.destroyVmAgentContainer).toHaveBeenCalledWith(env, 'node-1');
    expect(updates).toContainEqual(
      expect.objectContaining({ status: 'error', errorMessage: 'Request timed out after 120000ms' })
    );
    expect(mocks.transitionTaskToTerminal).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        taskId: 'task-1',
        status: 'failed',
        executionStep: 'launch_failed',
        reason: 'Request timed out after 120000ms',
        fillMissingStartedAt: false,
        stopWorkspace: false,
      })
    );
  });

  it('honors a configured raw container workspace base directory', async () => {
    const { db } = makeDb();
    const envWithWorkspaceBase = {
      ...(env as Record<string, unknown>),
      CF_CONTAINER_WORKSPACE_BASE_DIR: '/workspace-root',
    } as never;

    await launchInstantSession(db as never, envWithWorkspaceBase, {
      taskId: 'task-1',
      project: { ...project, repository: 'https://github.com/owner/custom-repo.git' } as never,
      userId: 'user-1',
      initialPrompt: 'prompt',
      displayMessage: 'prompt',
      agentType: 'claude-code',
    });

    expect(mocks.container.launchVmAgentContainer).toHaveBeenCalledWith(
      expect.anything(),
      'node-1',
      expect.objectContaining({
        workspaceDir: '/workspace-root/custom-repo',
      }),
      expect.anything()
    );
  });
});
