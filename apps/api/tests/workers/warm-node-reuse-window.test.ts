/**
 * A warm node reused by any placement path ends its warm window
 * (tasks/archive/2026-12-28-warm-node-reuse-clears-warm-state.md).
 *
 * Production, 14 days to 2026-12-28: 2 of 77 warm expiries destroyed a node that work had been
 * placed on during its window. The TaskRunner's running-node path (`findUsableRunningNode`)
 * placed a workspace on a warm node without a claim, so `nodes.warm_since` and the NodeLifecycle
 * `warm` state survived. When the workspace left, the handoff skipped the node as `already_warm`
 * and the old alarm destroyed it 10-20 minutes into what should have been a fresh window.
 *
 * Real TaskRunner start, real D1 placement batch, real NodeLifecycle DO, real handoff and alarm.
 * Only the VM agent and GitHub are fetch doubles (`helpers/warm-start.ts`).
 */
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TaskRunnerState } from '../../src/durable-objects/task-runner';
import type { Env } from '../../src/env';
import { handOffEmptyWorkspaceNode } from '../../src/services/node-warm-handoff';
import { pauseNodeAlarms } from './helpers/durable-alarm-control';
import { seedTask } from './helpers/seed-d1';
import { type Fixture, runWarmStart, warmFreshStart } from './helpers/warm-start';
import type { NodeLifecycleTestDouble } from './support/expected-error-doubles';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** The second window, started by the handoff: longer than any test runs, so it cannot expire. */
const NEW_WINDOW_MS = 10 * 60_000;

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
    `SELECT source, decision, reason FROM node_lifecycle_decisions
      WHERE node_id = ? ORDER BY created_at ASC, rowid ASC`
  )
    .bind(nodeId)
    .all<{ source: string; decision: string; reason: string | null }>();
  return rows.results;
}

/**
 * The fixture's node, made a SAM-owned warm node whose window started an hour ago, so its old
 * deadline (an hour ago plus the 5 s test timeout) has long passed. Alarms are captured, so the
 * test fires them itself.
 */
async function warmNodeWithExpiredWindow(f: Fixture): Promise<number> {
  const userId = await env.DATABASE.prepare('SELECT user_id FROM nodes WHERE id = ?')
    .bind(f.nodeId)
    .first<string>('user_id');
  // Teardown provenance: an earlier task auto-provisioned this node.
  await seedTask(`${f.taskId}-provisioner`, f.projectId, userId!, {
    status: 'completed',
    autoProvisionedNodeId: f.nodeId,
  });
  await pauseNodeAlarms(f.nodeId);
  expect((await lifecycle(f.nodeId).markIdle(f.nodeId, userId!)).status).toBe('warm');
  const oldWarmSince = Date.now() - HOUR;
  await runInDurableObject(lifecycle(f.nodeId), async (instance) => {
    const state = await instance.ctx.storage.get<StoredState>('state');
    await instance.ctx.storage.put('state', { ...state, warmSince: oldWarmSince });
  });
  await env.DATABASE.prepare('UPDATE nodes SET warm_since = ? WHERE id = ?')
    .bind(new Date(oldWarmSince).toISOString(), f.nodeId)
    .run();
  return oldWarmSince;
}

/**
 * Make the warm claim refuse, the way a task still holding an old claim on the node does, so
 * the start falls through to the running-node path. The claim is older than the bounded
 * placement-claim window, so nothing else treats it as live.
 *
 * This relies on the incumbent check in `persistWarmNodeClaim` having no age bound, which is a
 * known gap (tasks/backlog/2026-12-28-warm-claim-incumbent-unbounded.md). Once that check is
 * bounded, refuse the claim another way here; the claim refusing is the precondition, not the
 * behaviour under test.
 */
async function blockWarmClaim(f: Fixture): Promise<string> {
  const userId = await env.DATABASE.prepare('SELECT user_id FROM nodes WHERE id = ?')
    .bind(f.nodeId)
    .first<string>('user_id');
  const incumbent = `${f.taskId}-incumbent`;
  await seedTask(incumbent, f.projectId, userId!, { status: 'queued' });
  await env.DATABASE.prepare(
    'UPDATE tasks SET claimed_warm_node_id = ?, claimed_warm_node_at = ? WHERE id = ?'
  )
    .bind(f.nodeId, new Date(Date.now() - 2 * DAY).toISOString(), incumbent)
    .run();
  return incumbent;
}

