/** Real SQLite, cleanup entry, credential resolution and GCP adapter; fake only token/HTTP. */
import { readFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as observabilitySchema from '../../../src/db/observability-schema';
import * as schema from '../../../src/db/schema';
import { runNodeCleanupSweep } from '../../../src/scheduled/node-cleanup';
import { encrypt } from '../../../src/services/encryption';
import { createNodeProviderVm } from '../../../src/services/node-provider-create-attempt';
import { fingerprintEncryptedProviderCredential } from '../../../src/services/provider-credential-exact';
import { deleteNodeResourcesStrict } from '../../../src/services/strict-node-deletion';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';
import { handoffFixture } from './node-cleanup-handoff-fixture';

vi.mock('../../../src/services/gcp-sts', () => ({
  getGcpAccessToken: async () => 'gcp-test-token',
}));
const NOW = new Date('2026-09-08T12:00:00Z');
const INSTALLATION = '0123456789abcdef0123456789abcdef';
const databases: Database.Database[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  databases.splice(0).forEach((db) => db.close());
});

type Mode =
  | 'present'
  | 'absent'
  | 'error'
  | 'malformed'
  | 'foreign'
  | 'wrong-zone'
  | 'wrong-name'
  | 'changed'
  | 'boundary-change'
  | 'html404'
  | 'empty404'
  | 'conflicting404'
  | 'late-html404'
  | 'final-html404'
  | 'delete-html404';
async function setup(
  mode: Mode = 'present',
  onRead?: (f: Awaited<ReturnType<typeof handoffFixture>>, count: number) => void
) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const f = await handoffFixture();
  const obs = new Database(':memory:');
  databases.push(obs);
  createAllSchemaTables(obs, observabilitySchema);
  f.env.OBSERVABILITY_DATABASE = createSqliteD1(obs);
  const sealed = await encrypt(
    JSON.stringify({
      version: 1,
      provider: 'gcp',
      authType: 'workload-identity',
      gcpProjectId: 'test-project',
      gcpProjectNumber: '123',
      serviceAccountEmail: 'sam@test-project.iam.gserviceaccount.com',
      wifPoolId: 'pool',
      wifProviderId: 'provider',
      defaultZone: 'us-central1-a',
    }),
    f.env.ENCRYPTION_KEY!
  );
  f.sqlite
    .prepare("UPDATE credentials SET provider='gcp', encrypted_token=?, iv=? WHERE id='cloud'")
    .run(sealed.ciphertext, sealed.iv);
  f.sqlite
    .prepare(
      `UPDATE nodes SET status='destroying', provider_instance_id=NULL,
    runtime_incarnation_id='incarnation-host', cloud_provider='gcp', vm_location='us-central1-a',
    provider_instance_type='e2-medium', placement_credential_fingerprint=?, runtime_termination_confirmed_at=NULL,
    cleanup_backoff_until=NULL WHERE id='host'`
    )
    .run(await fingerprintEncryptedProviderCredential(sealed.ciphertext, sealed.iv));
  f.sqlite.exec('DELETE FROM session_snapshots; DELETE FROM workspaces;');
  f.sqlite.exec("UPDATE tasks SET status='failed', auto_provisioned_node_id=NULL");
  const labels = {
    managed: 'simple-agent-manager',
    node: 'host',
    role: 'workspace',
    env: 'staging',
    installation: mode === 'foreign' ? 'fedcba9876543210fedcba9876543210' : INSTALLATION,
    incarnation: 'incarnation-host',
  };
  let exists = mode !== 'absent';
  let deletes = 0;
  let reads = 0;
  let deletionStatus = 'DONE';
  const paths: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      paths.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      if (url.hostname !== 'compute.googleapis.com') throw new Error('Unexpected non-GCP HTTP');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer gcp-test-token');
      if (url.pathname.endsWith('/operations'))
        return Response.json({
          items: deletes
            ? [
                {
                  name: 'delete-op',
                  status: deletionStatus,
                  operationType: 'delete',
                  targetId: '777',
                  ...(deletionStatus === 'FAILED'
                    ? {
                        status: 'DONE',
                        error: { errors: [{ code: 'FAILED', message: 'delete failed' }] },
                      }
                    : {}),
                },
              ]
            : [],
        });
      if (url.pathname.includes('/instances/')) {
        if (init?.method === 'DELETE') {
          if (mode === 'delete-html404')
            return new Response('<html>proxy not found</html>', { status: 404 });
          expect(
            f.sqlite.prepare("SELECT provider_instance_id FROM nodes WHERE id='host'").get()
          ).toEqual({ provider_instance_id: '777' });
          deletes++;
          if (deletionStatus === 'DONE') exists = false;
          return Response.json({ name: 'delete-op', status: 'PENDING' });
        }
        reads++;
        onRead?.(f, reads);
        if (
          mode === 'html404' ||
          (mode === 'late-html404' && reads >= 3) ||
          (mode === 'final-html404' && reads >= 4)
        )
          return new Response('<html>proxy not found</html>', { status: 404 });
        if (mode === 'empty404') return Response.json({}, { status: 404 });
        if (mode === 'conflicting404')
          return Response.json(
            { error: { code: 404, status: 'PERMISSION_DENIED', message: 'denied' } },
            { status: 404 }
          );
        if (mode === 'error')
          return Response.json(
            { error: { code: 403, message: 'permission denied' } },
            { status: 403 }
          );
        if (mode === 'malformed') return Response.json({});
        if (!exists)
          return Response.json(
            { error: { code: 404, status: 'NOT_FOUND', message: 'not found' } },
            { status: 404 }
          );
        return Response.json({
          id: '777',
          name: mode === 'wrong-name' ? 'node-other' : 'node-host',
          zone: `zones/${mode === 'wrong-zone' ? 'europe-west1-b' : 'us-central1-a'}`,
          machineType: 'zones/us-central1-a/machineTypes/e2-medium',
          status: 'RUNNING',
          creationTimestamp: '2026-09-08T10:01:00Z',
          networkInterfaces: [],
          labels:
            (mode === 'changed' && reads > 1) || (mode === 'boundary-change' && reads >= 4)
              ? { ...labels, incarnation: 'other' }
              : labels,
        });
      }
      throw new Error(`Unexpected GCP request ${url.pathname}`);
    })
  );
  const row = () =>
    f.sqlite
      .prepare(
        "SELECT status,provider_instance_id,runtime_termination_confirmed_at,cleanup_backoff_until FROM nodes WHERE id='host'"
      )
      .get() as {
      status: string;
      provider_instance_id: string | null;
      runtime_termination_confirmed_at: string | null;
      cleanup_backoff_until: string | null;
    };
  return {
    ...f,
    row,
    paths,
    setDeletionStatus: (status: string) => {
      deletionStatus = status;
    },
    get deletes() {
      return deletes;
    },
    get exists() {
      return exists;
    },
  };
}

