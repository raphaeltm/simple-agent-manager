import { describe, expect, it, vi } from 'vitest';

import { VmAgentContainer } from '../../../src/durable-objects/vm-agent-container';

// Regression coverage for the STANDALONE_CLONE_FILTER passthrough in
// VmAgentContainer.launch(): the operator-facing CF_CONTAINER_CLONE_FILTER
// Worker var must reach the container process env (where the vm-agent's
// config.Load reads it), and must be omitted entirely when unset so the
// vm-agent's own blob:none default applies. This exact spread was silently
// deleted by a concurrent working-tree write during review with zero test
// signal — this test closes that gap.

interface LaunchConfigInput {
  nodeId: string;
  workspaceId: string;
  projectId: string;
  chatSessionId: string;
  repository: string;
  branch: string;
  workspaceDir: string;
  controlPlaneUrl: string;
  vmAgentPort: number;
}

const launchConfig: LaunchConfigInput = {
  nodeId: 'node-1',
  workspaceId: 'ws-1',
  projectId: 'proj-1',
  chatSessionId: 'chat-1',
  repository: 'owner/repo',
  branch: 'main',
  workspaceDir: '/workspaces/repo',
  controlPlaneUrl: 'https://api.example.com',
  vmAgentPort: 8080,
};

function makeFake(env: Record<string, string | undefined>) {
  const startAndWaitForPorts = vi.fn().mockResolvedValue(undefined);
  const fake = {
    env,
    withLifecycleLock: async <T>(run: () => Promise<T>) => run(),
    startConfiguredContainer: startAndWaitForPorts,
    startRuntime: (VmAgentContainer.prototype as unknown as { startRuntime: unknown }).startRuntime,
    clearKeepaliveSchedule: vi.fn().mockResolvedValue(undefined),
    getRuntimeSettings: () => ({ portReadyTimeoutMs: 30_000 }),
    ctx: {
      storage: {
        get: vi.fn().mockResolvedValue(undefined),
        put: vi.fn().mockResolvedValue(undefined),
        delete: vi.fn().mockResolvedValue(undefined),
      },
    },
  };
  return { fake, startAndWaitForPorts };
}

function callLaunch(fake: unknown): Promise<void> {
  return (
    VmAgentContainer.prototype as unknown as {
      launch: (
        this: unknown,
        config: LaunchConfigInput,
        secrets: { nodeCallbackToken: string }
      ) => Promise<void>;
    }
  ).launch.call(fake, launchConfig, { nodeCallbackToken: 'node-token' });
}

function launchedEnvVars(startAndWaitForPorts: ReturnType<typeof vi.fn>): Record<string, string> {
  expect(startAndWaitForPorts).toHaveBeenCalledTimes(1);
  const [options] = startAndWaitForPorts.mock.calls[0] as [
    { startOptions: { envVars: Record<string, string> } },
  ];
  return options.startOptions.envVars;
}

