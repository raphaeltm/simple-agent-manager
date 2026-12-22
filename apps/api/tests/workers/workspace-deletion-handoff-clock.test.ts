/** Real deletion failures, D1 and NodeLifecycle alarm composed with the real handoff sweep. */
import { env, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { sweepEmptyNodeWarmHandoff } from '../../src/scheduled/node-cleanup/empty-node-warm-handoff';
import { selectMaxLifetimeCandidates } from '../../src/scheduled/node-cleanup/max-lifetime-candidates';
import {
  sweepIdleOrphanNodes,
  sweepStaleWarmNodes,
} from '../../src/scheduled/node-cleanup/node-phases';
import { emptyResult, resolveCleanupConfig } from '../../src/scheduled/node-cleanup/shared';
import { cleanupWorkspaceForDeletion } from '../../src/services/workspace-cleanup';
import { seedRunningPoolNode } from './helpers/managed-vm-node';
import {
  seedInstallation,
  seedProject,
  seedTask,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';

const MINUTE = 60_000;
const originalFetch = globalThis.fetch;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('hands off on the original grace deadline despite a failed deletion retry just before it', async () => {
  const start = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const userId = 'user-delete-clock';
  const nodeId = 'node-delete-clock';
  const workspaceId = 'ws-delete-clock';
  await seedUser(userId);
  await seedInstallation('install-delete-clock', userId);
  await seedProject('project-delete-clock', userId, 'install-delete-clock');
  await seedRunningPoolNode(nodeId, { userId });
  await seedWorkspace(workspaceId, nodeId, userId, {
    projectId: 'project-delete-clock',
    status: 'stopped',
    updatedAt: new Date(start - 60 * MINUTE).toISOString(),
  });
  const vmDeletes = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('.vm.test.example.com')) {
        if (url.endsWith('/physical-deletion')) {
          vmDeletes();
          return Response.json(
            { error: 'host workspace root ownership is unproven' },
            { status: 409 }
          );
        }
        return new Response(null, { status: 204 });
      }
      return originalFetch(input, init);
    })
  );
  const testEnv = { ...env, NODE_EMPTY_WARM_HANDOFF_GRACE_MS: String(30 * MINUTE) } as Env;
  const db = drizzle(env.DATABASE, { schema });
  const workspace = await db.query.workspaces.findFirst({
    where: (w, { eq }) => eq(w.id, workspaceId),
  });
  if (!workspace) throw new Error('missing fixture');
  const outcome = await cleanupWorkspaceForDeletion({
    db,
    env: testEnv,
    workspace,
    userId,
    logContext: { closePath: 'handoff_clock_test' },
  });
  expect(outcome.status).toBe('retry');
  expect(vmDeletes).toHaveBeenCalledTimes(1);
  const stub = env.NODE_LIFECYCLE.get(env.NODE_LIFECYCLE.idFromName(nodeId));
  const key = `ws-delete:${workspaceId}`;
  type Entry = { attemptCount: number; lastError: string; deleteAt: number };
  const entry = () => runInDurableObject(stub, (i) => i.ctx.storage.get<Entry>(key));
  expect((await entry())?.lastError).toContain('http_status_409');

  vi.setSystemTime(start + 29 * MINUTE);
  await runInDurableObject(stub, (i) => i.alarm());
  await vi.waitFor(async () => {
    expect((await entry())?.attemptCount).toBe(2);
    expect((await entry())?.lastError).toContain('VM attempt 2');
  });
  expect(vmDeletes).toHaveBeenCalledTimes(2);
  const retried = await env.DATABASE.prepare('SELECT status, updated_at FROM workspaces WHERE id=?')
    .bind(workspaceId)
    .first<{ status: string; updated_at: string }>();
  expect(retried?.status).toBe('stopping');
  expect(Date.parse(retried!.updated_at)).toBeGreaterThanOrEqual(start + 29 * MINUTE);

  const sweep = async () => {
    const result = emptyResult();
    await sweepEmptyNodeWarmHandoff(db, testEnv, new Date(), resolveCleanupConfig(testEnv), result);
    return result;
  };
  expect((await sweep()).emptyNodesHandedToWarm).toBe(0);
  vi.setSystemTime(start + 31 * MINUTE);
  expect((await sweep()).emptyNodesHandedToWarm).toBe(1);
  expect(
    await env.DATABASE.prepare('SELECT warm_since FROM nodes WHERE id=?').bind(nodeId).first()
  ).toMatchObject({ warm_since: new Date(start + 31 * MINUTE).toISOString() });
  expect((await sweep()).emptyNodesHandedToWarm).toBe(0);
  expect(vmDeletes).toHaveBeenCalledTimes(2);
});