describe('GCP providerless cleanup through real SQL and scheduled entry', () => {
  it('records the recovered ID, sends guarded deletion, then retires on the provider receipt', async () => {
    const f = await setup();
    await runNodeCleanupSweep(f.env);
    expect(f.row()).toMatchObject({
      status: 'destroying',
      provider_instance_id: '777',
      runtime_termination_confirmed_at: null,
    });
    expect(f.deletes).toBe(1);
    expect(f.exists).toBe(false);
    expect(
      f.sqlite
        .prepare(
          "SELECT reason FROM node_lifecycle_decisions WHERE node_id='host' AND reason='destroying_vm_found_running'"
        )
        .all()
    ).toHaveLength(1);
    vi.setSystemTime(new Date(NOW.getTime() + 5 * 60_000));
    await runNodeCleanupSweep(f.env);
    expect(f.row()).toMatchObject({ status: 'deleted', provider_instance_id: '777' });
    expect(f.row().runtime_termination_confirmed_at).toBeTruthy();
    expect(f.deletes).toBe(1);
    expect(f.paths.some((p) => p.includes('/aggregated/'))).toBe(false);
  });
  it('retires after exact-name not-found, without sending a delete', async () => {
    const f = await setup('absent');
    await runNodeCleanupSweep(f.env);
    expect(f.row().status).toBe('deleted');
    expect(f.row().runtime_termination_confirmed_at).toBeTruthy();
    expect(f.deletes).toBe(0);
    expect(f.paths).toEqual([
      'GET /compute/v1/projects/test-project/zones/us-central1-a/instances/node-host',
    ]);
  });
  it.each<Mode>([
    'error',
    'malformed',
    'foreign',
    'wrong-zone',
    'wrong-name',
    'changed',
    'html404',
    'empty404',
    'conflicting404',
  ])('fails closed for %s and respects failure backoff on a second tick', async (mode) => {
    const f = await setup(mode);
    await runNodeCleanupSweep(f.env);
    expect(f.row()).toMatchObject({
      status: 'destroying',
      provider_instance_id: null,
      runtime_termination_confirmed_at: null,
    });
    expect(f.row().cleanup_backoff_until).toBeTruthy();
    expect(f.deletes).toBe(0);
    const count = f.paths.length;
    await runNodeCleanupSweep(f.env);
    expect(f.paths).toHaveLength(count);
  });
});

