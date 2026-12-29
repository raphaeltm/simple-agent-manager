/**
 * What an Instant chat's container is given for SAM's own tools, through the real start path
 * (`launchInstantSession`) and the real admin setting on a real SQL engine. Only the container,
 * its agent and ProjectData are faked.
 */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  nodeAgent: {
    createAgentSessionOnNode: vi.fn(),
    createWorkspaceOnNode: vi.fn(),
    fetchNodeAgent: vi.fn(),
    getCfContainerCreateWorkspaceTimeoutMs: vi.fn(() => 120_000),
    nodeAgentRequest: vi.fn(),
    startAgentSessionOnNode: vi.fn(),
    waitForNodeAgentReady: vi.fn(),
  },
  projectData: {
    createAcpSession: vi.fn(),
    createSession: vi.fn(),
    getAcpSession: vi.fn(),
    persistMessage: vi.fn(),
    transitionAcpSession: vi.fn(),
    failSession: vi.fn(),
  },
  container: {
    destroyVmAgentContainer: vi.fn(),
    getVmAgentContainer: vi.fn(),
    getVmAgentContainerConfig: vi.fn(() => ({
      vmAgentPort: 8080,
      enabled: true,
      sleepAfter: '10m',
    })),
    launchVmAgentContainer: vi.fn(),
    requireVmAgentContainer: vi.fn(),
    runContainerPhase: vi.fn((_phase, _detail, fn) => fn()),
  },
  createNodeRecord: vi.fn(),
  ulid: vi.fn(),
}));

vi.mock('../../../src/services/jwt', () => ({
  signCurrentWorkspaceCallbackToken: vi.fn(async () => 'workspace-callback-token'),
  signCurrentNodeCallbackToken: vi.fn(async () => 'node-callback-token'),
}));
vi.mock('../../../src/services/mcp-token', () => ({
  generateMcpToken: () => REAL_TOKEN,
  revokeMcpToken: vi.fn(async () => undefined),
  storeMcpToken: vi.fn(async () => undefined),
}));
vi.mock('../../../src/services/node-agent', () => mocks.nodeAgent);
vi.mock('../../../src/services/nodes', () => ({ createNodeRecord: mocks.createNodeRecord }));
vi.mock('../../../src/services/project-data', () => mocks.projectData);
vi.mock('../../../src/services/vm-agent-container', () => mocks.container);
vi.mock('../../../src/lib/ulid', () => ({ ulid: mocks.ulid }));
vi.mock('../../../src/services/task-terminal-transition', () => ({
  transitionTaskToTerminal: vi.fn(async () => 'transitioned'),
}));

import type { Env } from '../../../src/env';
import { invalidateAdminSettings, updateAdminSettings } from '../../../src/services/admin-settings';
import { launchInstantSession } from '../../../src/services/instant-session';
import { createAdminSettingsEnv } from '../../helpers/admin-settings-env';
import { createSamToolsContainers } from '../../helpers/sam-tools-containers';

const REAL_TOKEN = 'real-sam-tools-token';
const INTERNAL_ENTRY = {
  url: 'http://sam-tools.internal/s/agent-session-1/mcp',
  token: 'sam-slot-stand-in.internal',
  name: 'sam-mcp',
};

let sqlite: Database.Database;
let env: Env;
let containers: ReturnType<typeof createSamToolsContainers>;

