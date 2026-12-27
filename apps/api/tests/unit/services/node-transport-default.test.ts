/**
 * Cloudflare Tunnel as the default VM transport, through the real resolver and the real
 * provisionNode, with nothing set (.claude/rules/62). Cloudflare is the stateful fake reached
 * through global fetch; the permission probe is the real request the Worker makes.
 */
// Register shared boundary mocks before importing production services.
import './node-tunnel-fixture';

import { describe, expect, it, vi } from 'vitest';

import {
  CloudflareTunnelApiError,
  probeTunnelWritePermission,
  TUNNEL_TOKEN_PERMISSION,
} from '../../../src/services/cloudflare-tunnel-api';
import {
  isDefaultManagedNodeTransport,
  resolveManagedNodeTransport,
} from '../../../src/services/node-tunnel-config';
import { provisionNode } from '../../../src/services/nodes';
import { persistError } from '../../../src/services/observability';
import {
  cf,
  env,
  freshNode,
  journal,
  logged,
  mocks,
  readNode,
  setEnv,
  sqlite,
  tunnelEnv,
} from './node-tunnel-fixture';

const MANAGED_VM = { runtime: 'vm', nodeClass: 'managed' } as const;
const persisted = vi.mocked(persistError);

function nodeError(id: string): string | null {
  const row = sqlite.prepare('SELECT error_message AS e FROM nodes WHERE id = ?').get(id) as {
    e: string | null;
  };
  return row.e;
}

function permissionWarnings() {
  return persisted.mock.calls.filter(([, input]) =>
    input.message.includes('cannot create tunnels')
  );
}

describe('the configured transport with nothing set', () => {
  const unset = { VM_AGENT_TRANSPORT: undefined };

  it('is Cloudflare Tunnel for managed VMs of both roles', () => {
    expect(resolveManagedNodeTransport(unset, { ...MANAGED_VM, nodeRole: 'workspace' })).toBe(
      'cloudflare-tunnel'
    );
    expect(resolveManagedNodeTransport(unset, { ...MANAGED_VM, nodeRole: 'deployment' })).toBe(
      'cloudflare-tunnel'
    );
    expect(resolveManagedNodeTransport({ VM_AGENT_TRANSPORT: '  ' }, MANAGED_VM)).toBe(
      'cloudflare-tunnel'
    );
    expect(isDefaultManagedNodeTransport(unset)).toBe(true);
    expect(isDefaultManagedNodeTransport({ VM_AGENT_TRANSPORT: 'cloudflare-tunnel' })).toBe(false);
  });

  it('leaves Instant containers and own machines to their own transport', () => {
    expect(
      resolveManagedNodeTransport(unset, { runtime: 'cf-container', nodeClass: 'managed' })
    ).toBeNull();
    expect(
      resolveManagedNodeTransport(unset, { runtime: 'vm', nodeClass: 'user-owned' })
    ).toBeNull();
  });

  it('keeps explicit choices: vm-public-dns is direct, reverse-tunnel and typos fail closed here', () => {
    expect(
      resolveManagedNodeTransport({ VM_AGENT_TRANSPORT: 'vm-public-dns' }, MANAGED_VM)
    ).toBeNull();
    // reverse-tunnel belongs to the self-host build's extension, not installed in this build.
    expect(() =>
      resolveManagedNodeTransport({ VM_AGENT_TRANSPORT: 'reverse-tunnel' }, MANAGED_VM)
    ).toThrow(/Unsupported VM_AGENT_TRANSPORT/);
    expect(() =>
      resolveManagedNodeTransport({ VM_AGENT_TRANSPORT: 'cloudflare-tunnle' }, MANAGED_VM)
    ).toThrow(/Unsupported VM_AGENT_TRANSPORT/);
  });
});

describe('probeTunnelWritePermission', () => {
  it('reads 404 for the reserved tunnel as granted, without creating or listing anything', async () => {
    await expect(probeTunnelWritePermission(env)).resolves.toEqual({ verdict: 'granted' });
    expect(cf.calls.map((call) => call.op)).toEqual(['tunnel.permission_probe']);
  });

  it.each([401, 403])('reads HTTP %i as refused', async (status) => {
    cf.inject('tunnel.permission_probe', { kind: 'status', status, code: 10000 });
    const probe = await probeTunnelWritePermission(env);
    expect(probe.verdict).toBe('refused');
    expect(cf.callCount('tunnel.permission_probe')).toBe(1);
  });

  it.each([
    ['a 5xx on every attempt', { kind: 'status', status: 503, code: 10001 } as const],
    ['a rate limit on every attempt', { kind: 'status', status: 429, code: 10013 } as const],
    ['a network failure on every attempt', { kind: 'network' } as const],
  ])('reads %s as inconclusive, never as either verdict', async (_label, fault) => {
    cf.inject('tunnel.permission_probe', fault, 3);
    const probe = await probeTunnelWritePermission(env);
    expect(probe.verdict).toBe('inconclusive');
  });

  it('reads an unexpected status as inconclusive', async () => {
    cf.inject('tunnel.permission_probe', { kind: 'status', status: 400, code: 7003 });
    await expect(probeTunnelWritePermission(env)).resolves.toMatchObject({
      verdict: 'inconclusive',
    });
  });

  it('names the permission in every 401/403 tunnel API error', () => {
    const error = new CloudflareTunnelApiError('tunnel.create', 403, [10000], 'denied');
    expect(error.message).toContain(TUNNEL_TOKEN_PERMISSION);
    expect(error.permissionDenied).toBe(true);
    // Control: other failures do not blame the token.
    const outage = new CloudflareTunnelApiError('tunnel.create', 503, [], 'busy');
    expect(outage.message).not.toContain(TUNNEL_TOKEN_PERMISSION);
    expect(outage.permissionDenied).toBe(false);
  });
});

