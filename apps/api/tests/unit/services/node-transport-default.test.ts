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
import {
  readTunnelHistory,
  resolveNewManagedNodeTransport,
} from '../../../src/services/node-transport-default';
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

/** The "fell back to public IP" warnings, told apart by event from the lost-permission error. */
function permissionWarnings() {
  return persisted.mock.calls.filter(
    ([, input]) => input.context?.event === 'node_provisioning.tunnel_permission_missing'
  );
}

/** The Admin -> Errors rows provisionNode's failure path writes for one node. */
function provisioningErrorRows(nodeId: string) {
  return persisted.mock.calls
    .map(([, input]) => input)
    .filter(
      (input) =>
        input.level === 'error' &&
        input.nodeId === nodeId &&
        input.message.startsWith('Node provisioning failed:')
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
      codes: [1054],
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
      logged.some((line) => line.includes('tunnel_default_granted') && line.includes('1054'))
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

const HISTORY_SQL = 'FROM node_cloudflare_tunnels WHERE tunnel_id IS NOT NULL';

/**
 * A past VM of this installation, provisioned through the real provisionNode with the given
 * setting, so the tunnel journal and node row are written by their real writers. Mocks and
 * Cloudflare call counts are reset afterwards so assertions only see the next provisioning.
 */
async function provisionPastVm(setting: string | undefined): Promise<string> {
  setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: setting }));
  const past = await freshNode();
  await provisionNode(past.id, env);
  vi.clearAllMocks();
  cf.calls.length = 0;
  setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: undefined }));
  return past.id;
}

/** What happens to a past node row before the next VM is requested. */
const PAST_NODE_FATES: Array<[string, (id: string) => void]> = [
  ['still running', () => undefined],
  [
    'soft-deleted by cleanup',
    (id) => void sqlite.prepare("UPDATE nodes SET status = 'deleted' WHERE id = ?").run(id),
  ],
  // removeManagedNodeRecords (routes/nodes/delete.ts) removes the row outright; the journal row
  // has no foreign key and survives (asserted through deleteOwnedNode in node-delete-real-sql).
  [
    'removed by the owner’s Delete',
    (id) => void sqlite.prepare('DELETE FROM nodes WHERE id = ?').run(id),
  ],
];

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

function lostPermissionErrors() {
  return persisted.mock.calls.filter(
    ([, input]) => input.context?.event === 'node_provisioning.tunnel_permission_lost'
  );
}

/** Asserts the next VM was refused, nothing was created, and the owner was told why. */
function expectRefusedWithoutVm(nodeId: string, reason: string, history: string) {
  expect(readNode(nodeId)?.status).toBe('error');
  const error = nodeError(nodeId) ?? '';
  expect(error).toContain(reason);
  expect(error).toContain('HTTP 403, codes 10000');
  expect(error).toContain(TUNNEL_TOKEN_PERMISSION);
  expect(error).toContain('VM_AGENT_TRANSPORT=vm-public-dns');
  // No public-address VM, no tunnel attempt, and no "fell back" warning.
  expect(mocks.createVM).not.toHaveBeenCalled();
  expect(mocks.createARecord).not.toHaveBeenCalled();
  expect(cf.callCount('tunnel.create')).toBe(0);
  expect(permissionWarnings()).toEqual([]);
  const rows = lostPermissionErrors();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.[1]).toMatchObject({
    level: 'error',
    nodeId,
    context: expect.objectContaining({ history, permission: TUNNEL_TOKEN_PERMISSION }),
  });
}

