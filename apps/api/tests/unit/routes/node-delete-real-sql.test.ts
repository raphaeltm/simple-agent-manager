import { readFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { AppError } from '../../../src/middleware/error';
import {
  applySqliteMigration,
  createAllSchemaTables,
  createSqliteD1,
} from '../../helpers/sqlite-d1';

const mocks = vi.hoisted(() => ({
  requireNodeOwnership: vi.fn(),
  deleteNodeResources: vi.fn(),
  finalizeDeletion: vi.fn(),
}));

vi.mock('../../../src/middleware/auth', () => ({
  requireAuth: () => vi.fn((_c: unknown, next: () => Promise<void>) => next()),
  requireApproved: () => vi.fn((_c: unknown, next: () => Promise<void>) => next()),
  getUserId: () => 'user-1',
}));

vi.mock('../../../src/middleware/node-auth', () => ({
  requireNodeOwnership: (...args: unknown[]) => mocks.requireNodeOwnership(...args),
}));

vi.mock('../../../src/services/nodes', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/services/nodes')>();
  return {
    ...original,
    deleteNodeResources: (...args: unknown[]) => mocks.deleteNodeResources(...args),
  };
});

vi.mock('../../../src/services/node-lifecycle', () => ({
  finalizeDeletion: (...args: unknown[]) => mocks.finalizeDeletion(...args),
}));

import { drizzle } from 'drizzle-orm/d1';

import { nodesRoutes } from '../../../src/routes/nodes';
import { deleteOwnedNode } from '../../../src/routes/nodes/delete';
import { readTunnelHistory } from '../../../src/services/node-transport-default';
import { assertReplacementDeletionConfirmed } from '../../../src/services/replacement-deletion-fence';
import { cleanupWorkspaceForDeletion } from '../../../src/services/workspace-cleanup';

const TERMINATION_PROOF_AT = '2026-09-04T09:00:00.000Z';
const ORIGINAL_INCARNATION = 'runtime-node-1';

