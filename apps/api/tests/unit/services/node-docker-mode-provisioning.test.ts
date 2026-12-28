/**
 * The Docker mode a rented machine is created with, through the real provisionNode and the real
 * admin setting (.claude/rules/62). The mode is chosen once per machine incarnation: a resumed
 * allocation keeps the mode its VM may already have booted with, like the transport.
 */
// Register shared boundary mocks before importing production services.
import './node-tunnel-fixture';

import { ProviderError } from '@simple-agent-manager/providers';
import { describe, expect, it } from 'vitest';

import { updateAdminSettings } from '../../../src/services/admin-settings';
import { provisionNode } from '../../../src/services/nodes';
import { env, freshNode, mocks, readNode, setEnv, sqlite, tunnelEnv } from './node-tunnel-fixture';

const publicIpEnv = () => tunnelEnv({ VM_AGENT_TRANSPORT: 'vm-public-dns' });

async function setRootless(value: boolean): Promise<void> {
  await updateAdminSettings(env, {
    changes: [{ name: 'vmWorkspaces.rootlessDocker', value }],
    actorUserId: 'admin',
  });
}

function storedDockerMode(id: string) {
  return sqlite
    .prepare(
      `SELECT docker_mode AS mode, docker_mode_applied AS applied, docker_mode_problem AS problem
       FROM nodes WHERE id = ?`
    )
    .get(id) as { mode: string | null; applied: string | null; problem: string | null };
}

function renderedDockerModes(): unknown[] {
  return mocks.cloudInitVars.map((vars) => vars.dockerMode);
}

describe('provisionNode Docker mode', () => {
  it('creates a root-daemon machine when nothing is set', async () => {
    setEnv(publicIpEnv());
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(readNode(node.id)?.status).toBe('running');
    expect(storedDockerMode(node.id).mode).toBeNull();
    expect(renderedDockerModes()).toEqual([undefined]);
  });

  it('records rootless and tells the machine when an admin turns it on', async () => {
    setEnv(publicIpEnv());
    await setRootless(true);
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(readNode(node.id)?.status).toBe('running');
    expect(storedDockerMode(node.id)).toEqual({ mode: 'rootless', applied: null, problem: null });
    expect(renderedDockerModes()).toEqual(['rootless']);
  });

  it('keeps the mode of a resumed allocation when the setting changes in between', async () => {
    setEnv(publicIpEnv());
    await setRootless(true);
    const node = await freshNode();
    const incarnation = readNode(node.id)?.incarnation;
    if (!incarnation) throw new Error('fresh node has no incarnation');
    // Cut before the create request was sent, so the resumed attempt creates the VM itself.
    const durableAllocation = {
      createdAt: Date.now(),
      initialIncarnationId: incarnation,
      incarnationId: crypto.randomUUID(),
      providerCreateRequested: false,
    };
    mocks.createVM.mockRejectedValueOnce(new ProviderError('hetzner', undefined, 'socket hang up'));
    await expect(provisionNode(node.id, env, undefined, { durableAllocation })).rejects.toThrow();

    await setRootless(false);
    await provisionNode(node.id, env, undefined, { durableAllocation });

    expect(readNode(node.id)?.status).toBe('running');
    expect(storedDockerMode(node.id).mode).toBe('rootless');
    expect(renderedDockerModes()).toEqual(['rootless', 'rootless']);
  });

  it('a new machine after the setting is turned off is a root-daemon machine again', async () => {
    setEnv(publicIpEnv());
    await setRootless(true);
    await setRootless(false);
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(storedDockerMode(node.id).mode).toBeNull();
    expect(renderedDockerModes()).toEqual([undefined]);
  });
});