describe('GCP recovery fencing controls', () => {
  it.each([
    'runtime_incarnation_id',
    'provider_instance_id',
    'provider_create_started_at',
    'provider_create_settled_at',
  ])(
    'refuses a concurrent %s change during the provider read, for presence and absence',
    async (column) => {
      for (const mode of ['present', 'absent'] as const) {
        const f = await setup(mode, (f, count) => {
          if (count === 1)
            f.sqlite.prepare(`UPDATE nodes SET ${column}='replacement' WHERE id='host'`).run();
        });
        await runNodeCleanupSweep(f.env);
        expect(f.row().runtime_termination_confirmed_at).toBeNull();
        expect(f.deletes).toBe(0);
      }
    }
  );
  it('does not retire an old node while the real create boundary is suspended', async () => {
    const f = await setup('absent');
    f.sqlite.exec("UPDATE nodes SET status='creating' WHERE id='host'");
    const node = (await f.db.select().from(schema.nodes))[0]!;
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    const provider = {
      createVM: async () => {
        entered();
        await barrier;
        throw new Error('lost response');
      },
    };
    const creating = createNodeProviderVm(
      f.db,
      node,
      node.runtimeIncarnationId!,
      provider as never,
      { name: 'node-host', userData: '' }
    ).catch(() => undefined);
    await started;
    f.sqlite.exec("UPDATE nodes SET status='destroying' WHERE id='host'");
    await runNodeCleanupSweep(f.env);
    expect(f.row().status).toBe('destroying');
    expect(f.row().runtime_termination_confirmed_at).toBeNull();
    release();
    await creating;
    // Settlement alone is not finality: the create's own recovery window still applies.
    f.sqlite.exec("UPDATE nodes SET cleanup_backoff_until=NULL WHERE id='host'");
    await runNodeCleanupSweep(f.env);
    expect(f.row().runtime_termination_confirmed_at).toBeNull();
  });
  it.each(['PENDING', 'FAILED'])(
    'does not confirm a %s provider deletion receipt',
    async (state) => {
      const f = await setup();
      f.setDeletionStatus(state);
      await runNodeCleanupSweep(f.env);
      expect(f.exists).toBe(true);
      expect(f.deletes).toBe(1);
      vi.setSystemTime(new Date(NOW.getTime() + 5 * 60_000));
      await runNodeCleanupSweep(f.env);
      expect(f.row().status).toBe('destroying');
      expect(f.row().runtime_termination_confirmed_at).toBeNull();
    }
  );
  it.each(['late-html404', 'final-html404', 'delete-html404'] as const)(
    'keeps adopted identity unresolved after %s at either deletion boundary',
    async (failure) => {
      for (const boundary of ['request', 'wait'] as const) {
        const f = await setup(failure);
        if (boundary === 'request') await runNodeCleanupSweep(f.env);
        else
          await expect(
            deleteNodeResourcesStrict('host', 'user-1', f.env, { providerDeletion: 'wait' })
          ).rejects.toThrow();
        expect(f.row().provider_instance_id).toBe('777');
        expect(f.row().status).toBe('destroying');
        expect(f.row().runtime_termination_confirmed_at).toBeNull();
        expect(f.deletes).toBe(0);
        expect(f.exists).toBe(true);
      }
    }
  );
  it.each(['request', 'wait'] as const)(
    'checks ownership at the final %s delete boundary after adoption',
    async (mode) => {
      const f = await setup('boundary-change');
      if (mode === 'request') await runNodeCleanupSweep(f.env);
      else
        await expect(
          deleteNodeResourcesStrict('host', 'user-1', f.env, { providerDeletion: 'wait' })
        ).rejects.toThrow(/expected.*label/);
      expect(f.row().provider_instance_id).toBe('777');
      expect(f.row().runtime_termination_confirmed_at).toBeNull();
      expect(f.deletes).toBe(0);
      expect(f.exists).toBe(true);
    }
  );
});

