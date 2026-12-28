/**
 * Every refusal branch of `NodeLifecycle.tryClaim` names its reason and records it as a
 * `claim_refused` decision (tasks/archive/2026-12-28-warm-node-reuse-clears-warm-state.md).
 *
 * staging2, 2026-12-28: a warm claim was refused with no reason recorded, and the node was then
 * reused without a claim. One case per branch, each with the other branches' conditions
 * satisfied, against real D1 and the real Durable Object. A refusal never changes the node's
 * lifecycle state or its alarm.
 */
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import type { WarmNodeClaimRefusalReason } from '../../src/durable-objects/node-lifecycle-types';
import {
  seedInstallation,
  seedNode,
  seedProject,
  seedTask,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';
import type { NodeLifecycleTestDouble } from './support/expected-error-doubles';

const USER_ID = 'user-nlcr';
const PROJECT_ID = 'project-nlcr';
const INSTALLATION_ID = 'installation-nlcr';

function stub(nodeId: string): DurableObjectStub<NodeLifecycleTestDouble> {
  return env.NODE_LIFECYCLE.get(
    env.NODE_LIFECYCLE.idFromName(nodeId)
  ) as DurableObjectStub<NodeLifecycleTestDouble>;
}

async function seedBase(): Promise<void> {
  await seedUser(USER_ID);
  await seedInstallation(INSTALLATION_ID, USER_ID);
  await seedProject(PROJECT_ID, USER_ID, INSTALLATION_ID);
}

/** A running node NodeLifecycle has marked warm, and a queued task able to claim it. */
async function warmNodeAndClaimant(name: string): Promise<{ nodeId: string; taskId: string }> {
  await seedBase();
  const nodeId = `node-nlcr-${name}`;
  const taskId = `task-nlcr-${name}`;
  await seedNode(nodeId, USER_ID, { status: 'running' });
  await seedTask(taskId, PROJECT_ID, USER_ID, { status: 'queued' });
  expect((await stub(nodeId).markIdle(nodeId, USER_ID)).status).toBe('warm');
  return { nodeId, taskId };
}

async function refusals(nodeId: string) {
  const rows = await env.DATABASE.prepare(
    `SELECT source, reason, detail_json FROM node_lifecycle_decisions
      WHERE node_id = ? AND decision = 'claim_refused'`
  )
    .bind(nodeId)
    .all<{ source: string; reason: string; detail_json: string | null }>();
  return rows.results;
}

async function storedStatus(nodeId: string) {
  return runInDurableObject(stub(nodeId), async (instance) => ({
    state: await instance.ctx.storage.get<{ status: string; claimedByTask: string | null }>(
      'state'
    ),
    alarm: await instance.ctx.storage.getAlarm(),
  }));
}

async function expectRefused(
  nodeId: string,
  taskId: string,
  reason: WarmNodeClaimRefusalReason
): Promise<void> {
  const before = await storedStatus(nodeId);
  const result = await stub(nodeId).tryClaim(taskId);
  expect(result).toMatchObject({ claimed: false, reason });
  expect(await refusals(nodeId)).toEqual([
    expect.objectContaining({ source: 'node_lifecycle', reason }),
  ]);
  expect(await storedStatus(nodeId)).toEqual(before);
}

describe('NodeLifecycle warm claim refusals are named', () => {
  it('claims a warm node when nothing refuses it (control)', async () => {
    const { nodeId, taskId } = await warmNodeAndClaimant('control');
    expect(await stub(nodeId).tryClaim(taskId)).toMatchObject({ claimed: true });
    expect(await refusals(nodeId)).toEqual([]);
  });

  it('no_lifecycle_state: the object never stored state', async () => {
    await seedBase();
    await seedTask('task-nlcr-no-state', PROJECT_ID, USER_ID, { status: 'queued' });
    const result = await stub('node-nlcr-no-state').tryClaim('task-nlcr-no-state');
    // No node id is stored to record against; the TaskRunner records this reason itself.
    expect(result).toMatchObject({ claimed: false, reason: 'no_lifecycle_state' });
  });

  it('node_active: a placement already ended the warm window', async () => {
    const { nodeId, taskId } = await warmNodeAndClaimant('active');
    await seedWorkspace('ws-nlcr-active', nodeId, USER_ID, { status: 'creating' });
    expect((await stub(nodeId).markActive()).status).toBe('active');
    await expectRefused(nodeId, taskId, 'node_active');
  });

  it('claimed_by_other_task: another task holds the claim', async () => {
    const { nodeId, taskId } = await warmNodeAndClaimant('other-claim');
    await seedTask('task-nlcr-first-claimant', PROJECT_ID, USER_ID, { status: 'queued' });
    expect((await stub(nodeId).tryClaim('task-nlcr-first-claimant')).claimed).toBe(true);
    await expectRefused(nodeId, taskId, 'claimed_by_other_task');
  });

  it('node_destroying: the warm window already expired', async () => {
    const { nodeId, taskId } = await warmNodeAndClaimant('destroying');
    await runInDurableObject(stub(nodeId), async (instance) => {
      const state = await instance.ctx.storage.get<Record<string, unknown>>('state');
      await instance.ctx.storage.put('state', { ...state, status: 'destroying' });
    });
    await expectRefused(nodeId, taskId, 'node_destroying');
  });

  it('task_missing: the claiming task does not exist', async () => {
    const { nodeId } = await warmNodeAndClaimant('task-missing');
    await expectRefused(nodeId, 'task-nlcr-never-created', 'task_missing');
  });

  it('task_terminal: the claiming task already ended', async () => {
    const { nodeId, taskId } = await warmNodeAndClaimant('task-terminal');
    await env.DATABASE.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?")
      .bind(taskId)
      .run();
    await expectRefused(nodeId, taskId, 'task_terminal');
  });

  it('node_not_running: D1 no longer has the node running', async () => {
    const { nodeId, taskId } = await warmNodeAndClaimant('not-running');
    await env.DATABASE.prepare("UPDATE nodes SET status = 'stopped' WHERE id = ?")
      .bind(nodeId)
      .run();
    await expectRefused(nodeId, taskId, 'node_not_running');
    const [row] = await refusals(nodeId);
    expect(JSON.parse(row!.detail_json!)).toMatchObject({ nodeStatus: 'stopped' });
  });

  it('incumbent_claim: a live task already holds the node in D1', async () => {
    const { nodeId, taskId } = await warmNodeAndClaimant('incumbent-claimant');
    await seedTask('task-nlcr-incumbent', PROJECT_ID, USER_ID, { status: 'queued' });
    const held = await env.DATABASE.prepare(
      'UPDATE tasks SET claimed_warm_node_id = ?, claimed_warm_node_at = ? WHERE id = ?'
    )
      .bind(nodeId, '2026-01-01T00:00:00.000Z', 'task-nlcr-incumbent')
      .run();
    expect(held.meta.changes).toBe(1);
    await expectRefused(nodeId, taskId, 'incumbent_claim');
    const [row] = await refusals(nodeId);
    expect(JSON.parse(row!.detail_json!)).toMatchObject({ incumbentTaskId: 'task-nlcr-incumbent' });
  });
});
