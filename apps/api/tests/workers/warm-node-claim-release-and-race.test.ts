/**
 * Warm-state writes that must not warm an occupied node, and placement writers that must end a
 * warm window (tasks/archive/2026-12-28-warm-node-reuse-clears-warm-state.md).
 *
 * - `releaseClaim` used to put a claimed node back to `warm` unconditionally. Another path can
 *   place a workspace on a claimed node, so the release warmed an occupied node and its alarm
 *   counted down under a running workspace.
 * - `markIdle` reads occupancy outside any D1 transaction. A placement landing after that read
 *   found no warm mark to clear, and the unconditional warm write that followed re-marked an
 *   occupied node warm.
 * - The restart and attach-precreated writers end a warm window the same way the TaskRunner's
 *   reserve writer does (`warm-node-reuse-window.test.ts`).
 *
 * Real D1, real NodeLifecycle DO, real handoff.
 */
import type { CapacityPlacementSnapshot } from '@simple-agent-manager/shared';
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import { resolvePlacementAdmissionPolicy } from '../../src/services/node-lifetime-admission';
import { handOffEmptyWorkspaceNode } from '../../src/services/node-warm-handoff';
import {
  attachPrecreatedWorkspacePlacement,
  reserveWorkspaceRestart,
} from '../../src/services/workspace-placement';
import { pauseNodeAlarms } from './helpers/durable-alarm-control';
import { seedTask, seedWorkspace } from './helpers/seed-d1';
import { type Fixture, warmFreshStart } from './helpers/warm-start';
import type { NodeLifecycleTestDouble } from './support/expected-error-doubles';

/** Longer than any test runs, so a window started here cannot expire under it. */
const LONG_WARM_TIMEOUT_MS = 10 * 60_000;

interface StoredState {
  status: 'active' | 'warm' | 'destroying';
  warmSince: number | null;
  claimedByTask: string | null;
}

afterEach(() => {
  if (vi.isMockFunction(globalThis.fetch)) vi.mocked(globalThis.fetch).mockRestore();
});

function lifecycle(nodeId: string): DurableObjectStub<NodeLifecycleTestDouble> {
  return env.NODE_LIFECYCLE.get(
    env.NODE_LIFECYCLE.idFromName(nodeId)
  ) as DurableObjectStub<NodeLifecycleTestDouble>;
}

async function lifecycleState(nodeId: string): Promise<StoredState | null> {
  return runInDurableObject(
    lifecycle(nodeId),
    async (instance) => (await instance.ctx.storage.get<StoredState>('state')) ?? null
  );
}

async function nodeRow(nodeId: string) {
  return env.DATABASE.prepare('SELECT status, warm_since FROM nodes WHERE id = ?')
    .bind(nodeId)
    .first<{ status: string; warm_since: string | null }>();
}

async function decisions(nodeId: string) {
  const rows = await env.DATABASE.prepare(
    `SELECT decision, reason FROM node_lifecycle_decisions
      WHERE node_id = ? AND source = 'node_lifecycle' ORDER BY created_at ASC, rowid ASC`
  )
    .bind(nodeId)
    .all<{ decision: string; reason: string | null }>();
  return rows.results;
}

async function userOf(f: Fixture): Promise<string> {
  const userId = await env.DATABASE.prepare('SELECT user_id FROM nodes WHERE id = ?')
    .bind(f.nodeId)
    .first<string>('user_id');
  return userId!;
}

/** A SAM-owned node an earlier task provisioned, made warm now. Alarms are captured. */
async function warmNode(f: Fixture): Promise<string> {
  const userId = await userOf(f);
  await seedTask(`${f.taskId}-provisioner`, f.projectId, userId, {
    status: 'completed',
    autoProvisionedNodeId: f.nodeId,
  });
  await pauseNodeAlarms(f.nodeId);
  expect((await lifecycle(f.nodeId).markIdle(f.nodeId, userId, LONG_WARM_TIMEOUT_MS)).status).toBe(
    'warm'
  );
  expect((await nodeRow(f.nodeId))?.warm_since).not.toBeNull();
  return userId;
}

/** A queued task that claims the warm node through NodeLifecycle. */
async function claimNode(f: Fixture, userId: string): Promise<string> {
  const claimant = `${f.taskId}-claimant`;
  await seedTask(claimant, f.projectId, userId, { status: 'queued' });
  const claim = await lifecycle(f.nodeId).tryClaim(claimant);
  expect(claim.claimed).toBe(true);
  return claimant;
}

async function claimedWarmNodeId(taskId: string): Promise<string | null> {
  return env.DATABASE.prepare('SELECT claimed_warm_node_id FROM tasks WHERE id = ?')
    .bind(taskId)
    .first<string | null>('claimed_warm_node_id');
}