describe('DELETE /api/nodes/:id managed-node proof predicates — real SQL vertical slice', () => {
  let sqlite: Database.Database;
  let env: Env;
  let app: Hono<{ Bindings: Env }>;

  function seedNode(runtimeIncarnationId = ORIGINAL_INCARNATION): void {
    sqlite
      .prepare(
        `INSERT INTO nodes (
           id, user_id, name, status, node_role, node_class,
           runtime_termination_confirmed_at, runtime_incarnation_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'node-1',
        'user-1',
        'Managed node',
        'deleted',
        'workspace',
        'managed',
        TERMINATION_PROOF_AT,
        runtimeIncarnationId
      );
  }

  function seedWorkspace(id: string, proofAt: string | null, userId = 'user-1'): void {
    sqlite
      .prepare(
        `INSERT INTO workspaces (
           id, node_id, user_id, name, repository, branch, status,
           vm_size, vm_location, runtime_deletion_confirmed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        'node-1',
        userId,
        id,
        'example/repository',
        'main',
        'stopping',
        'small',
        'nbg1',
        proofAt
      );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    // This route now relies on the shipped audit uniqueness constraint.
    sqlite.exec('DROP TABLE node_health_events');
    applySqliteMigration(
      sqlite,
      new URL('../../../src/db/migrations/0172_node_health_events.sql', import.meta.url)
    );
    env = { DATABASE: createSqliteD1(sqlite) } as Env;

    mocks.requireNodeOwnership.mockResolvedValue({
      id: 'node-1',
      userId: 'user-1',
      status: 'deleted',
      healthStatus: 'unhealthy',
      createdAt: '2026-09-04T08:00:00.000Z',
      lastHeartbeatAt: null,
      nodeRole: 'workspace',
      nodeClass: 'managed',
      runtimeIncarnationId: ORIGINAL_INCARNATION,
    });
    mocks.deleteNodeResources.mockResolvedValue({
      nodeFound: true,
      runtimeTerminationConfirmed: true,
      runtimeTerminationConfirmedAt: TERMINATION_PROOF_AT,
      runtimeIncarnationId: ORIGINAL_INCARNATION,
      providerVmDeleted: true,
      providerVmDeleteSkippedReason: null,
      backendDnsDeleted: true,
      errors: [],
    });
    mocks.finalizeDeletion.mockResolvedValue(undefined);

    app = new Hono<{ Bindings: Env }>();
    app.onError((err, c) =>
      err instanceof AppError
        ? c.json(err.toJSON(), err.statusCode as never)
        : c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500)
    );
    app.route('/api/nodes', nodesRoutes);
  });

  afterEach(() => sqlite.close());

  it.each(['DELETE', 'POST'])(
    'rejects owner/manual %s before provider teardown or attestation when a builder is reserved',
    async (method) => {
      seedNode();
      sqlite.exec(`INSERT INTO deployment_publish_jobs
      (id,node_id,executor,context_shadow,executor_instance_id,status)
      VALUES ('job','node-1','cloudflare',0,'job','succeeded')`);
      const response = await app.request(
        `/api/nodes/node-1${method === 'POST' ? '/manual-deletion' : ''}`,
        {
          method,
          ...(method === 'POST'
            ? {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ confirmed: true }),
              }
            : {}),
        },
        env
      );
      expect(response.status).toBe(409);
      expect(mocks.deleteNodeResources).not.toHaveBeenCalled();
      expect(mocks.finalizeDeletion).not.toHaveBeenCalled();
      expect(sqlite.prepare('SELECT runtime_termination_attested_at FROM nodes').get()).toEqual({
        runtime_termination_attested_at: null,
      });
      expect(sqlite.prepare('SELECT id FROM deployment_publish_jobs').get()).toEqual({ id: 'job' });
    }
  );

  it('the shared Operations delete_node entry point rejects before provider teardown', async () => {
    seedNode();
    sqlite.exec(`INSERT INTO deployment_publish_jobs
      (id,node_id,executor,context_shadow,executor_instance_id,status)
      VALUES ('job','node-1','cloudflare',0,'job','building')`);
    await expect(
      deleteOwnedNode(
        env,
        drizzle(env.DATABASE, { schema }),
        await mocks.requireNodeOwnership(),
        'user-1'
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(mocks.deleteNodeResources).not.toHaveBeenCalled();
    expect(mocks.finalizeDeletion).not.toHaveBeenCalled();
  });

  it('deletes only workspaces carrying the matching proof and the exact node incarnation', async () => {
    seedNode();
    seedWorkspace('workspace-confirmed', TERMINATION_PROOF_AT);
    seedWorkspace('workspace-unconfirmed', null);
    seedWorkspace('workspace-stale-proof', '2026-09-04T08:59:59.000Z');
    seedWorkspace('workspace-other-user', TERMINATION_PROOF_AT, 'user-2');

    const response = await app.request('/api/nodes/node-1', { method: 'DELETE' }, env);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
    expect(sqlite.prepare('SELECT id FROM workspaces ORDER BY id').all()).toEqual([
      { id: 'workspace-other-user' },
      { id: 'workspace-stale-proof' },
      { id: 'workspace-unconfirmed' },
    ]);
    expect(sqlite.prepare('SELECT id FROM nodes WHERE id = ?').get('node-1')).toBeUndefined();
    expect(mocks.finalizeDeletion).toHaveBeenCalledWith(env, 'node-1', 'user-1');
  });

  it("keeps the node's Cloudflare tunnel journal, so the installation's tunnel history survives the owner's Delete", async () => {
    // readTunnelHistory (services/node-transport-default.ts) decides whether a token that
    // cannot create tunnels may fall back to public IPs. It reads this journal because the
    // owner's Delete removes the node row itself; this pins that the journal row stays.
    seedNode();
    sqlite
      .prepare(
        `INSERT INTO node_cloudflare_tunnels (
           id, node_id, user_id, runtime_incarnation_id, account_id, zone_id,
           tunnel_name, tunnel_id, hostname, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'journal-1',
        'node-1',
        'user-1',
        ORIGINAL_INCARNATION,
        'account',
        'zone',
        'sam-node-1',
        'tunnel-1',
        'node-1.example.test',
        'cleaned',
        TERMINATION_PROOF_AT,
        TERMINATION_PROOF_AT
      );
    expect(await readTunnelHistory(env, 'node-2')).toBe('created');

    const response = await app.request('/api/nodes/node-1', { method: 'DELETE' }, env);

    expect(response.status).toBe(200);
    expect(sqlite.prepare('SELECT id FROM nodes WHERE id = ?').get('node-1')).toBeUndefined();
    expect(
      sqlite.prepare('SELECT tunnel_id FROM node_cloudflare_tunnels WHERE id = ?').get('journal-1')
    ).toEqual({ tunnel_id: 'tunnel-1' });
    expect(await readTunnelHistory(env, 'node-2')).toBe('created');
  });

  it('returns 409 and refuses lifecycle finalization when the node incarnation changes', async () => {
    seedNode('runtime-node-2');
    seedWorkspace('workspace-confirmed', TERMINATION_PROOF_AT);

    const response = await app.request('/api/nodes/node-1', { method: 'DELETE' }, env);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      message: 'Node incarnation changed before deletion audit',
    });
    expect(
      sqlite.prepare('SELECT runtime_incarnation_id FROM nodes WHERE id = ?').get('node-1')
    ).toEqual({ runtime_incarnation_id: 'runtime-node-2' });
    expect(mocks.finalizeDeletion).not.toHaveBeenCalled();
  });

  describe('removing a machine its owner added', () => {
    const machine = (id: string) => ({
      id,
      userId: 'user-1',
      status: 'running',
      healthStatus: 'healthy',
      createdAt: '2026-09-04T08:00:00.000Z',
      lastHeartbeatAt: null,
      nodeRole: 'workspace',
      nodeClass: 'user-owned',
      capacityPoolId: 'pool-1',
    });
    const remove = async (id: string) => {
      mocks.requireNodeOwnership.mockResolvedValue(machine(id));
      const response = await app.request(`/api/nodes/${id}`, { method: 'DELETE' }, env);
      expect(response.status).toBe(200);
    };
    const left = (table: string) =>
      (sqlite.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[]).map(
        (row) => row.id
      );

    beforeEach(() => {
      // The real migration, because its foreign keys are what end the machine's identity.
      sqlite.exec('DROP TABLE IF EXISTS machine_enrollments');
      sqlite.exec(
        readFileSync(
          new URL('../../../src/db/migrations/0282_machine_enrollments.sql', import.meta.url),
          'utf8'
        )
      );
      sqlite.exec(`
        INSERT INTO users (id, email, name, created_at, updated_at)
          VALUES ('user-1', 'a@example.com', 'A', 0, 0);
        INSERT INTO capacity_pools (id, scope, owner_user_id, name, is_default)
          VALUES ('pool-1', 'user', 'user-1', 'pool', 1);
        INSERT INTO nodes (id, user_id, name, status, node_role, node_class, capacity_pool_id) VALUES
          ('m-1', 'user-1', 'one', 'running', 'workspace', 'user-owned', 'pool-1'),
          ('m-2', 'user-1', 'two', 'running', 'workspace', 'user-owned', 'pool-1');
        INSERT INTO machine_enrollments
          (id, user_id, name, pool_scope, code_hash, expires_at, node_id, created_at, updated_at) VALUES
          ('e-1', 'user-1', 'one', 'user', 'h1', '', 'm-1', '', ''),
          ('e-2', 'user-1', 'two', 'user', 'h2', '', 'm-2', '', '');`);
    });

    it('ends its identity, and its pool goes with the last machine', async () => {
      await remove('m-1');
      expect([left('nodes'), left('machine_enrollments'), left('capacity_pools')]).toEqual([
        ['m-2'],
        ['e-2'],
        ['pool-1'],
      ]);
      await remove('m-2');
      expect([left('nodes'), left('machine_enrollments'), left('capacity_pools')]).toEqual([
        [],
        [],
        [],
      ]);
    });

    it('ends an update of a tool that it was asked for', async () => {
      const add =
        sqlite.prepare(`INSERT INTO machine_tool_updates (id, user_id, node_id, machine_name,
          tool, status, confirmation, requested_at, expires_at)
        VALUES (?1, 'user-1', ?2, 'one', 'docker', ?3, ?1, '', '')`);
      add.run({ 1: 'done', 2: 'm-1', 3: 'succeeded' });
      add.run({ 1: 'open', 2: 'm-1', 3: 'running' });
      add.run({ 1: 'other', 2: 'm-2', 3: 'requested' });
      await remove('m-1');
      expect(
        sqlite.prepare('SELECT id, status FROM machine_tool_updates ORDER BY id').all()
      ).toEqual([
        { id: 'done', status: 'succeeded' },
        { id: 'open', status: 'lost' },
        { id: 'other', status: 'requested' },
      ]);
    });

    it('takes the pool its owner moved it to while it was being removed', async () => {
      sqlite.exec(`
        DELETE FROM nodes WHERE id = 'm-2';
        INSERT INTO capacity_pools (id, scope, owner_user_id, name, is_default)
          VALUES ('pool-2', 'user', 'user-2', 'pool', 1);`);
      mocks.deleteNodeResources.mockImplementationOnce(async () => {
        sqlite.exec(`UPDATE nodes SET capacity_pool_id = 'pool-2' WHERE id = 'm-1';
          DELETE FROM capacity_pools WHERE id = 'pool-1'`);
        return {
          runtimeTerminationConfirmed: true,
          runtimeTerminationConfirmedAt: null,
          errors: [],
        };
      });
      await remove('m-1');
      expect([left('nodes'), left('capacity_pools')]).toEqual([[], []]);
    });

    it("keeps a joined machine's identity when its pool's project is deleted", async () => {
      sqlite.exec(`
        INSERT INTO projects
          (id, user_id, name, normalized_name, installation_id, repository, created_by, created_at, updated_at)
          VALUES ('project-1', 'user-1', 'P', 'p', 'i', 'o/r', 'user-1', '', '');
        UPDATE machine_enrollments SET pool_scope = 'project', pool_project_id = 'project-1'
          WHERE id = 'e-1';
        DELETE FROM projects;`);
      expect(
        sqlite.prepare(`SELECT node_id, pool_project_id FROM machine_enrollments`).all()
      ).toEqual([
        { node_id: 'm-1', pool_project_id: null },
        { node_id: 'm-2', pool_project_id: null },
      ]);
    });

    it("drops the pool although someone else's pool has a cloud account", async () => {
      sqlite.exec(`INSERT INTO capacity_sources (id, scope, owner_user_id)
        VALUES ('source-2', 'user', 'user-2')`);
      await remove('m-1');
      await remove('m-2');
      expect(left('capacity_pools')).toEqual([]);
    });

    it('ends the chats that ran on it', async () => {
      const { deleteNodeResources } = await vi.importActual<
        typeof import('../../../src/services/nodes')
      >('../../../src/services/nodes');
      mocks.deleteNodeResources.mockImplementation(deleteNodeResources as never);
      const seed = sqlite.prepare(`INSERT INTO workspaces (id, node_id, user_id, name, repository,
        branch, status, vm_size, vm_location) VALUES (?, ?, 'user-1', ?, 'o/r', 'main', 'running',
        'medium', 'own-machine')`);
      seed.run('w-1', 'm-1', 'w-1');
      seed.run('w-2', 'm-2', 'w-2');
      await remove('m-1');
      const status = (id: string) =>
        (sqlite.prepare('SELECT status FROM workspaces WHERE id = ?').get(id) as { status: string })
          ?.status ?? 'deleted';
      expect([status('w-1'), status('w-2')]).toEqual(['deleted', 'running']);
      expect(left('machine_enrollments')).toEqual(['e-2']);
    });

    it('leaves its sleeping chats free to wake elsewhere, or to be archived', async () => {
      const { deleteNodeResources } = await vi.importActual<
        typeof import('../../../src/services/nodes')
      >('../../../src/services/nodes');
      mocks.deleteNodeResources.mockImplementation(deleteNodeResources as never);
      sqlite.exec(`
        INSERT INTO projects
          (id, user_id, name, normalized_name, installation_id, repository, created_by, created_at, updated_at)
          VALUES ('project-1', 'user-1', 'P', 'p', 'i', 'o/r', 'user-1', '', '');`);
      for (const [n, nodeId] of [
        ['1', 'm-1'],
        ['2', 'm-2'],
      ]) {
        sqlite.exec(`
          INSERT INTO workspaces (id, node_id, user_id, project_id, chat_session_id, name, repository,
            branch, status, vm_size, vm_location) VALUES ('w-${n}', '${nodeId}', 'user-1', 'project-1',
            'chat-${n}', 'w', 'o/r', 'main', 'stopping', 'medium', 'own-machine');
          INSERT INTO tasks (id, project_id, user_id, workspace_id, title, status, created_by)
            VALUES ('t-${n}', 'project-1', 'user-1', 'w-${n}', 't', 'sleeping', 'user-1');
          INSERT INTO session_snapshots (id, project_id, workspace_id, node_id, chat_session_id, user_id,
            runtime, status) VALUES ('s-${n}', 'project-1', 'w-${n}', '${nodeId}', 'chat-${n}',
            'user-1', 'vm', 'available');`);
      }
      const wake = (sourceTaskId: string) =>
        assertReplacementDeletionConfirmed(env, {
          sourceTaskId,
          projectId: 'project-1',
          userId: 'user-1',
        });
      await remove('m-1');
      await expect(wake('t-1')).resolves.toBeUndefined();
      // The other machine is still there, so its chat is still fenced.
      await expect(wake('t-2')).rejects.toThrow('w-2 deletion is unconfirmed');

      // What the real foreign key does; the drizzle-built test tables carry none.
      sqlite.exec(`UPDATE workspaces SET node_id = NULL WHERE node_id = 'm-1'`);
      const db = drizzle(env.DATABASE, { schema });
      const [workspace] = await db
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, 'w-1'));
      expect(workspace).toMatchObject({ nodeId: null, status: 'deleted', chatSessionId: 'chat-1' });
      const archived = await cleanupWorkspaceForDeletion({
        db,
        env,
        workspace: workspace!,
        userId: 'user-1',
        logContext: {},
      });
      expect(archived).toMatchObject({ status: 'confirmed', proof: 'node_runtime_terminated' });
    });

    it('keeps a pool that has a cloud account', async () => {
      sqlite.exec(`INSERT INTO capacity_sources (id, scope, owner_user_id)
        VALUES ('source-1', 'user', 'user-1')`);
      await remove('m-1');
      await remove('m-2');
      expect(left('capacity_pools')).toEqual(['pool-1']);
    });
  });
});