/** The workspace leaves, and the removal path hands the node off as every removal does. */
async function endWorkspaceAndHandOff(f: Fixture): Promise<number> {
  const state = await runInDurableObject(f.stub, (instance) =>
    instance.ctx.storage.get<TaskRunnerState>('state')
  );
  const workspaceId = state!.stepResults.workspaceId!;
  const endedAt = Date.now();
  await env.DATABASE.prepare("UPDATE workspaces SET status = 'deleted' WHERE id = ?")
    .bind(workspaceId)
    .run();
  // Task-run cleanup hands the node off after the task ended, so its claim is no longer live.
  await env.DATABASE.prepare("UPDATE tasks SET status = 'completed' WHERE id = ?")
    .bind(f.taskId)
    .run();
  const handoff = await handOffEmptyWorkspaceNode(env as unknown as Env, {
    nodeId: f.nodeId,
    reason: 'task_run_cleanup',
    warmTimeoutOverrideMs: NEW_WINDOW_MS,
  });
  expect(handoff).toEqual({ outcome: 'handed_to_warm' });
  return endedAt;
}

async function claimRefusals(nodeId: string) {
  const rows = await env.DATABASE.prepare(
    `SELECT source, reason FROM node_lifecycle_decisions
      WHERE node_id = ? AND decision = 'claim_refused' ORDER BY created_at ASC, rowid ASC`
  )
    .bind(nodeId)
    .all<{ source: string; reason: string }>();
  return rows.results;
}

/** The DO alarm fires now: past the old window's deadline, inside the new one. */
async function fireLifecycleAlarm(nodeId: string): Promise<void> {
  await runInDurableObject(lifecycle(nodeId), async (instance) => instance.alarm());
}

describe('a warm node reused through the running-node path', () => {
  it('ends the warm window at placement and restarts it when the workspace leaves', async () => {
    const f = await warmFreshStart();
    const oldWarmSince = await warmNodeWithExpiredWindow(f);
    await blockWarmClaim(f);

    await runWarmStart(f);

    // The start placed on the warm node without a claim: the claim was refused, by name.
    const placedState = await runInDurableObject(f.stub, (instance) =>
      instance.ctx.storage.get<TaskRunnerState>('state')
    );
    expect(placedState?.stepResults.nodeId).toBe(f.nodeId);
    expect(placedState?.stepResults.claimedWarmNodeId ?? null).toBeNull();
    expect(await decisions(f.nodeId)).toEqual(
      expect.arrayContaining([
        { source: 'node_lifecycle', decision: 'claim_refused', reason: 'incumbent_claim' },
        { source: 'node_lifecycle', decision: 'marked_active', reason: 'workspace_placed' },
      ])
    );
    // Recorded once: NodeLifecycle decided it, so the TaskRunner does not record it again.
    expect(await claimRefusals(f.nodeId)).toEqual([
      { source: 'node_lifecycle', reason: 'incumbent_claim' },
    ]);
    // Placement cleared the warm mark in D1 and in NodeLifecycle.
    expect(await nodeRow(f.nodeId)).toMatchObject({ status: 'running', warm_since: null });
    expect(await lifecycleState(f.nodeId)).toMatchObject({ status: 'active', warmSince: null });

    const endedAt = await endWorkspaceAndHandOff(f);

    // A new window, starting when the workspace left, not an hour ago.
    const rewarmed = await lifecycleState(f.nodeId);
    expect(rewarmed?.status).toBe('warm');
    expect(rewarmed!.warmSince!).toBeGreaterThanOrEqual(endedAt);
    expect(rewarmed!.warmSince!).toBeGreaterThan(oldWarmSince + HOUR / 2);
    expect(Date.parse((await nodeRow(f.nodeId))!.warm_since!)).toBe(rewarmed!.warmSince);

    // The old deadline has passed; the node is kept for the new window.
    await fireLifecycleAlarm(f.nodeId);
    expect(await nodeRow(f.nodeId)).toMatchObject({ status: 'running' });
    expect((await lifecycleState(f.nodeId))?.status).toBe('warm');
    const after = await decisions(f.nodeId);
    expect(after.map((row) => row.decision)).not.toContain('warm_expired_destroying');
  });
});

describe('control: a warm node reused through the warm claim', () => {
  it('claims the node, and its window also restarts when the workspace leaves', async () => {
    const f = await warmFreshStart();
    const oldWarmSince = await warmNodeWithExpiredWindow(f);

    await runWarmStart(f);

    const placedState = await runInDurableObject(f.stub, (instance) =>
      instance.ctx.storage.get<TaskRunnerState>('state')
    );
    expect(placedState?.stepResults.claimedWarmNodeId).toBe(f.nodeId);
    expect(await lifecycleState(f.nodeId)).toMatchObject({
      status: 'active',
      claimedByTask: f.taskId,
    });
    const placed = await decisions(f.nodeId);
    expect(placed).toEqual(
      expect.arrayContaining([
        { source: 'node_lifecycle', decision: 'claimed', reason: 'warm_node_reused' },
      ])
    );
    // The claim already ended the window, so placement's own clear had nothing to do.
    expect(placed.map((row) => row.reason)).not.toContain('workspace_placed');

    const endedAt = await endWorkspaceAndHandOff(f);
    const rewarmed = await lifecycleState(f.nodeId);
    expect(rewarmed).toMatchObject({ status: 'warm', claimedByTask: null });
    expect(rewarmed!.warmSince!).toBeGreaterThanOrEqual(endedAt);
    expect(rewarmed!.warmSince!).toBeGreaterThan(oldWarmSince + HOUR / 2);

    await fireLifecycleAlarm(f.nodeId);
    expect(await nodeRow(f.nodeId)).toMatchObject({ status: 'running' });
  });
});

