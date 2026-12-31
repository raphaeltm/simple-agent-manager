import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const recoveryMocks = vi.hoisted(() => ({
  loadContext: vi.fn(),
  loadLiveAuthority: vi.fn(),
  persistLiveResumed: vi.fn(),
  transcriptStart: vi.fn(),
  recoveryPointStart: vi.fn(),
  failedRestoreStart: vi.fn(),
  startWithQueuedPrompt: vi.fn(),
  persistRecovering: vi.fn(),
  persistRecovered: vi.fn(),
  persistFailed: vi.fn(),
  persistSleepingAfterRevoked: vi.fn(),
  signNodeCallbackToken: vi.fn(),
  signCurrentNodeCallbackToken: vi.fn(),
  signCallbackToken: vi.fn(),
  signCurrentWorkspaceCallbackToken: vi.fn(),
  signNodeManagementToken: vi.fn(),
  commitWake: vi.fn(),
  prepareRestoreMcp: vi.fn(),
  loadRestoreWorkspace: vi.fn(),
  revokeRestoreMcp: vi.fn(),
}));

vi.mock('../../../src/durable-objects/vm-agent-container-recovery', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../src/durable-objects/vm-agent-container-recovery')
    >();
  return {
    ...actual,
    loadRuntimeRecoveryContext: recoveryMocks.loadContext,
    persistRuntimeRecovering: recoveryMocks.persistRecovering,
    persistRuntimeRecovered: recoveryMocks.persistRecovered,
  };
});

vi.mock('../../../src/durable-objects/vm-agent-container-agent-resume', () => ({
  liveAgentResumeCommitFence: () => ({ sql: 'observed_runtime_guard', bindings: [] }),
  loadLiveAgentResumeAuthority: recoveryMocks.loadLiveAuthority,
  persistLiveAgentResumed: recoveryMocks.persistLiveResumed,
}));

vi.mock('../../../src/durable-objects/vm-agent-container-recovery-failure', () => ({
  persistRuntimeRecoveryFailed: recoveryMocks.persistFailed,
}));

vi.mock('../../../src/services/instant-transcript-fallback', () => ({
  instantTranscriptFallbackStart: recoveryMocks.transcriptStart,
  instantRecoveryPointStart: recoveryMocks.recoveryPointStart,
  instantFailedRestoreStart: recoveryMocks.failedRestoreStart,
  instantStartWithQueuedPrompt: recoveryMocks.startWithQueuedPrompt,
}));

vi.mock('../../../src/services/container-wake-commit', () => ({
  commitContainerWakeFromSleep: recoveryMocks.commitWake,
}));

vi.mock('../../../src/services/instant-restore-workspace', () => ({
  loadInstantRestoreWorkspace: recoveryMocks.loadRestoreWorkspace,
}));

vi.mock('../../../src/services/session-restore-mcp', () => ({
  prepareSessionRestoreMcp: recoveryMocks.prepareRestoreMcp,
}));

vi.mock('../../../src/services/jwt', () => ({
  signNodeCallbackToken: recoveryMocks.signNodeCallbackToken,
  signCurrentNodeCallbackToken: recoveryMocks.signNodeCallbackToken,
  signCallbackToken: recoveryMocks.signCallbackToken,
  signCurrentWorkspaceCallbackToken: recoveryMocks.signCallbackToken,
  signNodeManagementToken: recoveryMocks.signNodeManagementToken,
}));

vi.mock('../../../src/durable-objects/vm-agent-container-runtime', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../src/durable-objects/vm-agent-container-runtime')
    >();
  return {
    ...actual,
    persistRuntimeSleepingAfterRevokedWake: recoveryMocks.persistSleepingAfterRevoked,
  };
});

import * as schema from '../../../src/db/schema';
import { VmAgentContainer } from '../../../src/durable-objects/vm-agent-container';
import {
  RUNTIME_RECOVERY_DEGRADED_MESSAGE,
  type RuntimeRecoveryState,
} from '../../../src/durable-objects/vm-agent-container-recovery';
import { SAM_TOOLS_AUTH_KEY } from '../../../src/durable-objects/vm-agent-container-sam-tools-forward';
import type { Env } from '../../../src/env';
import { buildAcpInteractionRuntimeConfig } from '../../../src/services/acp-interaction-runtime-config';
import { invalidateAdminSettings, updateAdminSettings } from '../../../src/services/admin-settings';
import { SessionRecoveryAuthorityRevokedError } from '../../../src/services/session-recovery-authority';
import { createAdminSettingsEnv } from '../../helpers/admin-settings-env';
import { createSchemaTables } from '../../helpers/sqlite-d1';

const launchConfig = {
  nodeId: 'node-1',
  workspaceId: 'workspace-1',
  projectId: 'project-1',
  chatSessionId: 'chat-1',
  repository: 'owner/repo',
  branch: 'main',
  workspaceDir: '/workspaces/repo',
  controlPlaneUrl: 'https://api.example.test',
  vmAgentPort: 8080,
};

const runtimeContext = {
  userId: 'user-1',
  chatSessionId: 'chat-1',
  agentSessionId: 'agent-session-1',
  agentType: 'codex',
  runtimeIncarnationId: 'incarnation-1',
  runtimeContract: {
    version: 1,
    agentType: 'codex',
    settingsResolved: true,
    model: 'gpt-6.1-sol',
    effort: 'xhigh',
    permissionMode: 'default',
    opencodeProvider: null,
    opencodeBaseUrl: null,
    promptKind: 'task',
    taskContext: { projectId: 'project-1', taskId: 'task-1', taskMode: 'task' },
    acpInteractions: buildAcpInteractionRuntimeConfig(
      { ACP_INTERACTIONS_ENABLED: 'true' } as Env,
      'task'
    ),
  },
};

type PrivateContainer = {
  proxyHttpAuthorized: (this: unknown, request: Request, port?: number) => Promise<Response>;
  ensureAwake: (this: unknown) => Promise<unknown>;
  beginUnexpectedRecovery: (this: unknown, input: unknown) => Promise<unknown>;
  wakeFromSnapshot: (
    this: unknown,
    recovery: RuntimeRecoveryState,
    guard?: { taskId: string; projectId: string; chatSessionId: string }
  ) => Promise<unknown>;
  degradeRecovery: (this: unknown, ...args: unknown[]) => Promise<unknown>;
  exhaustRecovery: (this: unknown, ...args: unknown[]) => Promise<unknown>;
  withLifecycleLock: (this: unknown, operation: () => Promise<unknown>) => Promise<unknown>;
  prepareForRequest: (this: unknown) => Promise<unknown>;
  abortRevokedSourceTaskWake: (
    this: unknown,
    guard: { taskId: string; projectId: string; chatSessionId: string }
  ) => Promise<void>;
};

const privateContainer = VmAgentContainer.prototype as unknown as PrivateContainer;

function makeStorage(initialLifecycle: string) {
  const values = new Map<string, unknown>([
    ['lifecycleStatus', initialLifecycle],
    ['launchConfig', launchConfig],
  ]);
  return {
    values,
    storage: {
      get: vi.fn(async (key: string) => values.get(key)),
      put: vi.fn(async (key: string, value: unknown) => {
        values.set(key, value);
      }),
      delete: vi.fn(async (key: string) => {
        values.delete(key);
      }),
    },
  };
}

function supportedContractCapabilities() {
  return Response.json({ sessionRuntimeContract: { supported: true, version: 1 } });
}

function makeRecoveryFake(input?: {
  lifecycle?: string;
  restoreResponse?: Response;
  capabilityResponse?: Response;
  createResponse?: Response;
  workspaceResponse?: Response;
  maxAttempts?: number;
}) {
  const { values, storage } = makeStorage(input?.lifecycle ?? 'sleeping');
  const signalSessionWakeReady = vi.fn().mockResolvedValue(1);
  const fake = {
    env: {
      CF_CONTAINER_RECOVERY_MAX_ATTEMPTS: String(input?.maxAttempts ?? 2),
      CF_CONTAINER_CREATE_WORKSPACE_TIMEOUT_MS: '90001',
      PROJECT_DATA: {
        idFromName: vi.fn(() => 'project-1'),
        get: vi.fn(() => ({ signalSessionWakeReady })),
      },
    },
    ctx: {
      storage,
      waitUntil: vi.fn(),
      container: {
        running: true,
        getTcpPort: (_port: number) => ({
          fetch: (_url: string, request: Request) => fake.containerFetch(request, _port),
        }),
      },
    },
    wakeChain: Promise.resolve(),
    lifecycleChain: Promise.resolve(),
    defaultPort: 8080,
    proxyHttpAuthorized: privateContainer.proxyHttpAuthorized,
    clearSourceTaskWakeGuard: vi.fn().mockResolvedValue(undefined),
    assertSourceTaskGuard: vi.fn().mockResolvedValue(undefined),
    ensureAwake: privateContainer.ensureAwake,
    beginUnexpectedRecovery: privateContainer.beginUnexpectedRecovery,
    wakeFromSnapshot: privateContainer.wakeFromSnapshot,
    degradeRecovery: privateContainer.degradeRecovery,
    exhaustRecovery: privateContainer.exhaustRecovery,
    withLifecycleLock: privateContainer.withLifecycleLock,
    prepareForRequest: privateContainer.prepareForRequest,
    abortRevokedSourceTaskWake: privateContainer.abortRevokedSourceTaskWake,
    getRuntimeSettings: () => ({
      portReadyTimeoutMs: 30_000,
      activeWorkMaxMs: 2 * 60 * 60 * 1000,
      keepaliveRenewIntervalMs: 5 * 60 * 1000,
      recoveryMaxAttempts: input?.maxAttempts ?? 2,
    }),
    clearKeepaliveSchedule: vi.fn().mockResolvedValue(undefined),
    markActiveWorkEnded: vi.fn().mockResolvedValue(undefined),
    startRuntime: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    containerFetch: vi.fn(async (request: Request) => {
      if (new URL(request.url).pathname.endsWith('/agent-capabilities')) {
        return input?.capabilityResponse ?? supportedContractCapabilities();
      }
      if (request.method === 'POST' && new URL(request.url).pathname === '/workspaces')
        return (
          input?.workspaceResponse ??
          Response.json({ id: 'workspace-1', status: 'running' }, { status: 201 })
        );
      if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/agent-sessions'))
        return (
          input?.createResponse ?? Response.json({ sessionId: 'agent-session-1' }, { status: 201 })
        );
      return (
        input?.restoreResponse?.clone() ??
        Response.json({ status: 'restored', degradation: 'none', skipped: [] })
      );
    }),
    getState: vi.fn().mockResolvedValue({ status: 'running' }),
  };
  return { fake, values, storage, signalSessionWakeReady };
}

