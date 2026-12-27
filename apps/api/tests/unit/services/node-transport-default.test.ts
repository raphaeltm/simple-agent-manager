/**
 * Cloudflare Tunnel as the default VM transport, through the real resolver and the real
 * provisionNode, with nothing set (.claude/rules/62). Cloudflare is the stateful fake reached
 * through global fetch; the permission probe is the real request the Worker makes.
 */
// Register shared boundary mocks before importing production services.
import './node-tunnel-fixture';

import { ProviderError } from '@simple-agent-manager/providers';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import * as observabilitySchema from '../../../src/db/observability-schema';
import {
  CloudflareTunnelApiError,
  probeTunnelWritePermission,
  TUNNEL_TOKEN_PERMISSION,
} from '../../../src/services/cloudflare-tunnel-api';
import { resolveNewManagedNodeTransport } from '../../../src/services/node-transport-default';
import {
  isDefaultManagedNodeTransport,
  resolveManagedNodeTransport,
} from '../../../src/services/node-tunnel-config';
import { provisionNode } from '../../../src/services/nodes';
import { persistError } from '../../../src/services/observability';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';
import {
  cf,
  env,
  freshNode,
  journal,
  logged,
  mocks,
  provider as fixtureProvider,
  readNode,
  setEnv,
  sqlite,
  tunnelEnv,
  USER,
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
    await expect(probeTunnelWritePermission(env)).resolves.toEqual({
      verdict: 'granted',
      status: 404,
      codes: [1003],
    });
    expect(cf.calls.map((call) => call.op)).toEqual(['tunnel.permission_probe']);
  });

  it.each([401, 403])('reads HTTP %i as refused', async (status) => {
    cf.inject('tunnel.permission_probe', { kind: 'status', status, code: 10000 });
    const probe = await probeTunnelWritePermission(env);
    expect(probe).toMatchObject({ verdict: 'refused', error: { status, codes: [10000] } });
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

  it.each([
    [
      'a 403 block page with no Cloudflare error code',
      { kind: 'raw', status: 403, body: '<html>blocked</html>' } as const,
    ],
    ['a 401 with no Cloudflare error code', { kind: 'raw', status: 401, body: '' } as const],
    [
      'a 404 with no Cloudflare error code',
      { kind: 'raw', status: 404, body: 'Not Found' } as const,
    ],
    [
      'a routing 404 (code 7003), which never reached the tunnel',
      { kind: 'status', status: 404, code: 7003 } as const,
    ],
  ])('reads %s as inconclusive', async (_label, fault) => {
    cf.inject('tunnel.permission_probe', fault);
    await expect(probeTunnelWritePermission(env)).resolves.toMatchObject({
      verdict: 'inconclusive',
    });
    expect(cf.callCount('tunnel.permission_probe')).toBe(1);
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
    // The decision is logged, with Cloudflare's answer, so a deployment can show it ran.
    expect(
      logged.some((line) => line.includes('tunnel_default_granted') && line.includes('1003'))
    ).toBe(true);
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
    [
      'a refusal that did not come from Cloudflare',
      { kind: 'raw', status: 403, body: '<html>blocked</html>' } as const,
      1,
    ],
    ['a routing 404', { kind: 'status', status: 404, code: 7003 } as const, 1],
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

const UNSET = () => tunnelEnv({ VM_AGENT_TRANSPORT: undefined });
const DENY = { kind: 'status', status: 403, code: 10000 } as const;

function durableFor(id: string) {
  const incarnation = readNode(id)?.incarnation;
  if (!incarnation) throw new Error(`node ${id} has no incarnation`);
  return {
    createdAt: Date.now(),
    initialIncarnationId: incarnation,
    incarnationId: crypto.randomUUID(),
  };
}

const HISTORY_SQL = "transport = 'cloudflare-tunnel' AND node_class = 'managed'";

/** A past node of this installation, recorded on a tunnel by the real schema. */
async function seedTunnelHistory(status: string, nodeClass = 'managed'): Promise<string> {
  const past = await freshNode();
  sqlite
    .prepare('UPDATE nodes SET transport = ?, status = ?, node_class = ? WHERE id = ?')
    .run('cloudflare-tunnel', status, nodeClass, past.id);
  return past.id;
}

/** Wraps the real D1 binding: counts the tunnel-history lookup, or makes it fail. */
function watchHistoryLookup(fail: boolean): { count: () => number } {
  const real = env.DATABASE;
  let count = 0;
  const DATABASE = new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (sql.includes(HISTORY_SQL)) {
            count += 1;
            if (fail) throw new Error('D1_ERROR: simulated outage');
          }
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  setEnv({ ...env, DATABASE });
  return { count: () => count };
}

describe('a refusal after this installation has run VMs on tunnels', () => {
  it.each(['running', 'deleted'])(
    'creates nothing and names the permission when a %s VM ran on a tunnel',
    async (pastStatus) => {
      setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: undefined }));
      await seedTunnelHistory(pastStatus);
      cf.inject('tunnel.permission_probe', { kind: 'status', status: 403, code: 10000 });
      const node = await freshNode();
      await provisionNode(node.id, env);

      expect(readNode(node.id)?.status).toBe('error');
      const error = nodeError(node.id) ?? '';
      expect(error).toContain('has run VMs on Cloudflare Tunnel');
      expect(error).toContain('HTTP 403, codes 10000');
      expect(error).toContain(TUNNEL_TOKEN_PERMISSION);
      expect(error).toContain('VM_AGENT_TRANSPORT=vm-public-dns');
      // No public-address VM, no tunnel attempt, and no "fell back" warning.
      expect(mocks.createVM).not.toHaveBeenCalled();
      expect(mocks.createARecord).not.toHaveBeenCalled();
      expect(cf.callCount('tunnel.create')).toBe(0);
      expect(permissionWarnings()).toEqual([]);
      expect(logged.some((line) => line.includes('tunnel_permission_missing_after_tunnels'))).toBe(
        true
      );
    }
  );

  it('fails closed when the tunnel history cannot be read', async () => {
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: undefined }));
    const lookup = watchHistoryLookup(true);
    cf.inject('tunnel.permission_probe', { kind: 'status', status: 403, code: 10000 });
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(lookup.count()).toBe(1);
    expect(readNode(node.id)?.status).toBe('error');
    expect(nodeError(node.id)).toContain(TUNNEL_TOKEN_PERMISSION);
    expect(mocks.createVM).not.toHaveBeenCalled();
    expect(mocks.createARecord).not.toHaveBeenCalled();
    expect(permissionWarnings()).toEqual([]);
    expect(logged.some((line) => line.includes('tunnel_history_lookup_failed'))).toBe(true);
  });

  it('still falls back when only an own machine has run a tunnel', async () => {
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: undefined }));
    await seedTunnelHistory('running', 'user-owned');
    cf.inject('tunnel.permission_probe', { kind: 'status', status: 403, code: 10000 });
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(readNode(node.id)).toMatchObject({ status: 'running', transport: 'vm-public-dns' });
    expect(permissionWarnings()).toHaveLength(1);
  });

  it('reads the history only on a refusal, never on the granted path', async () => {
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: undefined }));
    const lookup = watchHistoryLookup(false);
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(readNode(node.id)).toMatchObject({ status: 'running', transport: 'cloudflare-tunnel' });
    expect(lookup.count()).toBe(0);
  });

  it('reads the history once on a refusal with no tunnel history, then falls back', async () => {
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: undefined }));
    const lookup = watchHistoryLookup(false);
    cf.inject('tunnel.permission_probe', { kind: 'status', status: 403, code: 10000 });
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(lookup.count()).toBe(1);
    expect(readNode(node.id)).toMatchObject({ status: 'running', transport: 'vm-public-dns' });
  });
});

