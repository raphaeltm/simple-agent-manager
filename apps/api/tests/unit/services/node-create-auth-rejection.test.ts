import { HetznerProvider } from '@simple-agent-manager/providers';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { provisionNode } from '../../../src/services/node-provisioning';
import { deleteNodeResourcesStrict } from '../../../src/services/strict-node-deletion';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const mocks = vi.hoisted(() => ({ provider: vi.fn() }));
vi.mock('../../../src/services/provider-credentials', async (load) => ({
  ...(await load<typeof import('../../../src/services/provider-credentials')>()),
  createProviderForUser: mocks.provider,
}));
vi.mock('../../../src/lib/secrets', () => ({ getCredentialEncryptionKey: () => 'test-key' }));
vi.mock('../../../src/services/jwt', () => ({
  signCurrentNodeCallbackToken: vi.fn().mockResolvedValue('callback'),
}));
vi.mock('@simple-agent-manager/cloud-init', async (load) => ({
  ...(await load<typeof import('@simple-agent-manager/cloud-init')>()),
  generateCloudInit: () => 'cloud-init',
  validateCloudInitSize: () => true,
}));
vi.mock('../../../src/services/dns', () => ({
  createNodeBackendDNSRecord: vi.fn().mockResolvedValue('dns'),
  deleteDNSRecord: vi.fn(),
}));
vi.mock('../../../src/services/observability', () => ({ persistError: vi.fn() }));