async function callEnsureAwake(fake: unknown) {
  return privateContainer.ensureAwake.call(fake) as Promise<{
    ok: boolean;
    status: string;
    code?: string;
  }>;
}

async function callResumeRuntime(fake: unknown) {
  return (
    VmAgentContainer.prototype as unknown as {
      resumeRuntime: (
        this: unknown,
        agentSessionId?: string
      ) => Promise<{ ok: boolean; status: string; code?: string }>;
    }
  ).resumeRuntime.call(fake, 'agent-session-1');
}

function callProxyHttp(fake: unknown, request: Request): Promise<Response> {
  return (
    VmAgentContainer.prototype as unknown as {
      proxyHttp: (this: unknown, request: Request) => Promise<Response>;
    }
  ).proxyHttp.call(fake, request);
}

beforeEach(() => {
  vi.clearAllMocks();
  recoveryMocks.transcriptStart.mockResolvedValue(null);
  recoveryMocks.startWithQueuedPrompt.mockImplementation(async (_env, _input, start) => start);
  recoveryMocks.recoveryPointStart.mockResolvedValue(null);
  recoveryMocks.loadContext.mockResolvedValue(runtimeContext);
  recoveryMocks.loadLiveAuthority.mockResolvedValue({
    status: 'stopped',
    stopped_at: '2026-12-08T00:00:00Z',
    suspended_at: null,
  });
  recoveryMocks.persistLiveResumed.mockResolvedValue(true);
  recoveryMocks.persistRecovering.mockResolvedValue(undefined);
  recoveryMocks.persistRecovered.mockResolvedValue(true);
  recoveryMocks.persistFailed.mockResolvedValue(undefined);
  recoveryMocks.persistSleepingAfterRevoked.mockResolvedValue(undefined);
  recoveryMocks.signNodeCallbackToken.mockResolvedValue('fresh-node-token');
  recoveryMocks.signCallbackToken.mockResolvedValue('fresh-workspace-token');
  recoveryMocks.signNodeManagementToken.mockResolvedValue({ token: 'management-token' });
  recoveryMocks.commitWake.mockResolvedValue(undefined);
  recoveryMocks.revokeRestoreMcp.mockResolvedValue(undefined);
  recoveryMocks.loadRestoreWorkspace.mockResolvedValue({
    workspaceId: 'workspace-1',
    repository: 'owner/repo',
    branch: 'sam/task',
    baseBranch: 'develop',
    defaultBranch: 'develop',
    repoProvider: 'github',
    cloneUrl: null,
    repositoryHost: null,
    repositoryPath: null,
  });
  recoveryMocks.prepareRestoreMcp.mockResolvedValue({
    mcpServers: [
      { name: 'sam-mcp', url: 'https://api.example.test/mcp', token: 'fresh-restore-mcp-token' },
    ],
    revoke: recoveryMocks.revokeRestoreMcp,
    token: 'fresh-restore-mcp-token',
  });
});

afterEach(() => vi.restoreAllMocks());

describe('SAM tools auth on wake', () => {
  const endedEntry = [{ agentSessionId: 'ended-session', token: 'ended-token' }];
  const internalEntry = {
    name: 'sam-mcp',
    url: 'http://sam-tools.internal/s/agent-session-1/mcp',
    token: 'sam-slot-stand-in.internal',
  };
  let settings: ReturnType<typeof createAdminSettingsEnv>;

  beforeEach(async () => {
    settings = createAdminSettingsEnv({ BASE_DOMAIN: 'example.test' });
    createSchemaTables(settings.sqlite, [schema.mcpConnections]);
    invalidateAdminSettings(settings.env);
    // The real preparation: it mints and stores the woken session's token and builds its entry.
    const actual = await vi.importActual<
      typeof import('../../../src/services/session-restore-mcp')
    >('../../../src/services/session-restore-mcp');
    recoveryMocks.prepareRestoreMcp.mockImplementation(actual.prepareSessionRestoreMcp);
  });
  afterEach(() => settings.sqlite.close());

  /**
   * Wakes the container; returns every body sent into it and the one token SAM minted.
   * `running`: the previous container never went away, so the start finds it running.
   */
  async function wake(
    capabilities: Record<string, unknown>,
    { running = false, recorded = endedEntry as unknown[] } = {}
  ) {
    const { fake, values } = makeRecoveryFake({
      capabilityResponse: Response.json({
        sessionRuntimeContract: { supported: true, version: 1 },
        ...capabilities,
      }),
    });
    Object.assign(fake.env, settings.env);
    values.set(SAM_TOOLS_AUTH_KEY, recorded);
    fake.ctx.container.running = running;
    fake.startRuntime.mockImplementation(async () => {
      fake.ctx.container.running = true;
    });
    let recordedAtCreate: unknown;
    const sent = new Map<string, string>();
    const containerFetch = fake.containerFetch.getMockImplementation()!;
    fake.containerFetch.mockImplementation(async (request: Request) => {
      const step = new URL(request.url).pathname.split('/').at(-1)!;
      sent.set(step, await request.clone().text());
      if (step === 'agent-sessions') recordedAtCreate = values.get(SAM_TOOLS_AUTH_KEY);
      return containerFetch(request);
    });

    expect(await callEnsureAwake(fake)).toMatchObject({ ok: true, status: 'running' });

    const { keys } = await settings.env.KV.list({ prefix: 'mcp:' });
    expect(keys).toHaveLength(1);
    return { recordedAtCreate, sent, token: keys[0]!.name.slice('mcp:'.length) };
  }
  const deliveredEntry = (sent: Map<string, string>) =>
    JSON.parse(sent.get('agent-sessions')!).mcpServers[0];

  it('restore: sends the address and records only the fresh token, before the session exists', async () => {
    const { recordedAtCreate, sent, token } = await wake({ samToolsLocalAddress: true });

    expect(recordedAtCreate).toEqual([{ agentSessionId: 'agent-session-1', token }]);
    expect(deliveredEntry(sent)).toEqual(internalEntry);
    expect([...sent.keys()]).toEqual([
      'agent-capabilities',
      'workspaces',
      'agent-sessions',
      'restore',
    ]);
    expect([...sent.values()].join()).not.toContain(token);
  });

  it('fresh start: sends the address and never the token', async () => {
    recoveryMocks.transcriptStart.mockImplementation(async (_env, input) => ({
      agentType: 'codex',
      mcpServers: input.mcpServers,
    }));
    const { sent, token } = await wake({ samToolsLocalAddress: true });

    expect(JSON.parse(sent.get('start')!).mcpServers).toEqual([internalEntry]);
    expect([...sent.values()].join()).not.toContain(token);
  });

  it('an image without the capability gets the direct entry and records nothing', async () => {
    const { recordedAtCreate, sent, token } = await wake({});

    expect(recordedAtCreate).toEqual([]);
    expect(deliveredEntry(sent)).toEqual({
      name: 'sam-mcp',
      url: 'https://api.example.test/mcp',
      token,
    });
  });

  it('a container still running on the address keeps it, whatever it answers now', async () => {
    const { recordedAtCreate, sent, token } = await wake({}, { running: true });

    expect(recordedAtCreate).toEqual([{ agentSessionId: 'agent-session-1', token }]);
    expect(deliveredEntry(sent)).toEqual(internalEntry);
    expect([...sent.values()].join()).not.toContain(token);
  });

  it('a container still running with nothing recorded is an older image: direct entry', async () => {
    const { recordedAtCreate, sent, token } = await wake({}, { running: true, recorded: [] });

    expect(recordedAtCreate).toEqual([]);
    expect(deliveredEntry(sent)).toMatchObject({ url: 'https://api.example.test/mcp', token });
  });

  it.each([
    ['a new container', false],
    ['a container still running on the address', true],
  ])('the setting off gives the direct entry and records nothing: %s', async (_name, running) => {
    await updateAdminSettings(settings.env, {
      changes: [{ name: 'chat.instantSamToolsLocalAddressEnabled', value: false }],
      actorUserId: 'admin',
    });
    const { recordedAtCreate, sent, token } = await wake(
      { samToolsLocalAddress: true },
      { running }
    );

    expect(recordedAtCreate).toEqual([]);
    expect(deliveredEntry(sent)).toMatchObject({ url: 'https://api.example.test/mcp', token });
  });
});