describe('a resumed incarnation keeps the transport it was first given', () => {
  it.each([
    ['granted, then revoked', false, 'cloudflare-tunnel'],
    ['refused, then granted', true, 'vm-public-dns'],
  ])('is not re-probed when the permission was %s', async (_label, denyFirst, transport) => {
    setEnv(UNSET());
    const node = await freshNode();
    const durableAllocation = durableFor(node.id);
    if (denyFirst) cf.inject('tunnel.permission_probe', DENY);
    mocks.createVM.mockRejectedValueOnce(new ProviderError('hetzner', undefined, 'socket hang up'));
    await expect(provisionNode(node.id, env, undefined, { durableAllocation })).rejects.toThrow();
    if (!denyFirst) cf.inject('tunnel.permission_probe', DENY);
    mocks.createProvider.mockResolvedValue({
      ...fixtureProvider,
      provider: { ...fixtureProvider.provider, listVMs: vi.fn().mockResolvedValue([]) },
    });
    await expect(provisionNode(node.id, env, undefined, { durableAllocation })).rejects.toThrow(
      /second create is forbidden/
    );
    expect(cf.callCount('tunnel.permission_probe')).toBe(1);
    expect(readNode(node.id)?.transport).toBe(transport);
  });
});

describe('resolveNewManagedNodeTransport gates', () => {
  it.each([
    { runtime: 'cf-container', nodeClass: 'managed' },
    { runtime: 'vm', nodeClass: 'user-owned' },
  ] as const)('never probes for %o', async (kind) => {
    setEnv(UNSET());
    cf.inject('tunnel.permission_probe', { kind: 'network' }, 3);
    await expect(
      resolveNewManagedNodeTransport(env, { id: 'n', userId: USER, ...kind })
    ).resolves.toBeNull();
    expect(cf.calls).toEqual([]);
  });

  it('persists a readable warn row in the observability database', async () => {
    const observability = new Database(':memory:');
    createAllSchemaTables(observability, observabilitySchema);
    setEnv(Object.assign(UNSET(), { OBSERVABILITY_DATABASE: createSqliteD1(observability) }));
    const actual = await vi.importActual<typeof import('../../../src/services/observability')>(
      '../../../src/services/observability'
    );
    persisted.mockImplementationOnce(actual.persistError);
    cf.inject('tunnel.permission_probe', DENY);
    const node = await freshNode();
    await provisionNode(node.id, env);
    const rows = observability
      .prepare('SELECT level, node_id, user_id, context FROM platform_errors')
      .all() as Array<{ level: string; node_id: string; user_id: string; context: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ level: 'warn', node_id: node.id, user_id: USER });
    expect(JSON.parse(rows[0]?.context ?? '{}')).toMatchObject({ status: 403, codes: '10000' });
  });

  it('stops at a cancellation during the probe, before any provider work', async () => {
    setEnv(UNSET());
    const node = await freshNode();
    const controller = new AbortController();
    const reason = new Error('caller deadline');
    cf.inject('tunnel.permission_probe', { kind: 'hook', run: () => controller.abort(reason) });
    await expect(
      provisionNode(node.id, env, undefined, { signal: controller.signal })
    ).rejects.toBe(reason);
    expect(mocks.createProvider).not.toHaveBeenCalled();
    expect(cf.callCount('tunnel.create')).toBe(0);
    expect(logged.some((line) => line.includes('tunnel_default_granted'))).toBe(false);
  });

  it('retries a single transient failure, then lets the real answer decide', async () => {
    cf.inject('tunnel.permission_probe', { kind: 'status', status: 503, code: 10001 });
    await expect(probeTunnelWritePermission(env)).resolves.toMatchObject({ verdict: 'granted' });
    expect(cf.callCount('tunnel.permission_probe')).toBe(2);
  });

  it('falls back to public IP for a refused deployment VM too, and says so', async () => {
    setEnv(UNSET());
    cf.inject('tunnel.permission_probe', DENY);
    const node = await freshNode({ nodeRole: 'deployment' });
    await provisionNode(node.id, env, undefined, undefined, { environmentId: 'env-1' });
    expect(readNode(node.id)).toMatchObject({ status: 'running', transport: 'vm-public-dns' });
    expect(mocks.createARecord).toHaveBeenCalledTimes(1);
    expect(permissionWarnings()[0]?.[1].context).toMatchObject({ nodeRole: 'deployment' });
  });

  it('treats a blank setting as unset: it probes and may fall back', async () => {
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: '  ' }));
    cf.inject('tunnel.permission_probe', DENY);
    const node = await freshNode();
    await provisionNode(node.id, env);
    expect(readNode(node.id)).toMatchObject({ status: 'running', transport: 'vm-public-dns' });
  });

  it('does not fall back late: probe granted but tunnel creation refused fails with no VM', async () => {
    setEnv(UNSET());
    cf.inject('tunnel.create', DENY);
    const node = await freshNode();
    await provisionNode(node.id, env);
    expect(readNode(node.id)?.status).toBe('error');
    expect(nodeError(node.id)).toContain(TUNNEL_TOKEN_PERMISSION);
    expect(mocks.createVM).not.toHaveBeenCalled();
    expect(mocks.createARecord).not.toHaveBeenCalled();
    expect(permissionWarnings()).toEqual([]);
  });

  it('sends the probe with the Worker token', async () => {
    const spy = vi.fn(cf.fetch);
    globalThis.fetch = spy as typeof fetch;
    await probeTunnelWritePermission(env);
    expect(spy.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: `Bearer ${env.CF_API_TOKEN}`,
    });
  });
});