describe('persisted create attempt compatibility and convergence', () => {
  it('applies the additive migration to a legacy row without inventing create evidence', () => {
    const db = new Database(':memory:');
    databases.push(db);
    db.exec("CREATE TABLE nodes(id TEXT PRIMARY KEY); INSERT INTO nodes VALUES('legacy');");
    db.exec(
      readFileSync(
        new URL(
          '../../../src/db/migrations/0271_node_provider_create_attempt.sql',
          import.meta.url
        ),
        'utf8'
      )
    );
    expect(db.prepare('SELECT * FROM nodes').get()).toEqual({
      id: 'legacy',
      provider_create_started_at: null,
      provider_create_settled_at: null,
    });
  });
  it('retires settled absent attempts after their own recovery window', async () => {
    const f = await setup('absent');
    f.sqlite
      .prepare(
        "UPDATE nodes SET provider_create_started_at=?,provider_create_settled_at=? WHERE id='host'"
      )
      .run(NOW.toISOString(), NOW.toISOString());
    await runNodeCleanupSweep(f.env);
    expect(f.row().runtime_termination_confirmed_at).toBeNull();
    vi.setSystemTime(new Date(NOW.getTime() + 2 * 60 * 60_000));
    await runNodeCleanupSweep(f.env);
    expect(f.row().status).toBe('deleted');
    expect(f.row().runtime_termination_confirmed_at).toBeTruthy();
  });
  it('keeps a crashed unsettled attempt unresolved even after days', async () => {
    const f = await setup('absent');
    f.sqlite.exec(
      "UPDATE nodes SET provider_create_started_at='2026-09-08T10:00:00Z' WHERE id='host'"
    );
    await runNodeCleanupSweep(f.env);
    vi.setSystemTime(new Date(NOW.getTime() + 2 * 24 * 60 * 60_000));
    await runNodeCleanupSweep(f.env);
    expect(f.row().runtime_termination_confirmed_at).toBeNull();
    expect(f.deletes).toBe(0);
  });
  it('refuses a new create after a destroy claim, before contacting the provider', async () => {
    const f = await setup();
    const node = (await f.db.select().from(schema.nodes))[0]!;
    const provider = { createVM: vi.fn() };
    await expect(
      createNodeProviderVm(f.db, node, node.runtimeIncarnationId!, provider as never, {
        name: 'node-host',
        userData: '',
      })
    ).rejects.toThrow(/fence/);
    expect(provider.createVM).not.toHaveBeenCalled();
  });
  it('preserves a returned VM identity if settlement persistence fails', async () => {
    const f = await setup();
    f.sqlite.exec("UPDATE nodes SET status='creating' WHERE id='host'");
    const node = (await f.db.select().from(schema.nodes))[0]!;
    const prepare = f.env.DATABASE.prepare.bind(f.env.DATABASE);
    vi.spyOn(f.env.DATABASE, 'prepare').mockImplementation((query: string) => {
      if (
        query.startsWith('update') &&
        query.includes('"provider_create_settled_at" = ?') &&
        !query.includes('"provider_create_started_at" = ?,')
      )
        throw new Error('D1 settlement write failed');
      return prepare(query);
    });
    const vm = { id: '777' };
    await expect(
      createNodeProviderVm(
        f.db,
        node,
        node.runtimeIncarnationId!,
        { createVM: async () => vm } as never,
        { name: 'node-host', userData: '' }
      )
    ).resolves.toBe(vm);
    expect(
      f.sqlite.prepare("SELECT provider_create_settled_at FROM nodes WHERE id='host'").get()
    ).toEqual({ provider_create_settled_at: null });
  });
});