describe('VmAgentContainer snapshot recovery state machine', () => {
  it('signals only the committed Instant incarnation after D1 and lifecycle are running', async () => {
    const { fake, values, signalSessionWakeReady } = makeRecoveryFake();
    signalSessionWakeReady.mockImplementation(async () => {
      expect(values.get('lifecycleStatus')).toBe('running');
      expect(values.has('runtimeRecovery')).toBe(false);
      expect(recoveryMocks.persistRecovered).toHaveBeenCalledOnce();
      return 1;
    });
    expect(await callEnsureAwake(fake)).toMatchObject({ ok: true, status: 'running' });
    expect(signalSessionWakeReady).toHaveBeenCalledWith(
      expect.objectContaining({
        chatSessionId: 'chat-1',
        workspaceId: 'workspace-1',
        agentSessionId: 'agent-session-1',
        fence: { runtime: 'cf-container', nodeId: 'node-1', runtimeIncarnationId: 'incarnation-1' },
        runtimeReadyAt: expect.any(Number),
      })
    );
    expect(fake.ctx.waitUntil).toHaveBeenCalledOnce();
  });

  it('revalidates inside the lifecycle lock before committing a restored guarded wake', async () => {
    const { fake, values } = makeRecoveryFake();
    const sourceTaskGuard = {
      taskId: 'parent-1',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
    };
    fake.assertSourceTaskGuard
      .mockResolvedValueOnce(undefined) // before startRuntime
      .mockResolvedValueOnce(undefined) // after capability, before metadata lookup
      .mockResolvedValueOnce(undefined) // before workspace hydration
      .mockResolvedValueOnce(undefined) // after workspace hydration, before preparing credentials
      .mockResolvedValueOnce(undefined) // before create fetch
      .mockResolvedValueOnce(undefined) // after create, before restore fetch
      .mockResolvedValueOnce(undefined) // after restore
      .mockRejectedValueOnce(new SessionRecoveryAuthorityRevokedError('source_task_guard')); // inside lock
    const recovery: RuntimeRecoveryState = {
      version: 1,
      phase: 'waking',
      trigger: 'idle',
      cause: { kind: 'idle_sleep' },
      attempts: 1,
      promptDisposition: 'none',
      agentSessionId: 'agent-session-1',
      startedAt: 1,
      updatedAt: 1,
    };

    await expect(
      (
        privateContainer.wakeFromSnapshot as unknown as (
          this: unknown,
          recovery: RuntimeRecoveryState,
          guard: typeof sourceTaskGuard
        ) => Promise<unknown>
      ).call(fake, recovery, sourceTaskGuard)
    ).rejects.toBeInstanceOf(SessionRecoveryAuthorityRevokedError);

    expect(fake.startRuntime).toHaveBeenCalledOnce();
    expect(fake.containerFetch).toHaveBeenCalledTimes(4);
    expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
    expect(fake.stop).toHaveBeenCalledOnce();
    expect(values.get('lifecycleStatus')).toBe('sleeping');
  });

  it('compensates when authority is revoked after the recovered D1 commit', async () => {
    const { fake, values } = makeRecoveryFake();
    const sourceTaskGuard = {
      taskId: 'parent-post-commit',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
    };
    fake.assertSourceTaskGuard
      .mockResolvedValueOnce(undefined) // before startRuntime
      .mockResolvedValueOnce(undefined) // after capability, before metadata lookup
      .mockResolvedValueOnce(undefined) // before workspace hydration
      .mockResolvedValueOnce(undefined) // after workspace hydration, before preparing credentials
      .mockResolvedValueOnce(undefined) // before create fetch
      .mockResolvedValueOnce(undefined) // after create, before restore fetch
      .mockResolvedValueOnce(undefined) // after restore
      .mockResolvedValueOnce(undefined) // inside lock, before D1 commit
      .mockRejectedValueOnce(new SessionRecoveryAuthorityRevokedError('source_task_guard')); // after D1 commit
    const recovery: RuntimeRecoveryState = {
      version: 1,
      phase: 'waking',
      trigger: 'idle',
      cause: { kind: 'idle_sleep' },
      attempts: 1,
      promptDisposition: 'none',
      agentSessionId: 'agent-session-1',
      startedAt: 1,
      updatedAt: 1,
    };

    await expect(
      (
        privateContainer.wakeFromSnapshot as unknown as (
          this: unknown,
          recovery: RuntimeRecoveryState,
          guard: typeof sourceTaskGuard
        ) => Promise<unknown>
      ).call(fake, recovery, sourceTaskGuard)
    ).rejects.toBeInstanceOf(SessionRecoveryAuthorityRevokedError);

    expect(recoveryMocks.persistRecovered).toHaveBeenCalledOnce();
    expect(recoveryMocks.persistSleepingAfterRevoked).toHaveBeenCalledWith(fake.env, launchConfig);
    expect(fake.stop).toHaveBeenCalledOnce();
    expect(values.get('lifecycleStatus')).toBe('sleeping');
  });

  it('does not let revoked-wake compensation overwrite an explicit stopping state', async () => {
    const { fake, values } = makeRecoveryFake({ lifecycle: 'stopping' });
    const sourceTaskGuard = {
      taskId: 'parent-stopping',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
    };
    values.set('sourceTaskWakeGuard', sourceTaskGuard);

    await privateContainer.abortRevokedSourceTaskWake.call(fake, sourceTaskGuard);

    expect(values.get('lifecycleStatus')).toBe('stopping');
    expect(recoveryMocks.persistSleepingAfterRevoked).not.toHaveBeenCalled();
    expect(fake.stop).not.toHaveBeenCalled();
    expect(fake.clearKeepaliveSchedule).not.toHaveBeenCalled();
    expect(fake.markActiveWorkEnded).not.toHaveBeenCalled();
  });

  it('does not let a stale source guard stop a newer guarded wake owner', async () => {
    const { fake, values } = makeRecoveryFake({ lifecycle: 'restoring' });
    const staleGuard = {
      taskId: 'parent-stale',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
    };
    values.set('sourceTaskWakeGuard', {
      taskId: 'parent-current',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
    });

    await privateContainer.abortRevokedSourceTaskWake.call(fake, staleGuard);

    expect(values.get('lifecycleStatus')).toBe('restoring');
    expect(recoveryMocks.persistSleepingAfterRevoked).not.toHaveBeenCalled();
    expect(fake.stop).not.toHaveBeenCalled();
  });

  it('resumes a deliberately stopped host in the same live container without checkpoint recovery', async () => {
    const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
    fake.containerFetch.mockImplementation(async (request: Request) => {
      if (request.method === 'GET')
        return Response.json({
          sessions: [
            {
              id: 'agent-session-1',
              workspaceId: 'workspace-1',
              status: 'stopped',
            },
          ],
        });
      expect(new URL(request.url).pathname).toBe(
        '/workspaces/workspace-1/agent-sessions/agent-session-1/resume'
      );
      expect(await request.json()).toEqual({
        restoreAgent: true,
        resumeAttemptId: expect.any(String),
      });
      return Response.json({
        id: 'agent-session-1',
        workspaceId: 'workspace-1',
        status: 'running',
      });
    });
    const result = await callResumeRuntime(fake);
    expect(result).toEqual({ ok: true, status: 'running' });
    expect(fake.startRuntime).not.toHaveBeenCalled();
    expect(recoveryMocks.persistRecovering).not.toHaveBeenCalled();
    expect(values.get('runtimeRecovery')).toBeUndefined();
  });

  it('reconciles stale D1 state only after proving the target SessionHost is live', async () => {
    const { fake } = makeRecoveryFake({ lifecycle: 'running' });
    fake.containerFetch.mockResolvedValueOnce(
      Response.json({
        sessions: [{ id: 'agent-session-1', status: 'running', hostStatus: 'ready' }],
      })
    );

    const result = await callResumeRuntime(fake);

    expect(result).toEqual({ ok: true, status: 'running' });
    expect(recoveryMocks.loadContext).toHaveBeenCalledWith(fake.env, {
      workspaceId: 'workspace-1',
      preferredAgentSessionId: 'agent-session-1',
    });
    expect(recoveryMocks.signNodeManagementToken).toHaveBeenCalledWith(
      'user-1',
      'node-1',
      'workspace-1',
      fake.env
    );
    const probeRequest = fake.containerFetch.mock.calls[0]?.[0] as Request;
    expect(probeRequest.headers.get('Authorization')).toBe('Bearer management-token');
    expect(probeRequest.headers.get('X-SAM-Workspace-Id')).toBe('workspace-1');
    expect(fake.startRuntime).not.toHaveBeenCalled();
    expect(recoveryMocks.persistRecovered).toHaveBeenCalledWith(
      fake.env,
      expect.objectContaining({ agentSessionId: 'agent-session-1' }),
      'none',
      { sql: 'observed_runtime_guard', bindings: [] }
    );
  });

  it('treats a malformed sessions-probe body as a transport interruption and still recovers', async () => {
    // probeLiveRuntimeSession replaced a blind
    // `(await response.json()) as { sessions?: Array<...> }` cast with a
    // validated readResponseJson() parse. Both the pre-fix blind cast (via
    // `"not-an-array".some is not a function`) and the post-fix schema
    // validation throw for this shape — proving resumeRuntime's existing
    // catch (kind: 'transport_interrupted') still recovers gracefully rather
    // than surfacing an uncaught exception.
    const { fake } = makeRecoveryFake({ lifecycle: 'running' });
    fake.containerFetch
      .mockResolvedValueOnce(new Response('{"sessions": "not-an-array"}', { status: 200 }))
      .mockResolvedValueOnce(supportedContractCapabilities())
      .mockResolvedValueOnce(
        Response.json({ id: 'workspace-1', status: 'running' }, { status: 201 })
      )
      .mockResolvedValueOnce(Response.json({ sessionId: 'agent-session-1' }, { status: 201 }))
      .mockResolvedValueOnce(
        Response.json({ status: 'restored', degradation: 'none', skipped: [] })
      );

    const result = await callResumeRuntime(fake);

    expect(result).toEqual({ ok: true, status: 'running' });
    expect(fake.startRuntime).toHaveBeenCalledTimes(1);
  });

  it('restores instead of falsely resuming when D1 says recovery but SessionHost is missing', async () => {
    const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
    fake.containerFetch
      .mockResolvedValueOnce(
        Response.json({ sessions: [{ id: 'agent-session-1', status: 'running' }] })
      )
      .mockResolvedValueOnce(supportedContractCapabilities())
      .mockResolvedValueOnce(
        Response.json({ id: 'workspace-1', status: 'running' }, { status: 201 })
      )
      .mockResolvedValueOnce(Response.json({ sessionId: 'agent-session-1' }, { status: 201 }))
      .mockResolvedValueOnce(
        Response.json({ status: 'restored', degradation: 'none', skipped: [] })
      );

    const result = await callResumeRuntime(fake);

    expect(result).toEqual({ ok: true, status: 'running' });
    expect(fake.startRuntime).toHaveBeenCalledTimes(1);
    expect(recoveryMocks.persistRecovering).toHaveBeenCalledTimes(1);
    expect(values.has('runtimeRecovery')).toBe(false);
  });

  it('does not reconcile running when an explicit stop crosses the SessionHost probe', async () => {
    let finishProbe!: (response: Response) => void;
    const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
    fake.containerFetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishProbe = resolve;
        })
    );
    const stopForUser = (
      VmAgentContainer.prototype as unknown as {
        stopForUser: (this: unknown) => Promise<void>;
      }
    ).stopForUser;

    const resume = callResumeRuntime(fake);
    await vi.waitFor(() => expect(fake.containerFetch).toHaveBeenCalledTimes(1));
    await stopForUser.call(fake);
    finishProbe(
      Response.json({
        sessions: [{ id: 'agent-session-1', status: 'running', hostStatus: 'ready' }],
      })
    );

    await expect(resume).resolves.toMatchObject({
      ok: false,
      status: 'stopped',
      code: 'RUNTIME_STOPPED',
    });
    expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
    expect(values.get('lifecycleStatus')).toBe('stopping');
  });

  it.each([
    ['missing', {}],
    ['malformed', { sessionRuntimeContract: 'yes' }],
    ['future version', { sessionRuntimeContract: { supported: true, version: 2 } }],
    ['unsupported', { sessionRuntimeContract: { supported: false, version: 1 } }],
  ])(
    'degrades safely without restore for %s runtime contract capability',
    async (_name, payload) => {
      const { fake, values } = makeRecoveryFake({ capabilityResponse: Response.json(payload) });
      const result = await callEnsureAwake(fake);
      expect(result).toMatchObject({ ok: false, status: 'degraded' });
      expect(fake.containerFetch).toHaveBeenCalledOnce();
      const request = fake.containerFetch.mock.calls[0]?.[0] as Request;
      expect(request.method).toBe('GET');
      expect(new URL(request.url).pathname).toBe('/workspaces/workspace-1/agent-capabilities');
      expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
      expect(recoveryMocks.persistFailed).not.toHaveBeenCalled();
      expect(values.get('runtimeRecovery')).toMatchObject({ phase: 'degraded' });
    }
  );

  it('fails closed if canonical workspace hydration is refused, without minting MCP credentials or restoring', async () => {
    const { fake, values } = makeRecoveryFake({
      workspaceResponse: Response.json({ error: 'FORBIDDEN' }, { status: 403 }),
    });
    expect(await callEnsureAwake(fake)).toMatchObject({ ok: false, status: 'degraded' });
    expect(fake.containerFetch).toHaveBeenCalledTimes(2);
    expect(
      fake.containerFetch.mock.calls.map(([request]) => new URL(request.url).pathname)
    ).toEqual(['/workspaces/workspace-1/agent-capabilities', '/workspaces']);
    expect(recoveryMocks.prepareRestoreMcp).not.toHaveBeenCalled();
    expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
    expect(fake.stop).toHaveBeenCalledOnce();
    expect(values.get('runtimeRecovery')).toMatchObject({ phase: 'degraded' });
  });

  it('revokes fresh MCP credentials and stops runtime if session creation is refused', async () => {
    const { fake, values } = makeRecoveryFake({
      createResponse: Response.json({ error: 'FORBIDDEN' }, { status: 403 }),
    });
    const result = await callEnsureAwake(fake);
    expect(result).toMatchObject({ ok: false, status: 'degraded' });
    expect(fake.containerFetch).toHaveBeenCalledTimes(3);
    expect(
      fake.containerFetch.mock.calls.map(([request]) => new URL(request.url).pathname)
    ).toEqual([
      '/workspaces/workspace-1/agent-capabilities',
      '/workspaces',
      '/workspaces/workspace-1/agent-sessions',
    ]);
    expect(recoveryMocks.revokeRestoreMcp).toHaveBeenCalledOnce();
    expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
    expect(fake.stop).toHaveBeenCalledOnce();
    expect(values.get('runtimeRecovery')).toMatchObject({ phase: 'degraded' });
  });
  it('revokes prepared MCP credentials on a failed restore without committing recovery', async () => {
    const { fake } = makeRecoveryFake({
      restoreResponse: Response.json({ error: 'RESTORE_FAILED' }, { status: 500 }),
    });
    expect(await callEnsureAwake(fake)).toMatchObject({ ok: false, status: 'degraded' });
    expect(fake.containerFetch).toHaveBeenCalledTimes(4);
    expect(recoveryMocks.revokeRestoreMcp).toHaveBeenCalledOnce();
    expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
    expect(fake.stop).toHaveBeenCalledOnce();
  });
  it('revokes fresh credentials without restore when source authority changes after session creation', async () => {
    const { fake } = makeRecoveryFake();
    fake.assertSourceTaskGuard
      .mockResolvedValueOnce(undefined) // before launch
      .mockResolvedValueOnce(undefined) // before metadata lookup
      .mockResolvedValueOnce(undefined) // before workspace hydration
      .mockResolvedValueOnce(undefined) // after workspace hydration, before credentials
      .mockResolvedValueOnce(undefined) // before create
      .mockRejectedValueOnce(new SessionRecoveryAuthorityRevokedError('source_task_guard')); // after create
    const recovery: RuntimeRecoveryState = {
      version: 1,
      phase: 'waking',
      trigger: 'idle',
      cause: { kind: 'idle_sleep' },
      attempts: 1,
      promptDisposition: 'none',
      agentSessionId: 'agent-session-1',
      startedAt: 1,
      updatedAt: 1,
    };
    await expect(
      privateContainer.wakeFromSnapshot.call(fake, recovery, {
        taskId: 'task-1',
        projectId: 'project-1',
        chatSessionId: 'chat-1',
      })
    ).rejects.toBeInstanceOf(SessionRecoveryAuthorityRevokedError);
    expect(fake.containerFetch).toHaveBeenCalledTimes(3);
    expect(recoveryMocks.revokeRestoreMcp).toHaveBeenCalledOnce();
    expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
    expect(fake.stop).toHaveBeenCalledOnce();
  });

  it('starts a fresh agent for transcript-only fallback and commits the guarded wake', async () => {
    const { fake, values } = makeRecoveryFake();
    const fresh = {
      protocolVersion: 1,
      initialPrompt: 'Rebuild from the saved conversation',
      deliveryId: 'sleep-fallback-agent-session-1-1',
      agentType: 'codex',
    };
    recoveryMocks.transcriptStart.mockResolvedValue(fresh);
    await expect(callEnsureAwake(fake)).resolves.toEqual({ ok: true, status: 'running' });
    const requests = fake.containerFetch.mock.calls.map(([request]) => request as Request);
    const started = requests.find((request) => new URL(request.url).pathname.endsWith('/start'));
    expect(started).toBeDefined();
    expect(started?.headers.get('Authorization')).toBe('Bearer management-token');
    await expect(started!.json()).resolves.toEqual(fresh);
    expect(requests.some((request) => new URL(request.url).pathname.endsWith('/restore'))).toBe(
      false
    );
    expect(recoveryMocks.commitWake).toHaveBeenCalledTimes(1);
    expect(values.get('lifecycleStatus')).toBe('running');
  });

  it("sends the person's queued message as the fresh start, checked against this container", async () => {
    const { fake } = makeRecoveryFake();
    const fresh = { protocolVersion: 1, initialPrompt: 'Rebuild', deliveryId: 'sleep-fallback-1' };
    const carried = {
      ...fresh,
      initialPrompt: 'Did CI pass?',
      queuedPrompt: true,
      deliveryId: 'q-1',
    };
    recoveryMocks.transcriptStart.mockResolvedValue(fresh);
    recoveryMocks.startWithQueuedPrompt.mockResolvedValue(carried);
    await expect(callEnsureAwake(fake)).resolves.toEqual({ ok: true, status: 'running' });
    const requests = fake.containerFetch.mock.calls.map(([request]) => request as Request);
    const started = requests.find((request) => new URL(request.url).pathname.endsWith('/start'));
    await expect(started!.json()).resolves.toEqual(carried);
    // It decides from the capabilities this live container advertised, not from a deploy.
    const [, input, start, capabilities] = recoveryMocks.startWithQueuedPrompt.mock.calls[0]!;
    expect(input).toMatchObject({
      chatSessionId: expect.any(String),
      projectId: expect.any(String),
    });
    expect(start).toEqual(fresh);
    expect(capabilities).toMatchObject({ sessionRuntimeContract: { supported: true } });
  });

  it.each(['stopping', 'stopped'])(
    'does not fresh-start after lifecycle becomes %s',
    async (status) => {
      const { fake, values } = makeRecoveryFake();
      recoveryMocks.transcriptStart.mockImplementation(async () => {
        values.set('lifecycleStatus', status);
        return { protocolVersion: 1, initialPrompt: 'Rebuild from conversation' };
      });
      const result = await callEnsureAwake(fake);
      expect(result.ok).toBe(false);
      expect(
        fake.containerFetch.mock.calls.some(([request]) =>
          new URL((request as Request).url).pathname.endsWith('/start')
        )
      ).toBe(false);
      expect(recoveryMocks.commitWake).not.toHaveBeenCalled();
      expect(values.get('lifecycleStatus')).toBe(status);
    }
  );

  it('refuses a fresh transcript start when source authority is revoked after session creation', async () => {
    const { fake } = makeRecoveryFake();
    recoveryMocks.transcriptStart.mockImplementation(async () => {
      fake.assertSourceTaskGuard.mockRejectedValue(
        new SessionRecoveryAuthorityRevokedError('source_task_guard')
      );
      return { protocolVersion: 1, initialPrompt: 'Rebuild from conversation' };
    });
    const recovery: RuntimeRecoveryState = {
      version: 1,
      phase: 'waking',
      trigger: 'idle',
      cause: { kind: 'idle_sleep' },
      attempts: 1,
      promptDisposition: 'none',
      agentSessionId: 'agent-session-1',
      startedAt: 1,
      updatedAt: 1,
    };
    await expect(
      privateContainer.wakeFromSnapshot.call(fake, recovery, {
        taskId: 'parent-1',
        projectId: 'project-1',
        chatSessionId: 'chat-1',
      })
    ).rejects.toBeInstanceOf(SessionRecoveryAuthorityRevokedError);
    expect(
      fake.containerFetch.mock.calls.some(([request]) =>
        new URL((request as Request).url).pathname.endsWith('/start')
      )
    ).toBe(false);
    expect(recoveryMocks.commitWake).not.toHaveBeenCalled();
  });

  describe('when the restore itself reports degraded', () => {
    const answer = { status: 'degraded', restoredParts: { home: true, repository: false } };
    const fresh = { protocolVersion: 1, initialPrompt: 'Continue', deliveryId: 'failed-restore' };
    const paths = (fake: { containerFetch: { mock: { calls: unknown[][] } } }) =>
      fake.containerFetch.mock.calls.map(([request]) =>
        new URL((request as Request).url).pathname.split('/').at(-1)!
      );

    it('retries the restore, then keeps the save and starts a fresh agent on the last attempt', async () => {
      // Two is the least a deployment can configure (`getCfContainerConfig`).
      const { fake, values } = makeRecoveryFake({
        maxAttempts: 2,
        restoreResponse: Response.json(answer),
      });
      recoveryMocks.failedRestoreStart.mockResolvedValue(fresh);

      expect(await callEnsureAwake(fake)).toMatchObject({ ok: false, status: 'degraded' });
      expect(recoveryMocks.failedRestoreStart).not.toHaveBeenCalled();
      await expect(callEnsureAwake(fake)).resolves.toEqual({ ok: true, status: 'running' });

      expect(paths(fake).filter((path) => path === 'restore')).toHaveLength(2);
      expect(recoveryMocks.failedRestoreStart).toHaveBeenCalledTimes(1);

      expect(recoveryMocks.failedRestoreStart).toHaveBeenCalledWith(
        fake.env,
        expect.objectContaining({
          chatSessionId: 'chat-1',
          projectId: 'project-1',
          userId: 'user-1',
          agentSessionId: 'agent-session-1',
        }),
        answer
      );
      expect(paths(fake).slice(-2)).toEqual(['restore', 'start']);
      const start = fake.containerFetch.mock.calls.at(-1)![0] as Request;
      await expect(start.json()).resolves.toEqual(fresh);
      expect(recoveryMocks.commitWake).toHaveBeenCalledTimes(1);
      expect(recoveryMocks.persistFailed).not.toHaveBeenCalled();
      expect(values.get('lifecycleStatus')).toBe('running');
    });

    it('still retries the restore first while attempts remain', async () => {
      const { fake, values } = makeRecoveryFake({
        maxAttempts: 2,
        restoreResponse: Response.json(answer),
      });
      expect(await callEnsureAwake(fake)).toMatchObject({ ok: false, status: 'degraded' });
      expect(recoveryMocks.failedRestoreStart).not.toHaveBeenCalled();
      expect(paths(fake)).not.toContain('start');
      expect(values.get('runtimeRecovery')).toMatchObject({ phase: 'degraded', attempts: 1 });
    });

    it.each([
      ['another status', Response.json({ status: 'transcript-replay' })],
      ['an unreadable answer', new Response('{not-json')],
    ])('does not start fresh on the last attempt after %s', async (_name, restoreResponse) => {
      const { fake } = makeRecoveryFake({ maxAttempts: 1, restoreResponse });
      expect(await callEnsureAwake(fake)).toMatchObject({ ok: false, status: 'degraded' });
      expect(recoveryMocks.failedRestoreStart).not.toHaveBeenCalled();
      expect(recoveryMocks.persistFailed).toHaveBeenCalledTimes(1);
    });

    it('fails the wake without starting an agent when the save could not be kept', async () => {
      const { fake } = makeRecoveryFake({
        maxAttempts: 1,
        restoreResponse: Response.json(answer),
      });
      recoveryMocks.failedRestoreStart.mockRejectedValue(new Error('D1 unavailable'));
      expect(await callEnsureAwake(fake)).toMatchObject({ ok: false });
      expect(paths(fake)).not.toContain('start');
      expect(recoveryMocks.commitWake).not.toHaveBeenCalled();
    });

    it('does not start fresh after an explicit stop', async () => {
      const { fake, values } = makeRecoveryFake({
        maxAttempts: 1,
        restoreResponse: Response.json(answer),
      });
      recoveryMocks.failedRestoreStart.mockImplementation(async () => {
        values.set('lifecycleStatus', 'stopping');
        return fresh;
      });
      expect(await callEnsureAwake(fake)).toMatchObject({ ok: false });
      expect(paths(fake)).not.toContain('start');
      expect(values.get('lifecycleStatus')).toBe('stopping');
    });
  });

  it('cold-wakes, reinjects fresh callback tokens, restores, then reconciles running', async () => {
    const { fake, values } = makeRecoveryFake();

    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const result = await callEnsureAwake(fake);
    expect(timeout).toHaveBeenCalledWith(90001);

    expect(result).toEqual({ ok: true, status: 'running' });
    expect(fake.startRuntime).toHaveBeenCalledWith(
      launchConfig,
      { nodeCallbackToken: 'fresh-node-token' },
      expect.any(AbortSignal)
    );
    const capabilityRequest = fake.containerFetch.mock.calls[0]?.[0] as Request;
    expect(capabilityRequest.method).toBe('GET');
    expect(new URL(capabilityRequest.url).pathname).toBe(
      '/workspaces/workspace-1/agent-capabilities'
    );
    expect(capabilityRequest.headers.get('Authorization')).toBe('Bearer management-token');
    const workspaceRequest = fake.containerFetch.mock.calls[1]?.[0] as Request;
    expect(workspaceRequest.method).toBe('POST');
    expect(new URL(workspaceRequest.url).pathname).toBe('/workspaces');
    expect(workspaceRequest.headers.get('Authorization')).toBe('Bearer management-token');
    expect(workspaceRequest.headers.get('X-SAM-Workspace-Id')).toBe('workspace-1');
    await expect(workspaceRequest.json()).resolves.toMatchObject({
      workspaceId: 'workspace-1',
      repository: 'owner/repo',
      branch: 'sam/task',
      defaultBranch: 'develop',
      baseBranch: 'develop',
      callbackToken: 'fresh-workspace-token',
      lightweight: true,
      projectId: 'project-1',
      taskId: 'task-1',
    });
    expect(recoveryMocks.loadRestoreWorkspace).toHaveBeenCalledWith(fake.env, {
      workspaceId: 'workspace-1',
      userId: 'user-1',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
    });
    const createRequest = fake.containerFetch.mock.calls[2]?.[0] as Request;
    expect(createRequest.method).toBe('POST');
    expect(new URL(createRequest.url).pathname).toBe('/workspaces/workspace-1/agent-sessions');
    expect(createRequest.headers.get('Authorization')).toBe('Bearer management-token');
    await expect(createRequest.json()).resolves.toMatchObject({
      sessionId: 'agent-session-1',
      label: 'Restored session',
      chatSessionId: 'chat-1',
      projectId: 'project-1',
      mcpServers: [
        { name: 'sam-mcp', url: 'https://api.example.test/mcp', token: 'fresh-restore-mcp-token' },
      ],
    });
    expect(recoveryMocks.prepareRestoreMcp).toHaveBeenCalledWith(
      fake.env,
      expect.objectContaining({
        userId: 'user-1',
        projectId: 'project-1',
        workspaceId: 'workspace-1',
        chatSessionId: 'chat-1',
        agentSessionId: 'agent-session-1',
        runtimeContract: runtimeContext.runtimeContract,
      })
    );
    expect(recoveryMocks.revokeRestoreMcp).not.toHaveBeenCalled();
    const restoreRequest = fake.containerFetch.mock.calls[3]?.[0] as Request;
    await expect(restoreRequest.json()).resolves.toMatchObject({
      chatSessionId: 'chat-1',
      runtime: 'cf-container',
      agentType: 'codex',
      workspaceCallbackToken: 'fresh-workspace-token',
      runtimeContract: runtimeContext.runtimeContract,
    });
    expect(recoveryMocks.persistRecovering).toHaveBeenCalledWith(
      fake.env,
      expect.objectContaining({
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        agentSessionId: 'agent-session-1',
      })
    );
    expect(recoveryMocks.persistRecovered).toHaveBeenCalledWith(
      fake.env,
      expect.objectContaining({ chatSessionId: 'chat-1' }),
      'none'
    );
    expect(values.get('lifecycleStatus')).toBe('running');
    expect(values.has('runtimeRecovery')).toBe(false);
  });

  it('commits an unguarded wake to the session it serves', async () => {
    const { fake } = makeRecoveryFake();

    await expect(callEnsureAwake(fake)).resolves.toEqual({ ok: true, status: 'running' });

    expect(recoveryMocks.commitWake).toHaveBeenCalledOnce();
    expect(recoveryMocks.commitWake).toHaveBeenCalledWith(
      fake.env,
      expect.objectContaining({
        projectId: 'project-1',
        chatSessionId: 'chat-1',
        workspaceId: 'workspace-1',
      })
    );
  });

  it('leaves a guarded wake for the durable delivery that carries the guard to commit', async () => {
    const { fake, values } = makeRecoveryFake();
    const sourceTaskGuard = { taskId: 'parent-1', projectId: 'project-1', chatSessionId: 'chat-1' };
    const recovery: RuntimeRecoveryState = {
      version: 1,
      phase: 'waking',
      trigger: 'idle',
      cause: { kind: 'idle_sleep' },
      attempts: 1,
      promptDisposition: 'none',
      agentSessionId: 'agent-session-1',
      startedAt: 1,
      updatedAt: 1,
    };

    await expect(
      (
        privateContainer.wakeFromSnapshot as unknown as (
          this: unknown,
          recovery: RuntimeRecoveryState,
          guard: typeof sourceTaskGuard
        ) => Promise<unknown>
      ).call(fake, recovery, sourceTaskGuard)
    ).resolves.toEqual({ ok: true, status: 'running' });

    // Liveness: the guarded wake itself completed.
    expect(recoveryMocks.persistRecovered).toHaveBeenCalledOnce();
    expect(values.get('lifecycleStatus')).toBe('running');
    expect(recoveryMocks.commitWake).not.toHaveBeenCalled();
  });

  // Rule 45: the commit writes session state, so an explicit stop must not interleave with it.
  it('serializes an explicit stop behind the commit of the wake it crosses', async () => {
    const { fake, values } = makeRecoveryFake();
    let releaseCommit!: () => void;
    let commitStarted!: () => void;
    const commitRunning = new Promise<void>((resolve) => {
      commitStarted = resolve;
    });
    recoveryMocks.commitWake.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCommit = resolve;
          commitStarted();
        })
    );
    const stopForUser = (
      VmAgentContainer.prototype as unknown as {
        stopForUser: (this: unknown) => Promise<void>;
      }
    ).stopForUser;

    const wake = callEnsureAwake(fake);
    await commitRunning;
    const stop = stopForUser.call(fake);
    // Midpoint: let the stop run as far as it can while the commit is held open.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(values.get('lifecycleStatus')).not.toBe('stopping');
    expect(fake.stop).not.toHaveBeenCalled();

    releaseCommit();
    await expect(wake).resolves.toEqual({ ok: true, status: 'running' });
    await stop;
    expect(values.get('lifecycleStatus')).toBe('stopping');
    expect(fake.stop).toHaveBeenCalledOnce();
  });

  it('keeps missing snapshots degraded until the bounded attempt is exhausted', async () => {
    const { fake, values } = makeRecoveryFake({
      maxAttempts: 1,
      restoreResponse: Response.json({ error: 'SNAPSHOT_NOT_FOUND' }, { status: 404 }),
    });

    const result = await callEnsureAwake(fake);

    expect(result).toMatchObject({
      ok: false,
      status: 'degraded',
      code: 'RUNTIME_RECOVERY_DEGRADED',
    });
    expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
    expect(recoveryMocks.persistFailed).toHaveBeenCalledTimes(1);
    expect(values.get('lifecycleStatus')).toBe('error');
    expect(values.get('runtimeRecovery')).toMatchObject({
      phase: 'exhausted',
      lastFailure: { kind: 'restore_http', httpStatus: 404 },
    });
  });

  it('treats a corrupt successful restore body as degraded, never as true resume', async () => {
    const { fake, values } = makeRecoveryFake({
      restoreResponse: new Response('{not-json', { status: 200 }),
    });

    const result = await callEnsureAwake(fake);

    expect(result).toMatchObject({ ok: false, status: 'degraded' });
    expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
    expect(recoveryMocks.persistFailed).not.toHaveBeenCalled();
    expect(values.get('runtimeRecovery')).toMatchObject({
      phase: 'degraded',
      lastFailure: { kind: 'restore_status' },
    });
  });

  // Companion to the "corrupt" case above: this body is syntactically VALID
  // JSON (JSON.parse succeeds) but is not an object, so the blind
  // `as { status?: unknown }` cast this replaced would have read `.status`
  // off a non-object value. maybeJsonRecord degrades it the same way as
  // invalid JSON — never a true resume — without throwing.
  it.each([
    ['a JSON array', '[]'],
    ['a JSON null', 'null'],
    ['a bare JSON number', '200'],
  ])(
    'treats a syntactically valid but non-object restore body (%s) as degraded',
    async (_label, body) => {
      const { fake, values } = makeRecoveryFake({
        restoreResponse: new Response(body, { status: 200 }),
      });

      const result = await callEnsureAwake(fake);

      expect(result).toMatchObject({ ok: false, status: 'degraded' });
      expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
      expect(recoveryMocks.persistFailed).not.toHaveBeenCalled();
      expect(values.get('runtimeRecovery')).toMatchObject({
        phase: 'degraded',
        lastFailure: { kind: 'restore_status' },
      });
    }
  );

  it('keeps an explicit stop terminal when it crosses an active restore', async () => {
    let finishRestore!: (response: Response) => void;
    const { fake, values } = makeRecoveryFake();
    fake.containerFetch
      .mockResolvedValueOnce(supportedContractCapabilities())
      .mockResolvedValueOnce(
        Response.json({ id: 'workspace-1', status: 'running' }, { status: 201 })
      )
      .mockResolvedValueOnce(Response.json({ sessionId: 'agent-session-1' }, { status: 201 }))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishRestore = resolve;
          })
      );
    const stopForUser = (
      VmAgentContainer.prototype as unknown as {
        stopForUser: (this: unknown) => Promise<void>;
      }
    ).stopForUser;

    const wake = callEnsureAwake(fake);
    await vi.waitFor(() => expect(fake.containerFetch).toHaveBeenCalledTimes(4));

    await stopForUser.call(fake);
    finishRestore(
      Response.json({
        status: 'restored',
        degradation: 'none',
        skipped: [],
      })
    );

    await expect(wake).resolves.toMatchObject({
      ok: false,
      status: 'stopped',
      code: 'RUNTIME_STOPPED',
    });
    expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
    expect(values.get('lifecycleStatus')).toBe('stopping');
    expect(values.has('runtimeRecovery')).toBe(false);
    // CF2: startRuntime() already launched a fresh container before the restore.
    // The completed-block re-check must tear it down (2nd stop), not just return
    // terminal — otherwise the just-stopped session leaks compute until sleepAfter.
    // Pre-fix this was 1 (only stopForUser's stop).
    expect(fake.stop).toHaveBeenCalledTimes(2);
  });
});

