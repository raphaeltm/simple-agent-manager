import { HetznerProvider } from '@simple-agent-manager/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { runProviderOrphanReconciliation } from '../../../src/scheduled/provider-orphan-reconciliation';
import { updateAdminSettings } from '../../../src/services/admin-settings';
import { persistError } from '../../../src/services/observability';
import { createAdminSettingsEnv } from '../../helpers/admin-settings-env';

const state = vi.hoisted(() => ({ provider: null as unknown }));
vi.mock('@simple-agent-manager/providers', async (original) => ({
  ...(await original<typeof import('@simple-agent-manager/providers')>()),
  createProvider: () => state.provider,
}));
vi.mock('../../../src/services/platform-credentials', () => ({
  getPlatformCloudCredential: vi.fn(async () => ({
    provider: 'hetzner',
    credentialId: 'platform-fixture',
    decryptedToken: 'private-fixture-token',
  })),
}));
vi.mock('../../../src/scheduled/provider-orphan-credentials', () => ({
  listInventoryCredentials: vi.fn(async () => []),
  markInventoryCredentialAttempted: vi.fn(),
  resolveInventoryProvider: vi.fn(),
}));
vi.mock('../../../src/lib/secrets', () => ({ getCredentialEncryptionKey: () => 'key' }));
vi.mock('../../../src/services/observability', () => ({ persistError: vi.fn(async () => {}) }));
vi.mock('../../../src/lib/logger', async (original) => ({
  ...(await original<typeof import('../../../src/lib/logger')>()),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('drizzle-orm/d1', () => ({ drizzle: () => ({}) }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function env(): Env {
  return {
    ENVIRONMENT: 'staging',
    SAM_INSTALLATION_ID: '0123456789abcdef0123456789abcdef',
    KV: { get: vi.fn(async () => null), put: vi.fn(async () => {}) },
    DATABASE: {},
    OBSERVABILITY_DATABASE: {},
  } as unknown as Env;
}
function ownedInventoryFixture(testEnv: Env, claimsUnavailable = false) {
  const nodeId = '01kx84mcg1yn1tqvwr60b3g70a';
  testEnv.DATABASE = {
    prepare: () => ({
      bind: () => ({
        all: async () => {
          if (claimsUnavailable) throw new Error('private-fixture-token');
          return {
            success: true,
            results: [{ requested_id: nodeId, id: null, status: null, provider_instance_id: null }],
          };
        },
      }),
    }),
  } as never;
  return {
    id: 101,
    name: 'synthetic',
    created: '2026-01-01T00:00:00Z',
    status: 'running',
    labels: {
      managed: 'simple-agent-manager',
      env: 'staging',
      installation: testEnv.SAM_INSTALLATION_ID,
      node: nodeId,
    },
    public_net: { ipv4: { ip: '192.0.2.1' }, ipv6: null },
    server_type: { name: 'cx23' },
    datacenter: { location: { name: 'fsn1' } },
  };
}

const originalFetch = globalThis.fetch;
beforeEach(async () => {
  vi.clearAllMocks();
  state.provider = new HetznerProvider('private-fixture-token', 'fsn1');
  const { listInventoryCredentials } =
    await import('../../../src/scheduled/provider-orphan-credentials');
  vi.mocked(listInventoryCredentials).mockResolvedValue([]);
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
});

function diagnostics() {
  return vi.mocked(persistError).mock.calls.map((call) => call[1]);
}

describe('provider orphan failure recovery through real provider HTTP', () => {
  it('recovers a transient inventory 503 with one fresh read and persists the failed attempt', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () =>
        json({ error: { code: 'service_unavailable', message: 'synthetic outage' } }, 503)
      )
      .mockImplementation(async () => json({ servers: [] }));
    globalThis.fetch = fetchMock;
    const result = await runProviderOrphanReconciliation(env());
    expect(result.errors).toBe(0);
    expect(result.skipped).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(diagnostics()).toEqual([
      expect.objectContaining({
        context: expect.objectContaining({
          credentialSource: 'platform',
          credentialReference: 'platform_credentials:platform-fixture',
          provider: 'hetzner',
          operation: 'listVMs',
          statusCode: 503,
          attempt: 1,
          recoveryAction: 'retry-if-budget',
        }),
      }),
    ]);
    const signals = fetchMock.mock.calls.map(([, init]) => init.signal);
    expect(signals[0]).not.toBe(signals[1]);
  });

  it('keeps a genuine platform credential rejection as a sweep failure without retrying', async () => {
    const fetchMock = vi.fn(async () =>
      json({ error: { code: 'unauthorized', message: 'synthetic rejected credential' } }, 401)
    );
    globalThis.fetch = fetchMock;
    const result = await runProviderOrphanReconciliation(env());
    expect(result.errors).toBe(1);
    expect(result.accountErrors).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(diagnostics()[0]).toMatchObject({
      level: 'error',
      context: {
        provider: 'hetzner',
        operation: 'listVMs',
        statusCode: 401,
        recoveryAction: 'repair-platform-credential',
      },
    });
  });

  it('bounds a persistent 503 at two attempts, records both, and retries on the next tick', async () => {
    const fetchMock = vi.fn(async () =>
      json({ error: { code: 'service_unavailable', message: 'synthetic outage' } }, 503)
    );
    globalThis.fetch = fetchMock;
    const testEnv = env();
    expect((await runProviderOrphanReconciliation(testEnv)).errors).toBe(1);
    expect((await runProviderOrphanReconciliation(testEnv)).errors).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(diagnostics().map((d) => d.context?.attempt)).toEqual([1, 2, 1, 2]);
    expect(testEnv.KV.put).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(
      true
    );
  });

  it.each(['user', 'project'])(
    'isolates a %s credential rejection with a diagnosable account',
    async (source) => {
      const { listInventoryCredentials, resolveInventoryProvider } =
        await import('../../../src/scheduled/provider-orphan-credentials');
      vi.mocked(listInventoryCredentials).mockResolvedValue([
        {
          id: 'account-fixture',
          userId: 'owner-fixture',
          projectId: source === 'project' ? 'project-fixture' : null,
          provider: 'hetzner',
          encryptedToken: 'ciphertext',
          iv: 'iv',
          updatedAt: '2026-01-01',
        },
      ]);
      vi.mocked(resolveInventoryProvider).mockResolvedValue({
        provider: new HetznerProvider('account-token', 'fsn1'),
      } as never);
      globalThis.fetch = vi.fn(async (_input, init) =>
        new Headers(init?.headers).get('Authorization')?.includes('account-token')
          ? json(
              {
                error: {
                  code: 'unauthorized',
                  message: 'private-fixture-token should never be stored',
                },
              },
              401
            )
          : json({ servers: [] })
      );
      const result = await runProviderOrphanReconciliation(env());
      expect(result.errors).toBe(0);
      expect(result.accountErrors).toBe(1);
      expect(diagnostics()[0]).toMatchObject({
        level: 'warn',
        context: {
          credentialSource: source,
          credentialReference: 'credentials:account-fixture',
          provider: 'hetzner',
          operation: 'listVMs',
          statusCode: 401,
          recoveryAction: 'repair-account-credential',
        },
      });
      expect(JSON.stringify(diagnostics())).not.toMatch(
        /private-fixture-token|ciphertext|account-token/
      );
    }
  );

  it('does not retry after the remaining sweep budget is spent, even during persistence', async () => {
    vi.useFakeTimers();
    const testEnv = env();
    testEnv.NODE_STOPPED_HANDOFF_SWEEP_BUDGET_MS = '100';
    testEnv.NODE_STOPPED_HANDOFF_REQUEST_TIMEOUT_MS = '20';
    globalThis.fetch = vi.fn(async () =>
      json({ error: { code: 'service_unavailable', message: 'synthetic outage' } }, 503)
    );
    vi.mocked(persistError).mockImplementationOnce(async () => {
      vi.advanceTimersByTime(100);
    });
    expect((await runProviderOrphanReconciliation(testEnv)).errors).toBe(1);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(diagnostics()[0]?.context?.recoveryAction).toBe('retry-if-budget');
  });

  it('defers throttling to the next tick without immediately replaying the request', async () => {
    globalThis.fetch = vi.fn(async () =>
      json({ error: { code: 'rate_limit_exceeded', message: 'synthetic throttle' } }, 429)
    );
    expect((await runProviderOrphanReconciliation(env())).errors).toBe(1);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(diagnostics()[0]?.context).toMatchObject({
      statusCode: 429,
      recoveryAction: 'retry-next-tick',
    });
  });

  it('records a timeout and retries with a fresh request signal', async () => {
    globalThis.fetch = vi
      .fn()
      .mockImplementationOnce(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
          })
      )
      .mockImplementation(async () => json({ servers: [] }));
    const testEnv = env();
    testEnv.NODE_STOPPED_HANDOFF_REQUEST_TIMEOUT_MS = '20';
    expect((await runProviderOrphanReconciliation(testEnv)).errors).toBe(0);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(diagnostics()[0]?.context).toMatchObject({
      failureCategory: 'transient',
      recoveryAction: 'retry-if-budget',
    });
  });

  it('does not let failure persistence abort recovery or leak raw error content', async () => {
    globalThis.fetch = vi
      .fn()
      .mockImplementationOnce(async () =>
        json({ error: { code: 'service_unavailable', message: 'private-fixture-token' } }, 503)
      )
      .mockImplementation(async () => json({ servers: [] }));
    vi.mocked(persistError).mockRejectedValueOnce(new Error('private-fixture-token'));
    expect((await runProviderOrphanReconciliation(env())).errors).toBe(0);
    const { log } = await import('../../../src/lib/logger');
    expect(log.error).toHaveBeenCalledWith(
      'provider_orphan.failure_persistence_failed',
      expect.objectContaining({ operation: 'listVMs' })
    );
    expect(
      JSON.stringify([
        diagnostics(),
        vi.mocked(log.error).mock.calls,
        vi.mocked(log.warn).mock.calls,
      ])
    ).not.toContain('private-fixture-token');
  });

  it('does not postpone a failed platform inventory because another account succeeded', async () => {
    const { listInventoryCredentials, resolveInventoryProvider } =
      await import('../../../src/scheduled/provider-orphan-credentials');
    vi.mocked(listInventoryCredentials).mockResolvedValue([
      { id: 'good', userId: 'owner', projectId: null, provider: 'hetzner' },
    ] as never);
    vi.mocked(resolveInventoryProvider).mockResolvedValue({
      provider: new HetznerProvider('account-token', 'fsn1'),
    } as never);
    globalThis.fetch = vi.fn(async (_input, init) =>
      new Headers(init?.headers).get('Authorization')?.includes('account-token')
        ? json({ servers: [] })
        : json({ error: { code: 'service_unavailable', message: 'synthetic outage' } }, 503)
    );
    const testEnv = env();
    const first = await runProviderOrphanReconciliation(testEnv);
    expect(first).toMatchObject({ errors: 1, accountErrors: 0 });
    expect(testEnv.KV.put).not.toHaveBeenCalled();
    await runProviderOrphanReconciliation(testEnv);
    expect(globalThis.fetch).toHaveBeenCalledTimes(6);
  });

  it.each(['listCredentials', 'readLastRun'])(
    'records the shared-infrastructure operation %s',
    async (operation) => {
      const testEnv = env();
      globalThis.fetch = vi.fn(async () => json({ servers: [] }));
      if (operation === 'readLastRun')
        vi.mocked(testEnv.KV.get).mockRejectedValueOnce(new Error('private-fixture-token'));
      else {
        const { listInventoryCredentials } =
          await import('../../../src/scheduled/provider-orphan-credentials');
        vi.mocked(listInventoryCredentials).mockRejectedValueOnce(
          new Error('private-fixture-token')
        );
      }
      expect((await runProviderOrphanReconciliation(testEnv)).errors).toBe(1);
      expect(diagnostics()[0]).toMatchObject({
        level: 'error',
        context: { operation, recoveryAction: 'inspect-infrastructure' },
      });
      expect(JSON.stringify(diagnostics())).not.toContain('private-fixture-token');
    }
  );

  it.each(['getVM', 'deleteVM', 'loadClaims'])(
    'persists %s failure without bypassing the delete proof',
    async (operation) => {
      const testEnv = env();
      const owned = ownedInventoryFixture(testEnv, operation === 'loadClaims');
      const fetchMock = vi.fn(async (input, init) => {
        const method = init?.method ?? 'GET';
        if (
          method === 'DELETE' ||
          (operation === 'getVM' && new URL(String(input)).pathname.endsWith('/101'))
        )
          return json({ error: { code: 'unauthorized', message: 'private-fixture-token' } }, 401);
        if (new URL(String(input)).pathname.endsWith('/101')) return json({ server: owned });
        return json({ servers: [owned] });
      });
      globalThis.fetch = fetchMock;
      const result = await runProviderOrphanReconciliation(testEnv);
      expect(result.errors).toBe(1);
      expect(result.destroyed).toBe(0);
      expect(diagnostics()[0]?.context).toMatchObject({
        provider: 'hetzner',
        operation,
        credentialReference: 'platform_credentials:platform-fixture',
        recoveryAction:
          operation === 'loadClaims' ? 'inspect-infrastructure' : 'repair-platform-credential',
      });
      if (operation !== 'deleteVM')
        expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'DELETE')).toBe(true);
      expect(JSON.stringify(diagnostics())).not.toContain('private-fixture-token');
    }
  );

  it('can disable immediate inventory replay through configuration', async () => {
    globalThis.fetch = vi.fn(async () =>
      json({ error: { code: 'service_unavailable', message: 'synthetic outage' } }, 503)
    );
    const testEnv = env();
    // Keep the real settings database instead of the generic sweep stub.
    const settings = createAdminSettingsEnv();
    testEnv.DATABASE = settings.env.DATABASE;
    try {
      await updateAdminSettings(testEnv, {
        actorUserId: 'admin',
        changes: [{ name: 'operations.providerOrphanListMaxAttempts', value: 1 }],
      });
      expect((await runProviderOrphanReconciliation(testEnv)).errors).toBe(1);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(diagnostics()[0]?.context?.recoveryAction).toBe('retry-next-tick');
      await updateAdminSettings(testEnv, {
        actorUserId: 'admin',
        changes: [{ name: 'operations.providerOrphanListMaxAttempts', value: null }],
      });
      vi.mocked(globalThis.fetch).mockClear();
      expect((await runProviderOrphanReconciliation(testEnv)).errors).toBe(1);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    } finally {
      settings.sqlite.close();
    }
  });

  it.each(['resolveCredential', 'advanceCredentialCursor', 'writeLastRun'])(
    'records the %s diagnostic contract',
    async (operation) => {
      const testEnv = env();
      const {
        listInventoryCredentials,
        resolveInventoryProvider,
        markInventoryCredentialAttempted,
      } = await import('../../../src/scheduled/provider-orphan-credentials');
      globalThis.fetch = vi.fn(async () => json({ servers: [] }));
      if (operation === 'writeLastRun')
        vi.mocked(testEnv.KV.put).mockRejectedValueOnce(new Error('private-fixture-token'));
      else {
        vi.mocked(listInventoryCredentials).mockResolvedValue([
          { id: 'account-fixture', userId: 'owner-fixture', projectId: null, provider: 'hetzner' },
        ] as never);
        if (operation === 'resolveCredential')
          vi.mocked(resolveInventoryProvider).mockRejectedValueOnce(
            new Error('private-fixture-token')
          );
        else {
          vi.mocked(resolveInventoryProvider).mockResolvedValueOnce({
            provider: new HetznerProvider('account-token', 'fsn1'),
          } as never);
          vi.mocked(markInventoryCredentialAttempted).mockRejectedValueOnce(
            new Error('private-fixture-token')
          );
        }
      }
      const result = await runProviderOrphanReconciliation(testEnv);
      expect(result.accountErrors).toBe(operation === 'resolveCredential' ? 1 : 0);
      expect(result.errors).toBe(operation === 'advanceCredentialCursor' ? 1 : 0);
      expect(diagnostics()[0]?.context).toMatchObject({
        operation,
        recoveryAction:
          operation === 'resolveCredential'
            ? 'inspect-account-operation'
            : 'inspect-infrastructure',
      });
      expect(JSON.stringify(diagnostics())).not.toContain('private-fixture-token');
    }
  );

  it('reclaims only the proven owned orphan after a transient list failure', async () => {
    const testEnv = env();
    const owned = ownedInventoryFixture(testEnv);
    let listingAttempts = 0;
    const fetchMock = vi.fn(async (input, init) => {
      if (init?.method === 'DELETE') return json({ action: { status: 'success' } });
      if (new URL(String(input)).pathname.endsWith('/101')) return json({ server: owned });
      if (++listingAttempts === 1)
        return json({ error: { code: 'service_unavailable', message: 'synthetic outage' } }, 503);
      return json({
        servers: [
          owned,
          { ...owned, id: 102, labels: { ...owned.labels, installation: 'f'.repeat(32) } },
        ],
      });
    });
    globalThis.fetch = fetchMock;
    expect(await runProviderOrphanReconciliation(testEnv)).toMatchObject({
      errors: 0,
      destroyed: 1,
      skippedForeignInstallation: 1,
    });
    expect(
      fetchMock.mock.calls
        .filter(([, init]) => init?.method === 'DELETE')
        .map(([input]) => new URL(String(input)).pathname)
    ).toEqual(['/v1/servers/101']);
    expect(listingAttempts).toBe(2);
    expect(diagnostics()[0]?.context?.operation).toBe('listVMs');
  });

  it('pins real provider error status, code and message fidelity', async () => {
    globalThis.fetch = vi.fn(async () =>
      json({ error: { code: 'service_unavailable', message: 'synthetic outage' } }, 503)
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect((state.provider as HetznerProvider).listVMs()).rejects.toMatchObject({
        statusCode: 503,
        providerCode: 'service_unavailable',
        message: 'hetzner API error (503): synthetic outage',
      });
    }
  });
});
