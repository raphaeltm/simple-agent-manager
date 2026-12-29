import { Container } from '@cloudflare/containers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  VmAgentContainer,
  type VmAgentContainerLaunchConfig,
} from '../../../src/durable-objects/vm-agent-container';
import { SAM_TOOLS_AUTH_KEY } from '../../../src/durable-objects/vm-agent-container-sam-tools-forward';
import type { Env } from '../../../src/env';

const config: VmAgentContainerLaunchConfig = {
  nodeId: 'node-1',
  workspaceId: 'workspace-1',
  projectId: 'project-1',
  chatSessionId: 'session-1',
  repository: 'owner/repo',
  branch: 'main',
  workspaceDir: '/workspaces/repo',
  controlPlaneUrl: 'https://api.example.com',
  vmAgentPort: 8080,
};
const missing = () => new Error('Container exited with unexpected exit code: 78');
function fixture() {
  const values = new Map<string, unknown>();
  const physical = { running: false };
  const ctx = {
    container: physical,
    storage: {
      get: vi.fn(async (key: string) => values.get(key)),
      put: vi.fn(async (key: string, value: unknown) => {
        values.set(key, value);
      }),
      delete: vi.fn(async (key: string) => values.delete(key)),
    },
  };
  const instance = new VmAgentContainer(
    ctx as unknown as DurableObjectState<Record<string, never>>,
    {} as Env
  );
  vi.spyOn(instance, 'deleteSchedules').mockResolvedValue(undefined);
  const start = vi.spyOn(Container.prototype, 'startAndWaitForPorts');
  return { instance, physical, start, values };
}
afterEach(() => vi.restoreAllMocks());
describe('SAM tools tokens held for an earlier container', () => {
  const earlier = [{ agentSessionId: 'earlier-session', token: 'earlier-token' }];

  it('are cleared by a launch', async () => {
    const f = fixture();
    f.values.set(SAM_TOOLS_AUTH_KEY, earlier);
    f.start.mockImplementationOnce(async () => {
      f.physical.running = true;
    });
    expect(await f.instance.holdsSamToolsAuth()).toBe(true);

    await f.instance.launch(config, { nodeCallbackToken: 'private-token' });

    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.values.has(SAM_TOOLS_AUTH_KEY)).toBe(false);
    expect(await f.instance.holdsSamToolsAuth()).toBe(false);
  });

  it('are cleared by a delete', async () => {
    const f = fixture();
    f.values.set(SAM_TOOLS_AUTH_KEY, earlier);
    f.physical.running = true;
    const destroy = vi.spyOn(Container.prototype, 'destroy').mockResolvedValue(undefined);

    await f.instance.destroyForUser();

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(f.values.has(SAM_TOOLS_AUTH_KEY)).toBe(false);
  });

  it('are cleared by a delete that finds no container to destroy', async () => {
    const f = fixture();
    f.values.set(SAM_TOOLS_AUTH_KEY, earlier);
    const destroy = vi.spyOn(Container.prototype, 'destroy').mockResolvedValue(undefined);

    await f.instance.destroyForUser();

    expect(destroy).not.toHaveBeenCalled();
    expect(f.values.get('lifecycleStatus')).toBe('stopping');
    expect(f.values.has(SAM_TOOLS_AUTH_KEY)).toBe(false);
  });
});
describe('Instant bootstrap exit through launch', () => {
  it('retries one confirmed stopped bootstrap on the same container and launch identity', async () => {
    const f = fixture();
    f.start.mockRejectedValueOnce(missing()).mockImplementationOnce(async () => {
      f.physical.running = true;
    });
    await f.instance.launch(config, { nodeCallbackToken: 'private-token' });
    expect(f.start).toHaveBeenCalledTimes(2);
    expect(f.start.mock.instances).toEqual([f.instance, f.instance]);
    expect(f.start.mock.calls[0]).toEqual(f.start.mock.calls[1]);
    expect(f.values.get('lifecycleStatus')).toBe('running');
  });
  it('bounds permanent artifact failures and surfaces their reason', async () => {
    const f = fixture();
    f.start.mockRejectedValue(missing());
    await expect(f.instance.launch(config, { nodeCallbackToken: 'private-token' })).rejects.toThrow(
      'baked_artifact_missing'
    );
    expect(f.start).toHaveBeenCalledTimes(2);
    expect(f.values.get('lifecycleStatus')).toBe('error');
  });
  it.each([1, 77, 79, 137])('does not retry unrelated exit %s', async (code) => {
    const f = fixture();
    const error = new Error(`Container exited with unexpected exit code: ${code}`);
    f.start.mockRejectedValue(error);
    await expect(f.instance.launch(config, { nodeCallbackToken: 'private-token' })).rejects.toBe(
      error
    );
    expect(f.start).toHaveBeenCalledTimes(1);
  });
  it('never retries when physical termination is unproven', async () => {
    const f = fixture();
    f.physical.running = true;
    f.start.mockRejectedValue(missing());
    await expect(f.instance.launch(config, { nodeCallbackToken: 'private-token' })).rejects.toThrow(
      'baked_artifact_missing'
    );
    expect(f.start).toHaveBeenCalledTimes(1);
  });
  it('does not retry when the physical running flag is absent', async () => {
    const f = fixture();
    Reflect.deleteProperty(f.physical, 'running');
    f.start.mockRejectedValue(missing());
    await expect(f.instance.launch(config, { nodeCallbackToken: 'private-token' })).rejects.toThrow(
      'baked_artifact_missing'
    );
    expect(f.start).toHaveBeenCalledTimes(1);
  });
  it('does not classify a message containing arbitrary output as a bootstrap exit', async () => {
    const f = fixture();
    const error = new Error('tool output: Container exited with unexpected exit code: 78');
    f.start.mockRejectedValue(error);
    await expect(f.instance.launch(config, { nodeCallbackToken: 'private-token' })).rejects.toBe(
      error
    );
    expect(f.start).toHaveBeenCalledTimes(1);
  });
});