describe('VmAgentContainer wake concurrency and persistence', () => {
  const stopForUser = (
    VmAgentContainer.prototype as unknown as {
      stopForUser: (this: unknown) => Promise<void>;
    }
  ).stopForUser;

  it('CF1: does not re-arm recovery when an explicit stop lands right after beginUnexpectedRecovery', async () => {
    const { fake, values } = makeRecoveryFake({ lifecycle: 'sleeping' });
    const realBegin = privateContainer.beginUnexpectedRecovery;
    // Land the stop in the EARLIER race window: after beginUnexpectedRecovery
    // returns (recovery created, lifecycle 'recovering') but BEFORE ensureAwake's
    // unlocked continuation reads the terminal guard and bumps the phase to
    // 'waking'. beginUnexpectedRecovery and stopForUser share the lifecycleChain,
    // so the stop serializes after begin releases the lock.
    fake.beginUnexpectedRecovery = async function (this: unknown, input: unknown) {
      const result = await realBegin.call(this, input);
      await stopForUser.call(this);
      return result;
    };

    const result = await callEnsureAwake(fake);

    expect(result).toMatchObject({ ok: false, status: 'stopped', code: 'RUNTIME_STOPPED' });
    // Pre-fix (guard only checked 'stopped') the continuation flipped to 'waking'
    // and woke the just-stopped container. These assertions go red pre-fix.
    expect(fake.startRuntime).not.toHaveBeenCalled();
    expect(recoveryMocks.persistRecovered).not.toHaveBeenCalled();
    expect(values.get('lifecycleStatus')).toBe('stopping');
    expect(values.has('runtimeRecovery')).toBe(false);
  });

  it('T10: carries recovery.attempts 1->2 across persisted storage before exhausting', async () => {
    const { fake, values } = makeRecoveryFake({
      maxAttempts: 2,
      restoreResponse: Response.json({ error: 'SNAPSHOT_NOT_FOUND' }, { status: 404 }),
    });

    // First follow-up during the outage: one bounded wake attempt, degraded but
    // NOT yet exhausted.
    const first = await callEnsureAwake(fake);
    expect(first).toMatchObject({ ok: false, status: 'degraded' });
    expect(values.get('runtimeRecovery')).toMatchObject({ phase: 'degraded', attempts: 1 });
    expect(recoveryMocks.persistFailed).not.toHaveBeenCalled();

    // Second follow-up reuses the persisted record: attempts 1 -> 2, and only now
    // exhausts.
    const second = await callEnsureAwake(fake);
    expect(second).toMatchObject({ ok: false, status: 'degraded' });
    expect(values.get('runtimeRecovery')).toMatchObject({ phase: 'exhausted', attempts: 2 });
    expect(values.get('lifecycleStatus')).toBe('error');
    expect(recoveryMocks.persistFailed).toHaveBeenCalledTimes(1);
  });

  it('T11: honors a pre-populated recovery record left by onStop without resetting it', async () => {
    const { fake, values } = makeRecoveryFake({
      lifecycle: 'recovering',
      restoreResponse: Response.json({ error: 'SNAPSHOT_NOT_FOUND' }, { status: 404 }),
      maxAttempts: 2,
    });
    // Shape onStop leaves behind: phase 'pending', trigger 'stop', a manual_retry
    // disposition, attempts 0. ensureAwake must reuse it, not start fresh.
    values.set('runtimeRecovery', {
      version: 1,
      phase: 'pending',
      trigger: 'stop',
      cause: { kind: 'container_stop', reason: 'runtime_signal', exitCode: 137 },
      attempts: 0,
      promptDisposition: 'manual_retry',
      agentSessionId: 'agent-session-1',
      startedAt: 1000,
      updatedAt: 1000,
    });

    await callEnsureAwake(fake);

    // beginUnexpectedRecovery (which would call persistRecovering) must NOT run —
    // the existing trigger/cause/disposition/startedAt survive; only the wake
    // bump advances attempts 0 -> 1.
    expect(recoveryMocks.persistRecovering).not.toHaveBeenCalled();
    expect(values.get('runtimeRecovery')).toMatchObject({
      trigger: 'stop',
      cause: { kind: 'container_stop', reason: 'runtime_signal', exitCode: 137 },
      promptDisposition: 'manual_retry',
      agentSessionId: 'agent-session-1',
      startedAt: 1000,
      attempts: 1,
    });
  });

  describe('a request whose caller stopped waiting', () => {
    function interrupt(fake: unknown): Promise<unknown> {
      return VmAgentContainer.prototype.markRequestInterrupted.call(fake as VmAgentContainer, {
        method: 'POST',
        errorName: 'request_timeout',
      });
    }

    function hangUntilAborted(signal?: AbortSignal | null): Promise<Response> {
      return new Promise((_resolve, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason))
      );
    }

    function answerHealth(
      fake: ReturnType<typeof makeRecoveryFake>['fake'],
      answer: (signal?: AbortSignal | null) => Promise<Response> = async () =>
        Response.json({ status: 'healthy' })
    ) {
      const health = vi.fn(answer);
      const { getTcpPort } = fake.ctx.container;
      fake.ctx.container.getTcpPort = (port) => ({
        fetch: (url, request) =>
          url.endsWith('/health') ? health(request?.signal) : getTcpPort(port).fetch(url, request),
      });
      return health;
    }

    it('joins the recovery in progress, although the new container already answers', async () => {
      const { fake, values } = makeRecoveryFake();
      answerHealth(fake);
      const restore = fake.containerFetch.getMockImplementation()!;
      let interrupted: unknown;
      fake.containerFetch.mockImplementation(async (request) => {
        if (request.url.endsWith('/restore')) {
          interrupted = await interrupt(fake);
          expect(values.get('runtimeRecovery')).toMatchObject({
            phase: 'restoring',
            promptDisposition: 'manual_retry',
          });
        }
        return restore(request);
      });

      expect(await callEnsureAwake(fake)).toMatchObject({ ok: true, status: 'running' });

      expect(interrupted).toMatchObject({ ok: false, code: 'RUNTIME_REQUEST_INTERRUPTED' });
    });

    it('does not retire the container whose recovery is committed while it waits', async () => {
      const { fake, values } = makeRecoveryFake();
      answerHealth(fake);
      let interrupted: Promise<unknown> | undefined;
      recoveryMocks.persistRecovered.mockImplementation(async () => {
        interrupted = interrupt(fake);
        return true;
      });

      await callEnsureAwake(fake);

      expect(await interrupted).toEqual({ ok: true, status: 'running' });
      expect(recoveryMocks.persistRecovering).toHaveBeenCalledOnce(); // the wake itself
      expect(values.get('lifecycleStatus')).toBe('running');
      expect(values.has('runtimeRecovery')).toBe(false);
    });

    it('does not ask a container that is not running', async () => {
      const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
      const health = answerHealth(fake);
      fake.ctx.container.running = false;

      expect(await interrupt(fake)).toMatchObject({ ok: false, status: 'recovering' });

      expect(health).not.toHaveBeenCalled();
      expect(values.get('lifecycleStatus')).toBe('recovering');
    });

    it('waits for the health answer only as long as a background request', async () => {
      const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
      Object.assign(fake.env, {
        NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS: '40',
        NODE_AGENT_REQUEST_TIMEOUT_MS: '60000',
      });
      const health = answerHealth(fake, hangUntilAborted);

      const startedAt = Date.now();
      expect(await interrupt(fake)).toMatchObject({ ok: false, status: 'recovering' });

      expect(health).toHaveBeenCalledOnce();
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(values.get('lifecycleStatus')).toBe('recovering');
    });

    // Sleep takes no lifecycle lock, so it can begin while the agent is being asked.
    it.each(['sleeping', 'sleep-preparing'])(
      'does not recover a container that is %s once its agent has not answered',
      async (asleep) => {
        const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
        const health = answerHealth(fake, async () => {
          values.set('lifecycleStatus', asleep);
          throw new Error('container stopped');
        });

        expect(await interrupt(fake)).toMatchObject({ ok: false });

        expect(health).toHaveBeenCalledOnce();
        expect(values.get('lifecycleStatus')).toBe(asleep);
        expect(values.has('runtimeRecovery')).toBe(false);
        expect(recoveryMocks.persistRecovering).not.toHaveBeenCalled();
      }
    );
  });

  it('S6: re-invoking an exhausted recovery returns degraded without re-running the D1 batch', async () => {
    const { fake, values } = makeRecoveryFake({
      maxAttempts: 1,
      restoreResponse: Response.json({ error: 'SNAPSHOT_NOT_FOUND' }, { status: 404 }),
    });

    const first = await callEnsureAwake(fake);
    expect(first).toMatchObject({ ok: false, status: 'degraded' });
    expect(values.get('runtimeRecovery')).toMatchObject({ phase: 'exhausted' });
    expect(recoveryMocks.persistFailed).toHaveBeenCalledTimes(1);

    // Every later request hits an exhausted record. Pre-fix this re-ran
    // exhaustRecovery() (a full D1 batch + persistRuntimeRecoveryFailed) each time.
    const second = await callEnsureAwake(fake);
    expect(second).toMatchObject({
      ok: false,
      status: 'degraded',
      code: 'RUNTIME_RECOVERY_DEGRADED',
    });
    expect(recoveryMocks.persistFailed).toHaveBeenCalledTimes(1);
  });

  it('T12: degrades (not 500s) when the recovery context loader throws mid-wake', async () => {
    const { fake, values } = makeRecoveryFake({
      restoreResponse: Response.json({ error: 'SNAPSHOT_NOT_FOUND' }, { status: 404 }),
    });
    // beginUnexpectedRecovery resolves the context; the wakeFromSnapshot reload
    // then throws a D1 error. Pre-fix that escaped as an uncaught rejection (500).
    recoveryMocks.loadContext
      .mockReset()
      .mockResolvedValueOnce(runtimeContext)
      .mockRejectedValueOnce(new Error('D1 unavailable'));

    const result = await callEnsureAwake(fake);

    expect(result).toMatchObject({
      ok: false,
      status: 'degraded',
      code: 'RUNTIME_RECOVERY_DEGRADED',
      message: RUNTIME_RECOVERY_DEGRADED_MESSAGE,
    });
    expect(values.get('runtimeRecovery')).toMatchObject({
      phase: 'degraded',
      lastFailure: { kind: 'unexpected' },
    });
  });
});