describe('releasing a warm claim', () => {
  it('keeps the node active when another path placed a workspace on it meanwhile', async () => {
    const f = await warmFreshStart();
    const userId = await warmNode(f);
    const claimant = await claimNode(f, userId);
    const workspaceId = `${f.taskId}-other-path`;
    await seedWorkspace(workspaceId, f.nodeId, userId, {
      projectId: f.projectId,
      status: 'creating',
    });

    const release = await lifecycle(f.nodeId).releaseClaim(claimant);

    expect(release).toMatchObject({ released: true, state: { status: 'active' } });
    expect(await lifecycleState(f.nodeId)).toMatchObject({
      status: 'active',
      warmSince: null,
      claimedByTask: null,
    });
    expect(await nodeRow(f.nodeId)).toMatchObject({ status: 'running', warm_since: null });
    expect(await claimedWarmNodeId(claimant)).toBeNull();
    const recorded = await decisions(f.nodeId);
    expect(recorded.slice(-2)).toEqual([
      { decision: 'claim_released', reason: 'claim_unused' },
      { decision: 'kept_active', reason: 'active_workspace' },
    ]);

    // The workspace leaves: the handoff starts the window then, as for any last workspace.
    await env.DATABASE.prepare("UPDATE workspaces SET status = 'deleted' WHERE id = ?")
      .bind(workspaceId)
      .run();
    const leftAt = Date.now();
    expect(
      await handOffEmptyWorkspaceNode(env as unknown as Env, {
        nodeId: f.nodeId,
        reason: 'task_run_cleanup',
        warmTimeoutOverrideMs: LONG_WARM_TIMEOUT_MS,
      })
    ).toEqual({ outcome: 'handed_to_warm' });
    const rewarmed = await lifecycleState(f.nodeId);
    expect(rewarmed?.status).toBe('warm');
    expect(rewarmed!.warmSince!).toBeGreaterThanOrEqual(leftAt);
  });

  it('control: warms an empty node again, as before', async () => {
    const f = await warmFreshStart();
    const userId = await warmNode(f);
    const claimant = await claimNode(f, userId);
    const releasedAt = Date.now();

    const release = await lifecycle(f.nodeId).releaseClaim(claimant);

    expect(release).toMatchObject({ released: true, state: { status: 'warm' } });
    const state = await lifecycleState(f.nodeId);
    expect(state).toMatchObject({ status: 'warm', claimedByTask: null });
    expect(state!.warmSince!).toBeGreaterThanOrEqual(releasedAt);
    expect(Date.parse((await nodeRow(f.nodeId))!.warm_since!)).toBe(state!.warmSince);
    expect(await claimedWarmNodeId(claimant)).toBeNull();
    expect((await decisions(f.nodeId)).slice(-2)).toEqual([
      { decision: 'claim_released', reason: 'claim_unused' },
      { decision: 'marked_warm', reason: 'claim_released' },
    ]);
  });
});

/**
 * NodeLifecycle's D1, with one change: just before the conditional warm write runs, a workspace
 * is placed on the node. That is a placement landing after `markIdle` read occupancy.
 */
function databasePlacingBeforeWarmWrite(real: D1Database, place: () => Promise<void>): D1Database {
  const wrapStatement = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, prop) {
        const methods = target as unknown as Record<string | symbol, (...a: unknown[]) => unknown>;
        if (prop === 'bind') {
          return (...args: unknown[]) =>
            wrapStatement(methods.bind!(...args) as D1PreparedStatement);
        }
        if (prop === 'run') {
          return async (...args: unknown[]) => {
            await place();
            return methods.run!(...args);
          };
        }
        const value = methods[prop];
        return typeof value === 'function'
          ? (...args: unknown[]) => methods[prop]!(...args)
          : value;
      },
    });
  return new Proxy(real, {
    get(target, prop) {
      const methods = target as unknown as Record<string | symbol, (...a: unknown[]) => unknown>;
      if (prop === 'prepare') {
        return (sql: string) => {
          const statement = methods.prepare!(sql) as D1PreparedStatement;
          const warmWrite = sql.includes('SET warm_since = ?') && sql.includes('NOT EXISTS');
          return warmWrite ? wrapStatement(statement) : statement;
        };
      }
      const value = methods[prop];
      return typeof value === 'function' ? (...args: unknown[]) => methods[prop]!(...args) : value;
    },
  });
}

async function markIdleWhilePlacing(f: Fixture, userId: string, workspaceId: string | null) {
  await runInDurableObject(lifecycle(f.nodeId), async (instance) => {
    const place = async () => {
      if (!workspaceId) return;
      await seedWorkspace(workspaceId, f.nodeId, userId, {
        projectId: f.projectId,
        status: 'creating',
      });
    };
    instance.env = {
      ...instance.env,
      DATABASE: databasePlacingBeforeWarmWrite(instance.env.DATABASE, place),
    };
    // The warm pool keeps the env it was built with; rebuild it on the swapped one.
    (instance as unknown as { warmPoolController?: unknown }).warmPoolController = undefined;
  });
  return lifecycle(f.nodeId).markIdle(f.nodeId, userId, LONG_WARM_TIMEOUT_MS);
}