describe('provisionNode with nothing set', () => {
  it('gives a workspace VM a tunnel when the token may create tunnels', async () => {
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: undefined }));
    const node = await freshNode();
    await provisionNode(node.id, env);
    const [tunnel] = cf.liveTunnels();
    expect(readNode(node.id)).toMatchObject({
      status: 'running',
      transport: 'cloudflare-tunnel',
      tunnelId: tunnel?.id,
      backendDnsRecordId: null,
    });
    expect(cf.callCount('tunnel.permission_probe')).toBe(1);
    expect(mocks.createARecord).not.toHaveBeenCalled();
    expect(permissionWarnings()).toEqual([]);
  });

  it('gives a deployment VM a tunnel for its agent channel and keeps its public IP for app routes', async () => {
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: undefined }));
    const node = await freshNode({ nodeRole: 'deployment' });
    await provisionNode(node.id, env, undefined, undefined, { environmentId: 'env-1' });
    expect(readNode(node.id)).toMatchObject({
      status: 'running',
      transport: 'cloudflare-tunnel',
      ipAddress: '203.0.113.1',
    });
    expect(mocks.cloudInitVars[0]).toMatchObject({ role: 'deployment' });
  });

  it.each([401, 403])(
    'keeps creating VMs on public-IP transport when Cloudflare answers %i, and tells the owner',
    async (status) => {
      setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: undefined }));
      cf.inject('tunnel.permission_probe', { kind: 'status', status, code: 10000 });
      const node = await freshNode();
      await provisionNode(node.id, env);

      expect(readNode(node.id)).toMatchObject({
        status: 'running',
        transport: 'vm-public-dns',
        tunnelId: null,
        backendDnsRecordId: 'a-record-1',
      });
      expect(mocks.createARecord).toHaveBeenCalledWith(node.id, '203.0.113.1', env);
      expect(cf.liveTunnels()).toEqual([]);
      expect(cf.callCount('tunnel.create')).toBe(0);
      expect(journal(node.id)).toEqual([]);

      const warnings = permissionWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.[1]).toMatchObject({
        source: 'api',
        level: 'warn',
        nodeId: node.id,
        context: expect.objectContaining({ status, permission: TUNNEL_TOKEN_PERMISSION }),
      });
      expect(warnings[0]?.[1].message).toContain(TUNNEL_TOKEN_PERMISSION);
      expect(logged.some((line) => line.includes('tunnel_permission_missing'))).toBe(true);
    }
  );

  it.each([
    ['a Cloudflare outage', { kind: 'status', status: 503, code: 10001 } as const, 3],
    ['a network failure', { kind: 'network' } as const, 3],
    ['an unexpected answer', { kind: 'status', status: 400, code: 7003 } as const, 1],
  ])('fails the attempt on %s instead of guessing either way', async (_label, fault, times) => {
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: undefined }));
    cf.inject('tunnel.permission_probe', fault, times);
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(readNode(node.id)?.status).toBe('error');
    expect(nodeError(node.id)).toContain('tunnel.permission_probe');
    // Neither a downgrade to a public address nor a tunnel attempt, and no VM was paid for.
    expect(mocks.createVM).not.toHaveBeenCalled();
    expect(mocks.createARecord).not.toHaveBeenCalled();
    expect(cf.callCount('tunnel.create')).toBe(0);
    expect(permissionWarnings()).toEqual([]);
  });

  it('never probes or falls back when cloudflare-tunnel is set explicitly, and names the permission', async () => {
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: 'cloudflare-tunnel' }));
    cf.inject('tunnel.list', { kind: 'status', status: 403, code: 10000 });
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(cf.callCount('tunnel.permission_probe')).toBe(0);
    expect(readNode(node.id)?.status).toBe('error');
    expect(nodeError(node.id)).toContain(TUNNEL_TOKEN_PERMISSION);
    expect(mocks.createVM).not.toHaveBeenCalled();
    expect(mocks.createARecord).not.toHaveBeenCalled();
    expect(permissionWarnings()).toEqual([]);
  });

  it('never probes when vm-public-dns is set explicitly', async () => {
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: 'vm-public-dns' }));
    const node = await freshNode();
    await provisionNode(node.id, env);
    expect(readNode(node.id)).toMatchObject({ status: 'running', transport: 'vm-public-dns' });
    expect(cf.calls).toEqual([]);
  });
});
