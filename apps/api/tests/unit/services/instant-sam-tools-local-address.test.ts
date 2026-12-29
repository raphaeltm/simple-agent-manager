import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { resolveAdminSetting } from '../../../src/services/admin-settings-resolution';
import {
  capabilityAdvertisesSamToolsLocalAddress,
  isInstantSamToolsLocalAddressSwitchEnabled,
  resolveInstantSamToolsLocalAddress,
} from '../../../src/services/instant-sam-tools-local-address';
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

  // Only an answer may put a token in the container. "Could not check" never does.
  it('returns true when the capability probe throws', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValue(true);
    vi.mocked(nodeAgentRequest).mockRejectedValue(new Error('container unreachable'));

    await expect(resolveInstantSamToolsLocalAddress(env, probe)).resolves.toBe(true);
  });

  // A coding agent already runs when a session is added, so SAM's record outranks the answer.
  it('added session: SAM holding a token of the container decides before the container is asked', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValue(true);
    vi.mocked(nodeAgentRequest).mockResolvedValue({ samToolsLocalAddress: false });
    const added = (containerHoldsAuth: () => Promise<boolean>) =>
      resolveInstantSamToolsLocalAddress(env, { ...probe, containerHoldsAuth });

    await expect(added(async () => true)).resolves.toBe(true);
    expect(nodeAgentRequest).not.toHaveBeenCalled();

    // Nothing recorded: the container's agent is asked, as at a first start.
    await expect(added(async () => false)).resolves.toBe(false);
    expect(nodeAgentRequest).toHaveBeenCalledOnce();

    // The record cannot be read: the address, never the token.
    await expect(added(() => Promise.reject(new Error('object unavailable')))).resolves.toBe(true);
    expect(nodeAgentRequest).toHaveBeenCalledOnce();
  });

  // Just after a deploy a running container's object still runs the earlier Worker version.
  it('added session: an object from before this feature leaves the answer to its container', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValue(true);
    const older = () =>
      Promise.reject(
        new TypeError('The RPC receiver does not implement the method "holdsSamToolsAuth".')
      );
    for (const samToolsLocalAddress of [false, true]) {
      vi.mocked(nodeAgentRequest).mockResolvedValue({ samToolsLocalAddress });
      await expect(
        resolveInstantSamToolsLocalAddress(env, { ...probe, containerHoldsAuth: older })
      ).resolves.toBe(samToolsLocalAddress);
    }
  });

  it('added session: the setting off still wins over a recorded token', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValue(false);
    const containerHoldsAuth = vi.fn(async () => true);

    await expect(
      resolveInstantSamToolsLocalAddress(env, { ...probe, containerHoldsAuth })
    ).resolves.toBe(false);
    expect(containerHoldsAuth).not.toHaveBeenCalled();
  });

  it('returns true when the capability response is malformed (not an object)', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValue(true);
    vi.mocked(nodeAgentRequest).mockResolvedValue('not-an-object');

    await expect(resolveInstantSamToolsLocalAddress(env, probe)).resolves.toBe(true);
  });

  it('still asks the agent when reading the kill switch throws', async () => {
    vi.mocked(resolveAdminSetting).mockRejectedValue(new Error('settings unavailable'));
    vi.mocked(nodeAgentRequest).mockResolvedValue({ samToolsLocalAddress: true });

    await expect(resolveInstantSamToolsLocalAddress(env, probe)).resolves.toBe(true);
    expect(nodeAgentRequest).toHaveBeenCalledOnce();
  });
});

describe('capabilityAdvertisesSamToolsLocalAddress (shared by the wake path)', () => {
  it('is true only when the flag is exactly true', () => {
    expect(capabilityAdvertisesSamToolsLocalAddress({ samToolsLocalAddress: true })).toBe(true);
    expect(capabilityAdvertisesSamToolsLocalAddress({ samToolsLocalAddress: false })).toBe(false);
    expect(capabilityAdvertisesSamToolsLocalAddress({ samToolsLocalAddress: 'yes' })).toBe(false);
    expect(capabilityAdvertisesSamToolsLocalAddress({})).toBe(false);
  });

  it('treats a malformed/non-object response as not capable', () => {
    expect(capabilityAdvertisesSamToolsLocalAddress('not-an-object')).toBe(false);
    expect(capabilityAdvertisesSamToolsLocalAddress(null)).toBe(false);
    expect(capabilityAdvertisesSamToolsLocalAddress(undefined)).toBe(false);
  });
});

describe('isInstantSamToolsLocalAddressSwitchEnabled (shared by the wake path)', () => {
  it('reflects the switch value, and counts as on when it cannot be read', async () => {
    vi.mocked(resolveAdminSetting).mockResolvedValueOnce(true);
    await expect(isInstantSamToolsLocalAddressSwitchEnabled(env)).resolves.toBe(true);

    vi.mocked(resolveAdminSetting).mockResolvedValueOnce(false);
    await expect(isInstantSamToolsLocalAddressSwitchEnabled(env)).resolves.toBe(false);

    vi.mocked(resolveAdminSetting).mockRejectedValueOnce(new Error('settings unavailable'));
    await expect(isInstantSamToolsLocalAddressSwitchEnabled(env)).resolves.toBe(true);
  });
});
