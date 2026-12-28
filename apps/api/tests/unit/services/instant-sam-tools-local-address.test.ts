import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { resolveAdminSetting } from '../../../src/services/admin-settings-resolution';
import { resolveInstantSamToolsLocalAddress } from '../../../src/services/instant-sam-tools-local-address';
import { nodeAgentRequest } from '../../../src/services/node-agent';

vi.mock('../../../src/services/admin-settings-resolution', () => ({
  resolveAdminSetting: vi.fn(),
}));
vi.mock('../../../src/services/node-agent', () => ({ nodeAgentRequest: vi.fn() }));

const env = {} as Env;
const probe = { nodeId: 'node-1', workspaceId: 'ws-1', userId: 'user-1' };

beforeEach(() => vi.clearAllMocks());

describe('resolveInstantSamToolsLocalAddress', () => {
  it('returns false and never probes when the kill switch is off', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValue(false);

    await expect(resolveInstantSamToolsLocalAddress(env, probe)).resolves.toBe(false);
    // The default-off configuration must pay zero extra I/O on the cold-start path.
    expect(nodeAgentRequest).not.toHaveBeenCalled();
  });

  it('returns true when the switch is on and the agent advertises the capability', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValue(true);
    vi.mocked(nodeAgentRequest).mockResolvedValue({
      sessionRuntimeContract: { supported: true, version: 1 },
      samToolsLocalAddress: true,
    });

    await expect(resolveInstantSamToolsLocalAddress(env, probe)).resolves.toBe(true);
    expect(nodeAgentRequest).toHaveBeenCalledWith(
      'node-1',
      env,
      '/workspaces/ws-1/agent-capabilities',
      expect.objectContaining({
        method: 'GET',
        userId: 'user-1',
        workspaceId: 'ws-1',
        noWakeContainer: true,
        recoverContainerOnTimeout: false,
      })
    );
  });

  it('returns false when the switch is on but the agent does not advertise the capability', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValue(true);
    vi.mocked(nodeAgentRequest).mockResolvedValue({
      sessionRuntimeContract: { supported: true, version: 1 },
    });

    await expect(resolveInstantSamToolsLocalAddress(env, probe)).resolves.toBe(false);
  });

  it('treats an explicit false capability as not capable', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValue(true);
    vi.mocked(nodeAgentRequest).mockResolvedValue({ samToolsLocalAddress: false });

    await expect(resolveInstantSamToolsLocalAddress(env, probe)).resolves.toBe(false);
  });

  it('fails closed to false when the capability probe throws', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValue(true);
    vi.mocked(nodeAgentRequest).mockRejectedValue(new Error('container unreachable'));

    await expect(resolveInstantSamToolsLocalAddress(env, probe)).resolves.toBe(false);
  });

  it('fails closed to false when a malformed (non-object) capability response is returned', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValue(true);
    vi.mocked(nodeAgentRequest).mockResolvedValue('not-an-object');

    await expect(resolveInstantSamToolsLocalAddress(env, probe)).resolves.toBe(false);
  });

  it('fails closed to false when reading the kill switch throws', async () => {
    vi.mocked(resolveAdminSetting).mockRejectedValue(new Error('settings unavailable'));

    await expect(resolveInstantSamToolsLocalAddress(env, probe)).resolves.toBe(false);
    expect(nodeAgentRequest).not.toHaveBeenCalled();
  });
});