/**
 * The TaskRunner's warm-claim loop catches a thrown claim and falls through. Before
 * 2026-12-28 that catch only logged, so a claim that threw left no record at all.
 */
function lifecycleThrowing(
  real: DurableObjectNamespace,
  failing: readonly string[]
): DurableObjectNamespace {
  return {
    idFromName: (name: string) => real.idFromName(name),
    get: (id: DurableObjectId) => {
      const stub = real.get(id) as unknown as Record<string, unknown>;
      return new Proxy(stub, {
        get(target, prop) {
          if (typeof prop === 'string' && failing.includes(prop)) {
            return async () => {
              throw new Error(`NodeLifecycle ${prop} RPC failed`);
            };
          }
          // Call through the stub itself: an RPC method's own `.apply` is sent as an RPC.
          const methods = target as Record<string | symbol, (...a: unknown[]) => unknown>;
          return (...args: unknown[]) => methods[prop]!(...args);
        },
      });
    },
  } as unknown as DurableObjectNamespace;
}

describe('a warm claim that throws', () => {
  it('is recorded by the TaskRunner, and placement still ends the warm window', async () => {
    const f = await warmFreshStart();
    await warmNodeWithExpiredWindow(f);
    await runInDurableObject(f.stub, async (instance) => {
      instance.env = {
        ...instance.env,
        NODE_LIFECYCLE: lifecycleThrowing(instance.env.NODE_LIFECYCLE, ['tryClaim']),
      };
    });

    await runWarmStart(f);

    const rows = await env.DATABASE.prepare(
      `SELECT source, reason, detail_json FROM node_lifecycle_decisions
        WHERE node_id = ? AND decision = 'claim_refused'`
    )
      .bind(f.nodeId)
      .all<{ source: string; reason: string; detail_json: string | null }>();
    expect(rows.results).toEqual([
      expect.objectContaining({ source: 'task_runner', reason: 'claim_threw' }),
    ]);
    expect(JSON.parse(rows.results[0]!.detail_json!)).toMatchObject({
      error: expect.stringContaining('NodeLifecycle tryClaim RPC failed'),
    });
    // Liveness: the start still placed on the warm node through the running-node path.
    const placedState = await runInDurableObject(f.stub, (instance) =>
      instance.ctx.storage.get<TaskRunnerState>('state')
    );
    expect(placedState?.stepResults.nodeId).toBe(f.nodeId);
    expect(await lifecycleState(f.nodeId)).toMatchObject({ status: 'active', warmSince: null });
  });
});

describe('placement whose NodeLifecycle update fails', () => {
  it('still restarts the warm window when the workspace leaves, and keeps the node', async () => {
    const f = await warmFreshStart();
    const oldWarmSince = await warmNodeWithExpiredWindow(f);
    await runInDurableObject(f.stub, async (instance) => {
      instance.env = {
        ...instance.env,
        NODE_LIFECYCLE: lifecycleThrowing(instance.env.NODE_LIFECYCLE, ['tryClaim', 'markActive']),
      };
    });

    await runWarmStart(f);

    // D1 lost the warm mark with the placement; NodeLifecycle never heard about it.
    expect(await nodeRow(f.nodeId)).toMatchObject({ status: 'running', warm_since: null });
    expect((await lifecycleState(f.nodeId))?.status).toBe('warm');

    // The old alarm fires while the workspace is still there: the D1 fence keeps the node.
    await fireLifecycleAlarm(f.nodeId);
    expect(await nodeRow(f.nodeId)).toMatchObject({ status: 'running' });
    expect((await decisions(f.nodeId)).map((row) => row.decision)).toContain(
      'warm_handoff_preserved'
    );

    // The handoff no longer reads the node as already warm, so the window restarts.
    const endedAt = await endWorkspaceAndHandOff(f);
    const rewarmed = await lifecycleState(f.nodeId);
    expect(rewarmed?.status).toBe('warm');
    expect(rewarmed!.warmSince!).toBeGreaterThanOrEqual(endedAt);
    expect(rewarmed!.warmSince!).toBeGreaterThan(oldWarmSince + HOUR / 2);
  });
});