describe('markIdle racing a placement', () => {
  it('keeps the node active when a workspace lands after the occupancy read', async () => {
    const f = await warmFreshStart();
    const userId = await userOf(f);
    await pauseNodeAlarms(f.nodeId);

    const state = await markIdleWhilePlacing(f, userId, `${f.taskId}-late-placement`);

    expect(state.status).toBe('active');
    expect(await lifecycleState(f.nodeId)).toMatchObject({ status: 'active', warmSince: null });
    expect(await nodeRow(f.nodeId)).toMatchObject({ status: 'running', warm_since: null });
    const recorded = await decisions(f.nodeId);
    expect(recorded).toEqual([{ decision: 'kept_active', reason: 'active_workspace' }]);
  });

  it('control: an empty node goes warm through the same wrapped database', async () => {
    const f = await warmFreshStart();
    const userId = await userOf(f);
    await pauseNodeAlarms(f.nodeId);

    const state = await markIdleWhilePlacing(f, userId, null);

    expect(state.status).toBe('warm');
    const stored = await lifecycleState(f.nodeId);
    expect(stored?.status).toBe('warm');
    expect(Date.parse((await nodeRow(f.nodeId))!.warm_since!)).toBe(stored!.warmSince);
    expect(await decisions(f.nodeId)).toEqual([
      { decision: 'marked_warm', reason: 'last_workspace_left' },
    ]);
  });
});

async function capacitySnapshot(nodeId: string): Promise<CapacityPlacementSnapshot> {
  const node = await env.DATABASE.prepare('SELECT * FROM nodes WHERE id = ?')
    .bind(nodeId)
    .first<Record<string, unknown>>();
  return node as unknown as CapacityPlacementSnapshot;
}

const RESERVATION = {
  cpuMillis: 500,
  memoryMb: 512,
  diskMb: 1024,
  exclusiveNode: false,
  source: 'platform',
  sourceId: 'platform',
  version: 1,
} as const;

describe('the restart and attach-precreated writers on a warm node', () => {
  it('restart: ends the warm window in D1 and in NodeLifecycle', async () => {
    const f = await warmFreshStart();
    const userId = await warmNode(f);
    const workspaceId = `${f.taskId}-stopped`;
    await seedWorkspace(workspaceId, f.nodeId, userId, {
      projectId: f.projectId,
      status: 'stopped',
      resolvedReservationJson: JSON.stringify(RESERVATION),
    });
    const policy = await resolvePlacementAdmissionPolicy(env as unknown as Env);

    const admitted = await reserveWorkspaceRestart(
      env.DATABASE,
      {
        id: workspaceId,
        nodeId: f.nodeId,
        userId,
        projectId: f.projectId,
        chatSessionId: null,
        evictionGeneration: crypto.randomUUID(),
        expectedEvictionGeneration: null,
        expectedStatus: 'stopped',
        resolvedReservation: RESERVATION,
        capacityPlacementSnapshot: await capacitySnapshot(f.nodeId),
        authorityNodeClass: 'managed',
      },
      policy,
      env.NODE_LIFECYCLE
    );

    expect(admitted).toBe(true);
    expect(await nodeRow(f.nodeId)).toMatchObject({ status: 'running', warm_since: null });
    expect(await lifecycleState(f.nodeId)).toMatchObject({ status: 'active', warmSince: null });
    expect((await decisions(f.nodeId)).at(-1)).toEqual({
      decision: 'marked_active',
      reason: 'workspace_placed',
    });
  });

  it('attach-precreated: ends the warm window in D1 and in NodeLifecycle', async () => {
    const f = await warmFreshStart();
    const userId = await warmNode(f);
    const workspaceId = `${f.taskId}-precreated`;
    await seedWorkspace(workspaceId, null, userId, { projectId: f.projectId, status: 'pending' });
    const policy = await resolvePlacementAdmissionPolicy(env as unknown as Env);

    const attached = await attachPrecreatedWorkspacePlacement(
      env.DATABASE,
      {
        id: workspaceId,
        nodeId: f.nodeId,
        projectId: f.projectId,
        userId,
        installationId: null,
        name: workspaceId,
        displayName: workspaceId,
        normalizedDisplayName: workspaceId,
        repository: 'test-org/test-repo',
        branch: 'main',
        vmSize: 'small',
        vmLocation: 'nbg1',
        workspaceProfile: 'lightweight',
        devcontainerConfigName: null,
        agentProfileHint: null,
        capacityPlacementSnapshot: await capacitySnapshot(f.nodeId),
        authorityNodeClass: 'managed',
        resolvedReservation: RESERVATION,
        createdAt: new Date().toISOString(),
      },
      policy,
      env.NODE_LIFECYCLE
    );

    expect(attached).toBe(true);
    expect(await nodeRow(f.nodeId)).toMatchObject({ status: 'running', warm_since: null });
    expect(await lifecycleState(f.nodeId)).toMatchObject({ status: 'active', warmSince: null });
    expect((await decisions(f.nodeId)).at(-1)).toEqual({
      decision: 'marked_active',
      reason: 'workspace_placed',
    });
  });
});