function fakeDb() {
  const written = () =>
    Object.assign(Promise.resolve(), { onConflictDoUpdate: vi.fn(async () => undefined) });
  return {
    insert: () => ({ values: written }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    select: () => ({
      from: () => ({ where: () => ({ get: async () => null, limit: async () => [] }) }),
    }),
  };
}

function launch() {
  return launchInstantSession(fakeDb() as never, env, {
    taskId: 'task-1',
    project: {
      id: 'project-1',
      repository: 'owner/repo',
      defaultBranch: 'main',
      installationId: 'installation-1',
    },
    userId: 'user-1',
    initialPrompt: 'prompt',
    displayMessage: 'prompt',
    agentType: 'claude-code',
  } as never);
}

/** Everything sent to the container: its launch, its workspace, its session and its first prompt. */
function sentToContainer(): string {
  const { createAgentSessionOnNode, createWorkspaceOnNode, startAgentSessionOnNode } =
    mocks.nodeAgent;
  return JSON.stringify(
    [
      mocks.container.launchVmAgentContainer,
      createWorkspaceOnNode,
      createAgentSessionOnNode,
      startAgentSessionOnNode,
    ].map((sent) => {
      expect(sent).toHaveBeenCalledOnce();
      // `env` is the Worker's own bindings, not something the container receives.
      return sent.mock.calls[0].filter((argument: unknown) => argument !== env);
    })
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ulid.mockReset().mockReturnValueOnce('workspace-1').mockReturnValueOnce('agent-session-1');
  mocks.createNodeRecord.mockResolvedValue({ id: 'node-1' });
  mocks.projectData.createSession.mockResolvedValue('chat-session-1');
  mocks.projectData.createAcpSession.mockResolvedValue({ id: 'agent-session-1' });
  mocks.projectData.getAcpSession.mockResolvedValue(null);
  mocks.projectData.transitionAcpSession.mockResolvedValue({});
  mocks.projectData.failSession.mockResolvedValue(undefined);
  mocks.container.destroyVmAgentContainer.mockResolvedValue(undefined);
  mocks.nodeAgent.nodeAgentRequest.mockReset().mockResolvedValue({ samToolsLocalAddress: true });
  containers = createSamToolsContainers('example.com');
  mocks.container.getVmAgentContainer.mockImplementation((_env: Env, nodeId: string) =>
    containers.of(nodeId)
  );
  ({ sqlite, env } = createAdminSettingsEnv({
    BASE_DOMAIN: 'example.com',
    CF_CONTAINER_ENABLED: 'true',
  }));
  invalidateAdminSettings(env);
});
afterEach(() => sqlite.close());

describe('SAM tools of a starting Instant chat', () => {
  it('by default sends the container the internal address and keeps the token outside', async () => {
    await launch();

    expect(sentToContainer()).toContain(JSON.stringify(INTERNAL_ENTRY));
    expect(sentToContainer()).not.toContain(REAL_TOKEN);
    const { recordSamToolsAuth } = containers.of('node-1');
    expect(recordSamToolsAuth).toHaveBeenCalledExactlyOnceWith('agent-session-1', REAL_TOKEN);
    // The token must be in place before the agent can make its first call.
    expect(recordSamToolsAuth.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.nodeAgent.createAgentSessionOnNode.mock.invocationCallOrder[0]
    );
    // The question about the capability goes to this chat's own container, as its user.
    expect(mocks.nodeAgent.nodeAgentRequest).toHaveBeenCalledExactlyOnceWith(
      'node-1',
      env,
      '/workspaces/workspace-1/agent-capabilities',
      expect.objectContaining({ userId: 'user-1', workspaceId: 'workspace-1' })
    );
  });

  it('answers a call to the address it sent with the token it kept, in that container only', async () => {
    await launch();
    const [entry] = mocks.nodeAgent.createAgentSessionOnNode.mock.calls[0].at(8) as [
      { url: string },
    ];

    expect((await containers.callFrom('node-1', entry.url)).status).toBe(200);
    const [forwarded] = containers.loopback.mock.calls[0]!;
    expect(forwarded.url).toBe('https://api.example.com/mcp');
    expect(forwarded.headers.get('authorization')).toBe(`Bearer ${REAL_TOKEN}`);

    expect((await containers.callFrom('node-2', entry.url)).status).toBe(404);
    expect(containers.loopback).toHaveBeenCalledOnce();
  });

  it('with the setting turned off sends the direct configuration, as before', async () => {
    await updateAdminSettings(env, {
      changes: [{ name: 'chat.instantSamToolsLocalAddressEnabled', value: false }],
      actorUserId: 'admin',
    });

    await launch();

    expect(sentToContainer()).toContain(REAL_TOKEN);
    expect(sentToContainer()).toContain('https://api.example.com/mcp');
    expect(sentToContainer()).not.toContain('sam-tools.internal');
    expect(containers.of('node-1').recordSamToolsAuth).not.toHaveBeenCalled();
    expect(mocks.nodeAgent.nodeAgentRequest).not.toHaveBeenCalled();
  });

  it('sends an agent that answers without the capability the direct configuration', async () => {
    mocks.nodeAgent.nodeAgentRequest.mockResolvedValue({});

    await launch();

    expect(sentToContainer()).toContain(REAL_TOKEN);
    expect(containers.of('node-1').recordSamToolsAuth).not.toHaveBeenCalled();
  });

  it('never sends the token because the agent could not be asked', async () => {
    mocks.nodeAgent.nodeAgentRequest.mockRejectedValue(new Error('container unreachable'));

    await launch();

    expect(sentToContainer()).toContain('sam-tools.internal');
    expect(sentToContainer()).not.toContain(REAL_TOKEN);
  });

  it('starts no session when the token cannot be recorded outside the container', async () => {
    containers.of('node-1').recordSamToolsAuth.mockRejectedValue(new Error('storage unavailable'));

    await expect(launch()).rejects.toThrow('storage unavailable');

    expect(mocks.nodeAgent.createAgentSessionOnNode).not.toHaveBeenCalled();
    expect(mocks.container.destroyVmAgentContainer).toHaveBeenCalled();
  });
});