describe('VmAgentContainer wake-path lifecycle status parity', () => {
  // Parity contract: any lifecycleStatus the wake path can set as an intermediate
  // state must never let a later unexpected onStop/onError START A SECOND recovery.
  // onStop enforces this via its ignore-list; onError relies on
  // beginUnexpectedRecovery's existing-record idempotency. vm-agent-container-
  // lifecycle.ts is read-only, so these are literals mirrored from the wake path:
  //   ensureAwake            -> 'waking'
  //   wakeFromSnapshot       -> 'restoring'
  //   beginUnexpectedRecovery-> 'recovering'
  //   degradeRecovery        -> 'degraded'
  // A NEW wake-path status added without preserving this guard fails these tests.
  const WAKE_PATH_INTERMEDIATE_STATUSES = [
    'recovering',
    'waking',
    'restoring',
    'degraded',
  ] as const;

  const onStop = (
    VmAgentContainer.prototype as unknown as {
      onStop: (
        this: unknown,
        input: { exitCode: number; reason: 'exit' | 'runtime_signal' }
      ) => Promise<void>;
    }
  ).onStop;
  const onError = (
    VmAgentContainer.prototype as unknown as {
      onError: (this: unknown, error: unknown) => Promise<void>;
    }
  ).onError;

  it.each(WAKE_PATH_INTERMEDIATE_STATUSES)(
    'onStop ignores mid-wake status %s and starts no fresh recovery',
    async (status) => {
      const { fake, values } = makeRecoveryFake({ lifecycle: status });
      // No pre-existing recovery: if onStop did NOT ignore this status it would
      // call beginUnexpectedRecovery -> persistRecovering, which this asserts against.
      await onStop.call(fake, { exitCode: 0, reason: 'runtime_signal' });
      expect(recoveryMocks.persistRecovering).not.toHaveBeenCalled();
      expect(values.get('lifecycleStatus')).toBe(status);
    }
  );

  it.each(WAKE_PATH_INTERMEDIATE_STATUSES)(
    'onError does not duplicate an in-flight recovery at mid-wake status %s',
    async (status) => {
      const { fake, values } = makeRecoveryFake({ lifecycle: status });
      // Mid-wake there is always a recovery record; onError must reuse it, not
      // start a second one (beginUnexpectedRecovery returns the existing record).
      values.set('runtimeRecovery', {
        version: 1,
        phase: 'waking',
        trigger: 'error',
        cause: { kind: 'container_error', errorName: 'RuntimeError' },
        attempts: 1,
        promptDisposition: 'none',
        agentSessionId: 'agent-session-1',
        startedAt: 1,
        updatedAt: 1,
      });
      await onError.call(fake, Object.assign(new Error('boom'), { name: 'RuntimeError' }));
      expect(recoveryMocks.persistRecovering).not.toHaveBeenCalled();
      expect(values.get('runtimeRecovery')).toMatchObject({ trigger: 'error', attempts: 1 });
    }
  );
});

