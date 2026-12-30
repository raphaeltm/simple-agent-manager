/**
 * A node whose Docker daemon is not the one it was created for, has not said which it runs, or
 * reported a problem keeping workspaces contained gets no new work, on every TaskRunner
 * placement path. Real TaskRunner start, real D1, real NodeLifecycle DO; only the VM agent and
 * GitHub are fetch doubles (`helpers/warm-start.ts`).
 *
 * Condition: "this node runs workspaces on the daemon it was created for, with its protections
 * in place". Signal: the agent's own report (`nodes.docker_mode_applied`,
 * `nodes.docker_mode_problem`) against the record (`nodes.docker_mode`). Rule 74 divergence
 * cases: a rootless record with no report yet, and a report that differs from the record.
 */
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TaskRunnerState } from '../../src/durable-objects/task-runner';
import { pauseNodeAlarms } from './helpers/durable-alarm-control';
import { seedTask } from './helpers/seed-d1';
import { lifecycle, lifecycleState } from './helpers/warm-node-state';
import { type Fixture, runWarmStart, warmFreshStart } from './helpers/warm-start';

afterEach(() => {
  if (vi.isMockFunction(globalThis.fetch)) vi.mocked(globalThis.fetch).mockRestore();
});

type DockerState = { recorded: string | null; applied: string | null; problem: string | null };

async function setDockerState(nodeId: string, state: DockerState): Promise<void> {
  await env.DATABASE.prepare(
    `UPDATE nodes SET docker_mode = ?, docker_mode_applied = ?, docker_mode_problem = ? WHERE id = ?`
  )
    .bind(state.recorded, state.applied, state.problem, nodeId)
    .run();
}

async function makeWarm(f: Fixture): Promise<void> {
  const userId = await env.DATABASE.prepare('SELECT user_id FROM nodes WHERE id = ?')
    .bind(f.nodeId)
    .first<string>('user_id');
  await seedTask(`${f.taskId}-provisioner`, f.projectId, userId!, {
    status: 'completed',
    autoProvisionedNodeId: f.nodeId,
  });
  await pauseNodeAlarms(f.nodeId);
  expect((await lifecycle(f.nodeId).markIdle(f.nodeId, userId!)).status).toBe('warm');
}

async function placedNodeId(f: Fixture): Promise<string | null> {
  const state = await runInDurableObject(f.stub, (instance) =>
    instance.ctx.storage.get<TaskRunnerState>('state')
  );
  return state?.stepResults.nodeId ?? null;
}

async function taskRunnerRefusals(nodeId: string) {
  const rows = await env.DATABASE.prepare(
    `SELECT source, decision, reason FROM node_lifecycle_decisions
      WHERE node_id = ? AND decision IN ('claim_refused', 'claimed')`
  )
    .bind(nodeId)
    .all<{ source: string; decision: string; reason: string }>();
  return rows.results;
}

const REFUSED: Array<[string, DockerState]> = [
  ['recorded rootless, not reported yet', { recorded: 'rootless', applied: null, problem: null }],
  [
    'recorded rootless, reports the root daemon',
    { recorded: 'rootless', applied: 'root', problem: null },
  ],
  ['recorded root, reports rootless', { recorded: null, applied: 'rootless', problem: null }],
  [
    'recorded rootless, reports a problem',
    { recorded: 'rootless', applied: 'rootless', problem: 'add metadata block: exit status 4' },
  ],
];

describe('the warm claim', () => {
  it.each(REFUSED)('refuses a warm node that is %s, and records why', async (_name, state) => {
    const f = await warmFreshStart();
    await makeWarm(f);
    await setDockerState(f.nodeId, state);

    // No other host can take the run, so the start does not finish; only the record matters.
    await runWarmStart(f, { offline: true }).catch(() => undefined);

    const rows = await taskRunnerRefusals(f.nodeId);
    expect(rows).toContainEqual({
      source: 'task_runner',
      decision: 'claim_refused',
      reason: 'docker_mode_refused',
    });
    expect(rows.map((row) => row.decision)).not.toContain('claimed');
    expect(await placedNodeId(f)).not.toBe(f.nodeId);
    // Liveness: the node is still the warm node the start looked at, and nothing tore it down.
    expect((await lifecycleState(f.nodeId))?.status).toBe('warm');
  });

  it('control: claims a warm rootless node that reports rootless with no problem', async () => {
    const f = await warmFreshStart();
    await makeWarm(f);
    await setDockerState(f.nodeId, { recorded: 'rootless', applied: 'rootless', problem: null });

    await runWarmStart(f);

    expect(await placedNodeId(f)).toBe(f.nodeId);
    expect(await taskRunnerRefusals(f.nodeId)).toEqual(
      expect.arrayContaining([
        { source: 'node_lifecycle', decision: 'claimed', reason: 'warm_node_reused' },
      ])
    );
  });
});

describe('the running-node path', () => {
  it.each(REFUSED)('does not place on a running node that is %s', async (_name, state) => {
    const f = await warmFreshStart();
    await setDockerState(f.nodeId, state);

    await runWarmStart(f, { offline: true }).catch(() => undefined);

    expect(await placedNodeId(f)).not.toBe(f.nodeId);
    const workspaces = await env.DATABASE.prepare(
      'SELECT count(*) AS n FROM workspaces WHERE node_id = ?'
    )
      .bind(f.nodeId)
      .first<{ n: number }>();
    expect(workspaces?.n).toBe(0);
  });

  it.each([
    [
      'a root node from an agent that does not report the mode',
      { recorded: null, applied: null, problem: null },
    ],
    ['a root node that reports root', { recorded: null, applied: 'root', problem: null }],
    [
      'a rootless node that reports rootless',
      { recorded: 'rootless', applied: 'rootless', problem: null },
    ],
  ] as Array<[string, DockerState]>)('control: places on %s', async (_name, state) => {
    const f = await warmFreshStart();
    await setDockerState(f.nodeId, state);

    await runWarmStart(f);

    expect(await placedNodeId(f)).toBe(f.nodeId);
  });
});