describe('VmAgentContainer.launch env passthrough', () => {
  it('starts the container with exactly these names, so no SAM tools token is among them', async () => {
    // The vm-agent's own environment cannot be read from inside the container, so it is pinned
    // here. A SAM tools token does not exist yet at this point: it is created for the agent
    // session, after the container has started. Adding a name means deciding whether the coding
    // agent may hold it.
    const { fake, startAndWaitForPorts } = makeFake({
      CF_CONTAINER_CLONE_FILTER: 'blob:none',
      SESSION_SNAPSHOT_OPERATION_TIMEOUT: '12m',
      SESSION_SNAPSHOT_PROGRESS_REPORT_INTERVAL: '3s',
      SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT: '750ms',
      SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT: '90s',
    });

    await callLaunch(fake);

    expect(Object.keys(launchedEnvVars(startAndWaitForPorts)).sort()).toEqual([
      'BRANCH',
      'CALLBACK_TOKEN',
      'CHAT_SESSION_ID',
      'CONTAINER_MODE',
      'CONTAINER_WORK_DIR',
      'CONTROL_PLANE_URL',
      'COOKIE_SECURE',
      'NODE_ID',
      'NODE_ROLE',
      'PORT_SCAN_ENABLED',
      'PROJECT_ID',
      'REPOSITORY',
      'SESSION_SNAPSHOT_OPERATION_TIMEOUT',
      'SESSION_SNAPSHOT_PROGRESS_REPORT_INTERVAL',
      'SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT',
      'SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT',
      'STANDALONE_CLONE_FILTER',
      'VM_AGENT_PORT',
      'VM_AGENT_PROTOCOL',
      'WORKSPACE_DIR',
      'WORKSPACE_ID',
    ]);
  });

  it('forwards CF_CONTAINER_CLONE_FILTER to the container as STANDALONE_CLONE_FILTER', async () => {
    const { fake, startAndWaitForPorts } = makeFake({ CF_CONTAINER_CLONE_FILTER: 'blob:limit=1m' });

    await callLaunch(fake);

    const envVars = launchedEnvVars(startAndWaitForPorts);
    expect(envVars.STANDALONE_CLONE_FILTER).toBe('blob:limit=1m');
    expect(envVars.NODE_ROLE).toBe('standalone');
    expect(envVars.CALLBACK_TOKEN).toBe('node-token');
  });

  it('omits STANDALONE_CLONE_FILTER when the Worker var is unset so the vm-agent default applies', async () => {
    const { fake, startAndWaitForPorts } = makeFake({});

    await callLaunch(fake);

    const envVars = launchedEnvVars(startAndWaitForPorts);
    expect(envVars).not.toHaveProperty('STANDALONE_CLONE_FILTER');
    expect(envVars.NODE_ROLE).toBe('standalone');
  });

  it('forwards the session snapshot timings to the container', async () => {
    const { fake, startAndWaitForPorts } = makeFake({
      SESSION_SNAPSHOT_OPERATION_TIMEOUT: '12m30s',
      SESSION_SNAPSHOT_PROGRESS_REPORT_INTERVAL: '3s',
      SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT: '750ms',
      SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT: '90s',
    });

    await callLaunch(fake);

    const envVars = launchedEnvVars(startAndWaitForPorts);
    expect(envVars.SESSION_SNAPSHOT_OPERATION_TIMEOUT).toBe('12m30s');
    expect(envVars.SESSION_SNAPSHOT_PROGRESS_REPORT_INTERVAL).toBe('3s');
    expect(envVars.SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT).toBe('750ms');
    expect(envVars.SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT).toBe('90s');
  });

  it('omits session snapshot timing vars when unset so the vm-agent defaults apply', async () => {
    const { fake, startAndWaitForPorts } = makeFake({});

    await callLaunch(fake);

    const envVars = launchedEnvVars(startAndWaitForPorts);
    expect(envVars).not.toHaveProperty('SESSION_SNAPSHOT_OPERATION_TIMEOUT');
    expect(envVars).not.toHaveProperty('SESSION_SNAPSHOT_PROGRESS_REPORT_INTERVAL');
    expect(envVars).not.toHaveProperty('SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT');
    expect(envVars).not.toHaveProperty('SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT');
  });
});

function storagePutMock(fake: unknown): ReturnType<typeof vi.fn> {
  return (fake as { ctx: { storage: { put: ReturnType<typeof vi.fn> } } }).ctx.storage.put;
}

describe('VmAgentContainer.launch lifecycle status', () => {
  it('T3: marks lifecycleStatus running after startRuntime succeeds', async () => {
    const { fake, startAndWaitForPorts } = makeFake({});

    await callLaunch(fake);

    expect(startAndWaitForPorts).toHaveBeenCalledTimes(1);
    const put = storagePutMock(fake);
    expect(put).toHaveBeenCalledWith('lifecycleStatus', 'launching');
    expect(put).toHaveBeenCalledWith('lifecycleStatus', 'running');
    expect(put).not.toHaveBeenCalledWith('lifecycleStatus', 'error');
  });

  it('T3: marks lifecycleStatus error and rethrows when startRuntime fails', async () => {
    const { fake, startAndWaitForPorts } = makeFake({});
    const boom = Object.assign(new Error('port ready timeout'), { name: 'PortReadyError' });
    startAndWaitForPorts.mockRejectedValueOnce(boom);

    await expect(callLaunch(fake)).rejects.toBe(boom);

    const put = storagePutMock(fake);
    expect(put).toHaveBeenCalledWith('lifecycleStatus', 'error');
    expect(put).not.toHaveBeenCalledWith('lifecycleStatus', 'running');
  });
});