describe('a refusal after this installation has created tunnels', () => {
  it.each(PAST_NODE_FATES)(
    'creates nothing and names the permission when a past tunnel VM is %s',
    async (_label, fate) => {
      const pastId = await provisionPastVm(undefined);
      expect(journal(pastId)[0]?.tunnelId).toBeTruthy();
      fate(pastId);
      cf.inject('tunnel.permission_probe', DENY);
      const node = await freshNode();
      await provisionNode(node.id, env);

      expectRefusedWithoutVm(node.id, 'has created Cloudflare tunnels before', 'created');
      expect(logged.some((line) => line.includes('tunnel_permission_lost'))).toBe(true);
    }
  );

  it('counts an own machine’s tunnel: it was created with the same token', async () => {
    const pastId = await provisionPastVm(undefined);
    sqlite.prepare("UPDATE nodes SET node_class = 'user-owned' WHERE id = ?").run(pastId);
    cf.inject('tunnel.permission_probe', DENY);
    const node = await freshNode();
    await provisionNode(node.id, env);

    expectRefusedWithoutVm(node.id, 'has created Cloudflare tunnels before', 'created');
  });

  it('counts an own machine tunnel recorded only on its node row, from before the journal', async () => {
    // Own machines enrolled before migration 0230 have nodes.tunnel_id and no journal row.
    const pastId = await provisionPastVm('vm-public-dns');
    sqlite
      .prepare(
        `UPDATE nodes SET node_class = 'user-owned', transport = 'cloudflare-tunnel',
           tunnel_id = 'legacy-tunnel' WHERE id = ?`
      )
      .run(pastId);
    expect(journal(pastId)).toEqual([]);
    cf.inject('tunnel.permission_probe', DENY);
    const node = await freshNode();
    await provisionNode(node.id, env);

    expectRefusedWithoutVm(node.id, 'has created Cloudflare tunnels before', 'created');
  });

  it('fails closed, and says the history is unknown, when it cannot be read', async () => {
    setEnv(UNSET());
    const lookup = watchHistoryLookup(true);
    cf.inject('tunnel.permission_probe', DENY);
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(lookup.count()).toBe(1);
    expectRefusedWithoutVm(node.id, 'could not read whether', 'unknown');
    expect(nodeError(node.id)).not.toContain('has created');
    expect(logged.some((line) => line.includes('tunnel_history_lookup_failed'))).toBe(true);
  });

  it('still falls back when past VMs ran on public IPs', async () => {
    const pastId = await provisionPastVm('vm-public-dns');
    expect(readNode(pastId)).toMatchObject({ status: 'running', transport: 'vm-public-dns' });
    cf.inject('tunnel.permission_probe', DENY);
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(readNode(node.id)).toMatchObject({ status: 'running', transport: 'vm-public-dns' });
    expect(permissionWarnings()).toHaveLength(1);
    expect(lostPermissionErrors()).toEqual([]);
  });

  it('still falls back after a tunnel attempt that never got a tunnel', async () => {
    // An explicit setting whose tunnel creation was refused: the journal row and the node's
    // transport are written, but Cloudflare never created a tunnel.
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: 'cloudflare-tunnel' }));
    cf.inject('tunnel.create', DENY);
    const attempt = await freshNode();
    await provisionNode(attempt.id, env);
    expect(readNode(attempt.id)?.status).toBe('error');
    expect(journal(attempt.id)).toHaveLength(1);
    expect(journal(attempt.id)[0]?.tunnelId).toBeNull();
    vi.clearAllMocks();

    setEnv(UNSET());
    cf.inject('tunnel.permission_probe', DENY);
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(readNode(node.id)).toMatchObject({ status: 'running', transport: 'vm-public-dns' });
    expect(lostPermissionErrors()).toEqual([]);
  });

  it('reads the history only on a refusal, never on the granted path', async () => {
    setEnv(UNSET());
    const lookup = watchHistoryLookup(false);
    const node = await freshNode();
    await provisionNode(node.id, env);

    expect(readNode(node.id)).toMatchObject({ status: 'running', transport: 'cloudflare-tunnel' });
    expect(lookup.count()).toBe(0);
  });

  it('reads the history once on a refusal with no tunnel history, then falls back', async () => {
    setEnv(UNSET());
    const lookup = watchHistoryLookup(false);
    cf.inject('tunnel.permission_probe', DENY);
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

  // Rule 74 divergence: the probe reads a tunnel ("may this token read tunnels?") while the
  // condition is "may this token create tunnels?". A read-only token passes the probe and is
  // refused at tunnel.create. It must get the same outcome as an explicit cloudflare-tunnel
  // setting: no VM, no public address, an error naming the permission, an Admin -> Errors row.
  it('does not fall back late: probe granted but tunnel creation refused fails with no VM', async () => {
    setEnv(UNSET());
    cf.inject('tunnel.create', DENY);
    const node = await freshNode();
    await provisionNode(node.id, env);
    expect(cf.callCount('tunnel.permission_probe')).toBe(1);
    expect(readNode(node.id)?.status).toBe('error');
    expect(readNode(node.id)?.transport).not.toBe('vm-public-dns');
    expect(nodeError(node.id)).toContain(TUNNEL_TOKEN_PERMISSION);
    expect(mocks.createVM).not.toHaveBeenCalled();
    expect(mocks.createARecord).not.toHaveBeenCalled();
    expect(permissionWarnings()).toEqual([]);
    const errorRows = provisioningErrorRows(node.id);
    expect(errorRows).toHaveLength(1);
    expect(errorRows[0]?.message).toContain(TUNNEL_TOKEN_PERMISSION);
    const unsetError = nodeError(node.id);
    vi.clearAllMocks();

    // Control: an explicit setting refused at the same step fails with the same text.
    setEnv(tunnelEnv({ VM_AGENT_TRANSPORT: 'cloudflare-tunnel' }));
    cf.inject('tunnel.create', DENY);
    const explicit = await freshNode();
    await provisionNode(explicit.id, env);
    expect(nodeError(explicit.id)).toBe(unsetError);
    expect(provisioningErrorRows(explicit.id)[0]?.message).toBe(errorRows[0]?.message);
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

describe('readTunnelHistory answers', () => {
  function databaseAnswering(row: Record<string, unknown> | null) {
    return {
      ...env,
      DATABASE: { prepare: () => ({ first: () => Promise.resolve(row) }) },
    } as unknown as typeof env;
  }

  it.each([
    [{ found: 1 }, 'created'],
    [{ found: 1n }, 'created'],
    [{ found: '1' }, 'created'],
    [{ found: 0 }, 'none'],
    [{ found: 0n }, 'none'],
    [{ found: '0' }, 'none'],
  ])('reads %o as %s', async (row, expected) => {
    expect(await readTunnelHistory(databaseAnswering(row), 'node-x')).toBe(expected);
  });

  it.each([[null], [{}], [{ found: null }], [{ found: 'true' }], [{ found: 2 }]])(
    'reads an unexpected answer %o as unknown, never none',
    async (row) => {
      expect(await readTunnelHistory(databaseAnswering(row), 'node-x')).toBe('unknown');
    }
  );
});