describe('VmAgentContainer replacement classification', () => {
  it('returns retryable recovery while an idle sleep commit is in flight', async () => {
    const { fake } = makeRecoveryFake({ lifecycle: 'sleep-preparing' });

    const result = (await privateContainer.prepareForRequest.call(fake)) as {
      ok: boolean;
      status: string;
      code?: string;
    };

    expect(result).toEqual({
      ok: false,
      status: 'recovering',
      code: 'RUNTIME_RECOVERING',
      message: expect.any(String),
    });
    expect(fake.startRuntime).not.toHaveBeenCalled();
  });

  it('performs an explicit container sleep without recursively committing snapshot state', async () => {
    const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
    const sleepForUser = (
      VmAgentContainer.prototype as unknown as {
        sleepForUser: (this: unknown) => Promise<void>;
      }
    ).sleepForUser;

    await sleepForUser.call(fake);

    expect(fake.markActiveWorkEnded).toHaveBeenCalledWith('user_sleep');
    expect(values.get('lifecycleStatus')).toBe('sleeping');
    expect(fake.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['aborted', 'running'],
    ['retry', 'sleep-preparing'],
  ] as const)(
    'keeps compute live after an idle sleep %s and leaves lifecycle %s',
    async (sleepResult, expectedLifecycle) => {
      const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
      const markRuntimeSleeping = vi.fn().mockResolvedValue(sleepResult);
      const renewActivityTimeout = vi.fn().mockResolvedValue(undefined);
      Object.assign(fake, { markRuntimeSleeping, renewActivityTimeout });
      const onActivityExpired = (
        VmAgentContainer.prototype as unknown as {
          onActivityExpired: (this: unknown) => Promise<void>;
        }
      ).onActivityExpired;

      await onActivityExpired.call(fake);

      expect(values.get('lifecycleStatus')).toBe(expectedLifecycle);
      expect(renewActivityTimeout).toHaveBeenCalledTimes(1);
      expect(fake.stop).not.toHaveBeenCalled();
    }
  );

  it('classifies duplicate runtime_signal callbacks once without calling them rollout', async () => {
    const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
    const onStop = (
      VmAgentContainer.prototype as unknown as {
        onStop: (
          this: unknown,
          input: { exitCode: number; reason: 'runtime_signal' }
        ) => Promise<void>;
      }
    ).onStop;

    await onStop.call(fake, { exitCode: 0, reason: 'runtime_signal' });
    await onStop.call(fake, { exitCode: 0, reason: 'runtime_signal' });

    expect(recoveryMocks.persistRecovering).toHaveBeenCalledTimes(1);
    expect(values.get('runtimeRecovery')).toMatchObject({
      trigger: 'stop',
      cause: { kind: 'container_stop', reason: 'runtime_signal', exitCode: 0 },
    });
  });

  it('classifies a true container error generically and preserves recovery eligibility', async () => {
    const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
    const onError = (
      VmAgentContainer.prototype as unknown as {
        onError: (this: unknown, error: unknown) => Promise<void>;
      }
    ).onError;

    await onError.call(
      fake,
      Object.assign(new Error('sensitive detail'), { name: 'RuntimeError' })
    );

    expect(values.get('runtimeRecovery')).toMatchObject({
      trigger: 'error',
      cause: { kind: 'container_error', errorName: 'RuntimeError' },
    });
  });

  it('keeps an explicit stop terminal and does not create recovery state', async () => {
    const { fake, values } = makeRecoveryFake({ lifecycle: 'stopping' });
    const markRuntimeEnded = vi.fn().mockResolvedValue(undefined);
    const { storeRequestedEnd } = VmAgentContainer.prototype as unknown as Record<string, unknown>;
    Object.assign(fake, { markRuntimeEnded, storeRequestedEnd });
    const onStop = (
      VmAgentContainer.prototype as unknown as {
        onStop: (this: unknown, input: { exitCode: number; reason: 'exit' }) => Promise<void>;
      }
    ).onStop;

    await onStop.call(fake, { exitCode: 0, reason: 'exit' });

    expect(markRuntimeEnded).toHaveBeenCalledWith('stopped', 'Container stopped by user request');
    expect(recoveryMocks.persistRecovering).not.toHaveBeenCalled();
    expect(values.get('lifecycleStatus')).toBe('stopped');
  });

  it('does not replay a prompt whose request crosses replacement', async () => {
    const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
    fake.containerFetch.mockRejectedValueOnce(
      Object.assign(new Error('socket reset'), { name: 'TypeError' })
    );
    const request = new Request(
      'http://container/workspaces/workspace-1/agent-sessions/agent-session-1/prompt',
      {
        method: 'POST',
        body: JSON.stringify({ prompt: 'continue' }),
      }
    );

    const response = await callProxyHttp(fake, request);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: 'RUNTIME_REQUEST_INTERRUPTED',
    });
    expect(fake.containerFetch).toHaveBeenCalledTimes(1);
    expect(values.get('runtimeRecovery')).toMatchObject({
      trigger: 'request',
      promptDisposition: 'manual_retry',
      cause: { kind: 'transport_interrupted', errorName: 'TypeError' },
    });
  });

  it('classifies a missing SessionHost before another prompt can be sent', async () => {
    const { fake, values } = makeRecoveryFake({ lifecycle: 'running' });
    fake.containerFetch.mockResolvedValueOnce(
      Response.json({ error: 'no active agent session found' }, { status: 404 })
    );

    const response = await callProxyHttp(
      fake,
      new Request('http://container/workspaces/workspace-1/agent-sessions/agent-session-1/prompt', {
        method: 'POST',
      })
    );

    expect(response.status).toBe(409);
    expect(values.get('runtimeRecovery')).toMatchObject({
      promptDisposition: 'manual_retry',
      cause: { kind: 'missing_session_host', httpStatus: 404 },
    });
  });
});