let sqlite: Database.Database;
let env: Env;
const allocation = {
  createdAt: Date.now(),
  initialIncarnationId: 'initial',
  incarnationId: 'attempt',
  providerCreateRequested: false,
  markProviderCreateRequested: vi.fn().mockResolvedValue(undefined),
};
function row() {
  return sqlite
    .prepare(
      'SELECT status, error_message, runtime_termination_confirmed_at, provider_instance_id FROM nodes'
    )
    .get() as {
    status: string;
    error_message: string | null;
    runtime_termination_confirmed_at: string | null;
    provider_instance_id: string | null;
  };
}
function reject(status: number, code: string) {
  const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
    expect(init?.method).toBe('POST');
    return new Response(JSON.stringify({ error: { code, message: 'token refused' } }), { status });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
beforeEach(() => {
  vi.clearAllMocks();
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  env = {
    DATABASE: createSqliteD1(sqlite),
    BASE_DOMAIN: 'example.com',
    // These tests cover the public-IP path; an unset setting now means Cloudflare Tunnel.
    VM_AGENT_TRANSPORT: 'vm-public-dns',
    ENVIRONMENT: 'staging',
    SAM_INSTALLATION_ID: '0123456789abcdef0123456789abcdef',
    VM_AGENT_REQUIRED_VERSION: '0123456789abcdef0123456789abcdef01234567',
  } as unknown as Env;
  sqlite.exec(`INSERT INTO nodes (id,user_id,name,status,runtime,node_class,node_role,workload_role,
    runtime_incarnation_id,runtime_termination_confirmed_at,cloud_provider,vm_size,vm_location)
    VALUES ('node-1','owner','auth-test','creating','vm','managed','workspace','workspace',
      'initial','2026-12-27T00:00:00Z','hetzner','small','fsn1')`);
  mocks.provider.mockResolvedValue({
    provider: new HetznerProvider('fake-token', 'fsn1', 0, false, 0, 0),
    providerName: 'hetzner',
    credentialSource: 'user',
  });
});
afterEach(() => {
  sqlite.close();
  vi.unstubAllGlobals();
});

describe('durable Hetzner create auth rejection', () => {
  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
  ] as const)(
    'fails once and remains deletable without provider auth: %s',
    async (status, code) => {
      const fetchMock = reject(status, code);
      // Assert the real producer's parsed fields and message; each call gets a fresh body.
      await expect(
        new HetznerProvider('fake-token', 'fsn1', 0, false).createVM({
          name: 'fixture-control',
          size: 'small',
          location: 'fsn1',
          userData: '',
        })
      ).rejects.toMatchObject({
        statusCode: status,
        providerCode: code,
        message: `hetzner API error (${status}): token refused`,
      });
      fetchMock.mockClear();
      await provisionNode('node-1', env, undefined, { durableAllocation: allocation });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(allocation.markProviderCreateRequested).toHaveBeenCalledOnce();
      expect(row()).toMatchObject({ status: 'error', provider_instance_id: null });
      expect(row().runtime_termination_confirmed_at).toBeTruthy();
      expect(row().error_message).toMatch(/reconnect/i);
      // Strict owner deletion consumes the persisted proof without resolving a token or calling Hetzner.
      mocks.provider.mockRejectedValue(new Error('credential unavailable'));
      await expect(
        deleteNodeResourcesStrict('node-1', 'owner', env, { cleanupDns: false })
      ).resolves.toMatchObject({ providerVm: 'no-instance' });
      expect(fetchMock).toHaveBeenCalledOnce();
    }
  );

  it('control: the owner can still create with an accepted token', async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      return new Response(
        JSON.stringify({
          server: {
            id: 123,
            name: 'node-node-1',
            status: 'running',
            created: '2026-12-27T00:00:00Z',
            public_net: { ipv4: { ip: '203.0.113.1' } },
            server_type: { name: 'cx23', cores: 2, memory: 4, disk: 40 },
            labels: {},
          },
        }),
        { status: 201 }
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      provisionNode('node-1', env, undefined, { durableAllocation: allocation })
    ).resolves.toEqual({ allocationConfirmed: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(row()).toMatchObject({
      status: 'running',
      provider_instance_id: '123',
      runtime_termination_confirmed_at: null,
    });
  });

  it('control: another user cannot consume the owner absence proof', async () => {
    reject(401, 'unauthorized');
    await provisionNode('node-1', env, undefined, { durableAllocation: allocation });
    const proven = row();
    await expect(
      deleteNodeResourcesStrict('node-1', 'other-user', env, { cleanupDns: false })
    ).rejects.toThrow();
    expect(row()).toEqual(proven);
    await expect(
      deleteNodeResourcesStrict('node-1', 'owner', env, { cleanupDns: false })
    ).resolves.toMatchObject({ providerVm: 'no-instance' });
  });

  it.each([401, 403])(
    'control: recovery lookup HTTP %s never proves an earlier create absent',
    async (status) => {
      sqlite.exec(
        "UPDATE nodes SET runtime_incarnation_id='attempt', runtime_termination_confirmed_at=NULL"
      );
      const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
        expect(init?.method ?? 'GET').toBe('GET');
        return new Response(
          JSON.stringify({
            error: {
              code: status === 401 ? 'unauthorized' : 'forbidden',
              message: 'token refused',
            },
          }),
          { status }
        );
      });
      vi.stubGlobal('fetch', fetchMock);
      await expect(
        provisionNode('node-1', env, undefined, {
          durableAllocation: { ...allocation, providerCreateRequested: true },
        })
      ).rejects.toThrow(/unresolved/);
      expect(fetchMock).toHaveBeenCalled();
      expect(row()).toMatchObject({ status: 'creating', runtime_termination_confirmed_at: null });
    }
  );

  it('control: conflicting HTTP 403 invalid_input is not an authentication refusal', async () => {
    const fetchMock = reject(403, 'invalid_input');
    await expect(
      provisionNode('node-1', env, undefined, { durableAllocation: allocation })
    ).rejects.toThrow(/unresolved/);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(row()).toMatchObject({ status: 'creating', runtime_termination_confirmed_at: null });
  });

  it.each(['timeout', '5xx'])('control: %s create stays uncertain', async (mode) => {
    const fetchMock = vi.fn(async () => {
      if (mode === 'timeout') throw new Error('network timeout');
      return new Response(
        JSON.stringify({ error: { code: 'server_error', message: 'backend failure' } }),
        { status: 500 }
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      provisionNode('node-1', env, undefined, { durableAllocation: allocation })
    ).rejects.toThrow(/unresolved/);
    expect(fetchMock).toHaveBeenCalled();
    expect(row()).toMatchObject({ status: 'creating', runtime_termination_confirmed_at: null });
  });
});