// These independent readers must retain updated_at semantics. Reusing the new handoff clock
// in LAST_WORKSPACE_ACTIVITY_SQL would select nodes for destructive work earlier.
it.each(['warm', 'orphan', 'lifetime'] as const)(
  'preserves the %s reader of stopping updated_at',
  async (reader) => {
    const now = Date.now();
    const old = new Date(now - 3 * 60 * MINUTE).toISOString();
    const recent = new Date(now - MINUTE).toISOString();
    const id = `reader-${reader}`;
    await seedUser(id);
    await seedInstallation(`install-${id}`, id);
    await seedProject(`project-${id}`, id, `install-${id}`);
    await seedRunningPoolNode(`node-${id}`, { userId: id, createdAt: old });
    await seedTask(`task-${id}`, `project-${id}`, id, {
      status: 'completed',
      autoProvisionedNodeId: `node-${id}`,
      updatedAt: old,
    });
    await seedWorkspace(`ws-${id}`, `node-${id}`, id, {
      projectId: `project-${id}`,
      status: 'stopping',
      createdAt: old,
      updatedAt: recent,
    });
    const testEnv = { ...env, NODE_WORKSPACE_IDLE_TIMEOUT_MS: String(30 * MINUTE) } as Env;
    const config = resolveCleanupConfig(testEnv);
    const db = drizzle(env.DATABASE, { schema });
    if (reader === 'lifetime') {
      const candidates = await selectMaxLifetimeCandidates(testEnv, new Date(now), config, {
        lifetimeThreshold: new Date(now - 60 * MINUTE).toISOString(),
        absoluteThreshold: new Date(now - 24 * 60 * MINUTE).toISOString(),
        idleThreshold: new Date(now - 30 * MINUTE).toISOString(),
      });
      expect(candidates.find((n) => n.id === `node-${id}`)).toMatchObject({
        last_activity: recent,
      });
      return;
    }
    if (reader === 'warm') {
      await env.DATABASE.prepare('UPDATE nodes SET warm_since=? WHERE id=?')
        .bind(old, `node-${id}`)
        .run();
    }
    const run = reader === 'warm' ? sweepStaleWarmNodes : sweepIdleOrphanNodes;
    const first = emptyResult();
    await run(db, testEnv, new Date(now), config, first);
    expect(first.errors).toBe(0);
    expect(
      await env.DATABASE.prepare('SELECT status, cleanup_backoff_until FROM nodes WHERE id=?')
        .bind(`node-${id}`)
        .first()
    ).toMatchObject({ status: 'running', cleanup_backoff_until: null });
    // Positive control: aging only updated_at makes the real selector reach this node. Its
    // unconfirmed runtime is protected by artifact guards, which persist a refusal backoff.
    await env.DATABASE.prepare('UPDATE workspaces SET updated_at=? WHERE id=?')
      .bind(old, `ws-${id}`)
      .run();
    await run(db, testEnv, new Date(now), config, emptyResult());
    expect(
      await env.DATABASE.prepare('SELECT cleanup_backoff_until FROM nodes WHERE id=?')
        .bind(`node-${id}`)
        .first()
    ).toMatchObject({ cleanup_backoff_until: expect.any(String) });
  }
);

it.each([
  { name: 'confirmed stop', status: 'stopping', stop: true, ready: false },
  { name: 'readiness', status: 'stopping', stop: false, ready: true },
  { name: 'creation fallback', status: 'stopping', stop: false, ready: false },
  { name: 'legacy creation with ISO sibling', status: 'stopping', stop: false, ready: false },
  { name: 'stopped row updated_at', status: 'stopped', stop: false, ready: false },
  { name: 'deleted row updated_at', status: 'deleted', stop: false, ready: false },
])('preserves the full grace from $name', async ({ name, status, stop, ready }) => {
  const now = Date.now();
  const old = new Date(now - 3 * 60 * MINUTE).toISOString();
  const recent = new Date(now - MINUTE).toISOString();
  const id = `clock-${name.replaceAll(' ', '-')}`;
  await seedUser(id);
  await seedInstallation(`install-${id}`, id);
  await seedProject(`project-${id}`, id, `install-${id}`);
  await seedRunningPoolNode(`node-${id}`, { userId: id, createdAt: old });
  await seedWorkspace(`ws-${id}`, `node-${id}`, id, {
    projectId: `project-${id}`,
    status,
    createdAt: name.startsWith('legacy')
      ? recent.replace('T', ' ').replace('Z', '')
      : stop || ready || status !== 'stopping'
        ? old
        : recent,
    updatedAt: recent,
  });
  if (name.startsWith('legacy')) {
    await seedWorkspace(`old-ws-${id}`, `node-${id}`, id, {
      projectId: `project-${id}`,
      status: 'deleted',
      createdAt: old,
      updatedAt: old,
    });
  }
  await env.DATABASE.prepare(
    'UPDATE workspaces SET stop_runtime_confirmed_at=?, last_activity_at=? WHERE id=?'
  )
    .bind(stop ? recent : null, ready ? recent : null, `ws-${id}`)
    .run();
  const testEnv = { ...env, NODE_EMPTY_WARM_HANDOFF_GRACE_MS: String(30 * MINUTE) } as Env;
  const result = emptyResult();
  await sweepEmptyNodeWarmHandoff(
    drizzle(env.DATABASE, { schema }),
    testEnv,
    new Date(now),
    resolveCleanupConfig(testEnv),
    result
  );
  expect(
    await env.DATABASE.prepare('SELECT warm_since FROM nodes WHERE id=?').bind(`node-${id}`).first()
  ).toMatchObject({ warm_since: null });
  const later = emptyResult();
  await sweepEmptyNodeWarmHandoff(
    drizzle(env.DATABASE, { schema }),
    testEnv,
    new Date(now + 31 * MINUTE),
    resolveCleanupConfig(testEnv),
    later
  );
  expect(
    await env.DATABASE.prepare('SELECT warm_since FROM nodes WHERE id=?').bind(`node-${id}`).first()
  ).toMatchObject({ warm_since: expect.any(String) });
});