describe('placement whose NodeLifecycle update fails, with no alarm before the workspace leaves', () => {
  it('restarts the warm window at the handoff', async () => {
    const f = await warmFreshStart();
    const oldWarmSince = await warmNodeWithExpiredWindow(f);
    await runInDurableObject(f.stub, async (instance) => {
      instance.env = {
        ...instance.env,
        NODE_LIFECYCLE: lifecycleThrowing(instance.env.NODE_LIFECYCLE, ['tryClaim', 'markActive']),
      };
    });

    await runWarmStart(f);
    expect(await nodeRow(f.nodeId)).toMatchObject({ status: 'running', warm_since: null });
    const stale = await lifecycleState(f.nodeId);
    expect(stale).toMatchObject({ status: 'warm', warmSince: oldWarmSince });

    // Nothing touched NodeLifecycle in between: only the handoff can restart the window.
    const endedAt = await endWorkspaceAndHandOff(f);
    const rewarmed = await lifecycleState(f.nodeId);
    expect(rewarmed?.status).toBe('warm');
    expect(rewarmed!.warmSince!).toBeGreaterThanOrEqual(endedAt);
    expect(Date.parse((await nodeRow(f.nodeId))!.warm_since!)).toBe(rewarmed!.warmSince);
  });
});

describe('a warm node with no NodeLifecycle state', () => {
  it('is recorded by the TaskRunner, since NodeLifecycle has no node id to record it under', async () => {
    const f = await warmFreshStart();
    const userId = await env.DATABASE.prepare('SELECT user_id FROM nodes WHERE id = ?')
      .bind(f.nodeId)
      .first<string>('user_id');
    await seedTask(`${f.taskId}-provisioner`, f.projectId, userId!, {
      status: 'completed',
      autoProvisionedNodeId: f.nodeId,
    });
    // Warm in D1 only: the DO for this node has never stored a state.
    await env.DATABASE.prepare('UPDATE nodes SET warm_since = ? WHERE id = ?')
      .bind(new Date(Date.now() - HOUR).toISOString(), f.nodeId)
      .run();
    expect(await lifecycleState(f.nodeId)).toBeNull();

    await runWarmStart(f);

    expect(await claimRefusals(f.nodeId)).toEqual([
      { source: 'task_runner', reason: 'no_lifecycle_state' },
    ]);
    // Liveness: the start still placed on the node, and the placement cleared the D1 mark.
    const placedState = await runInDurableObject(f.stub, (instance) =>
      instance.ctx.storage.get<TaskRunnerState>('state')
    );
    expect(placedState?.stepResults.nodeId).toBe(f.nodeId);
    expect(await nodeRow(f.nodeId)).toMatchObject({ status: 'running', warm_since: null });
  });
});

describe('a warm node past the lifetime admission cutoff', () => {
  it('is recorded as dropped for that reason, not left out silently', async () => {
    const f = await warmFreshStart();
    await warmNodeWithExpiredWindow(f);
    await env.DATABASE.prepare('UPDATE nodes SET created_at = ? WHERE id = ?')
      .bind(new Date(Date.now() - 365 * DAY).toISOString(), f.nodeId)
      .run();

    // No other host can take the run, so the start does not finish; only the record matters.
    await runWarmStart(f, { offline: true }).catch(() => undefined);

    expect(await claimRefusals(f.nodeId)).toContainEqual({
      source: 'task_runner',
      reason: 'past_lifetime_cutoff',
    });
    expect((await decisions(f.nodeId)).map((row) => row.decision)).not.toContain('claimed');
    expect((await lifecycleState(f.nodeId))?.status).toBe('warm');
  });
});

describe('a warm node the TaskRunner drops before claiming', () => {
  it('records why, although NodeLifecycle never saw a claim', async () => {
    const f = await warmFreshStart();
    await warmNodeWithExpiredWindow(f);
    await env.DATABASE.prepare("UPDATE nodes SET agent_version = 'an-older-agent' WHERE id = ?")
      .bind(f.nodeId)
      .run();

    // No other host can take the run, so the start does not finish; only the record matters.
    await runWarmStart(f, { offline: true }).catch(() => undefined);

    const rows = await env.DATABASE.prepare(
      `SELECT source, decision, reason FROM node_lifecycle_decisions
        WHERE node_id = ? AND decision IN ('claim_refused', 'claimed')`
    )
      .bind(f.nodeId)
      .all<{ source: string; decision: string; reason: string }>();
    expect(rows.results).toContainEqual({
      source: 'task_runner',
      decision: 'claim_refused',
      reason: 'agent_version_incompatible',
    });
    expect(rows.results.map((row) => row.decision)).not.toContain('claimed');
    // Liveness: the node is still the warm node the start looked at.
    expect((await lifecycleState(f.nodeId))?.status).toBe('warm');
  });
});
