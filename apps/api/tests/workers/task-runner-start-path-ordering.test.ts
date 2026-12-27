/**
 * Outcomes and ordering of the TaskRunner warm start after its round trips were run
 * concurrently and batched (task `2026-12-27-taskrunner-start-path-round-trips`).
 *
 * Everything runs through the real step handlers on real D1, so the status-event predicates,
 * the agent-session upsert and the session-link gate are exercised as production runs them.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TaskRunnerState } from '../../src/durable-objects/task-runner';
import { RoundTripCounter } from './helpers/round-trip-counter';
import {
  type Fixture,
  installRemotes,
  interceptBeforeStatement,
  LATENCY_MS,
  runWarmStart,
  warmFreshStart,
} from './helpers/warm-start';

afterEach(() => {
  if (vi.isMockFunction(globalThis.fetch)) vi.mocked(globalThis.fetch).mockRestore();
});

type StatusEvent = { from_status: string | null; to_status: string; actor_type: string };

async function statusEvents(taskId: string): Promise<StatusEvent[]> {
  const rows = await env.DATABASE.prepare(
    `SELECT from_status, to_status, actor_type FROM task_status_events WHERE task_id = ? ORDER BY created_at, id`
  )
    .bind(taskId)
    .all<StatusEvent>();
  return rows.results;
}

async function runnerState(f: Fixture): Promise<TaskRunnerState> {
  const state = await runInDurableObject(f.stub, (instance) =>
    instance.ctx.storage.get<TaskRunnerState>('state')
  );
  if (!state) throw new Error('TaskRunner state missing');
  return state;
}

/** Run alarms until the runner is about to execute `step` (or has finished). */
async function advanceTo(f: Fixture, step: TaskRunnerState['currentStep']): Promise<void> {
  await runInDurableObject(f.stub, (instance) => instance.ctx.storage.setAlarm(Date.now()));
  for (let i = 0; i < 40; i++) {
    const state = await runnerState(f);
    if (state.currentStep === step || state.completed) return;
    if (state.currentStep === 'workspace_ready' && !state.workspaceReadyReceived) {
      await f.stub.advanceWorkspaceReady('running', null, state.stepResults.workspaceId!);
    }
    await runDurableObjectAlarm(f.stub);
  }
  throw new Error(`Runner never reached ${step}`);
}

function remoteCalls(): string[] {
  return vi.mocked(globalThis.fetch).mock.calls.map(([input, init]) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    return `${request.method} ${new URL(request.url).pathname}`;
  });
}

describe('TaskRunner warm start outcomes', () => {
  it('commits each transition with exactly one status event and persists the agent session', async () => {
    const f = await warmFreshStart();
    const { counter } = await runWarmStart(f);

    const task = await env.DATABASE.prepare(
      'SELECT status, output_branch, workspace_id, chat_session_id FROM tasks WHERE id = ?'
    )
      .bind(f.taskId)
      .first<{
        status: string;
        output_branch: string | null;
        workspace_id: string | null;
        chat_session_id: string | null;
      }>();
    expect(task).toMatchObject({
      status: 'in_progress',
      output_branch: f.branch,
      chat_session_id: f.chatSessionId,
    });
    expect(task?.workspace_id).toBeTruthy();

    // Each batched transition wrote its own event once.
    const events = (await statusEvents(f.taskId)).filter((e) => e.actor_type === 'system');
    expect(events.filter((e) => e.to_status === 'delegated')).toEqual([
      { from_status: 'queued', to_status: 'delegated', actor_type: 'system' },
    ]);
    expect(events.filter((e) => e.to_status === 'in_progress')).toEqual([
      { from_status: 'delegated', to_status: 'in_progress', actor_type: 'system' },
    ]);

    // The upsert wrote the row and its runtime contract in one statement.
    const session = await env.DATABASE.prepare(
      'SELECT status, error_message, runtime_contract_json FROM agent_sessions WHERE workspace_id = ?'
    )
      .bind(task?.workspace_id)
      .first<{ status: string; error_message: string | null; runtime_contract_json: string }>();
    expect(session).toMatchObject({ status: 'running', error_message: null });
    expect(JSON.parse(session!.runtime_contract_json)).toMatchObject({ promptKind: 'task' });

    // The remote work happened: workspace created, agent session created and started, and
    // the output branch created on GitHub.
    const calls = counter.trips.filter((t) => t.kind === 'fetch').map((t) => t.detail);
    expect(calls).toContain('vm POST /workspaces');
    expect(calls.some((c) => /^vm POST \/workspaces\/[^/]+\/agent-sessions$/.test(c))).toBe(true);
    expect(calls.some((c) => /^vm POST .*\/agent-sessions\/[^/]+\/start$/.test(c))).toBe(true);
    expect(calls.some((c) => /^github POST .*\/git\/refs$/.test(c))).toBe(true);
  });
});

describe('TaskRunner start-path compare-and-sets record no event when they lose', () => {
  it('writes no queued→delegated event when another writer delegated the task first', async () => {
    const f = await warmFreshStart();
    installRemotes(new RoundTripCounter(LATENCY_MS), f.nodeId);
    await advanceTo(f, 'workspace_creation');
    // Another writer delegates the task at a different instant, immediately before the
    // runner's own transition batch reaches D1.
    const competing = await interceptBeforeStatement(f, /SET status = 'delegated'/, () =>
      env.DATABASE.prepare(
        "UPDATE tasks SET status = 'delegated', updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?"
      )
        .bind(f.taskId)
        .run()
    );

    await runDurableObjectAlarm(f.stub);

    expect(competing.fired()).toBe(true);
    const events = await statusEvents(f.taskId);
    expect(events.filter((e) => e.to_status === 'delegated')).toEqual([]);
    // The runner converged on the other writer's delegation (its own UPDATE changed nothing,
    // so its event predicate found no row stamped with its instant), then carried on.
    const task = await env.DATABASE.prepare('SELECT status FROM tasks WHERE id = ?')
      .bind(f.taskId)
      .first<{ status: string }>();
    expect(task?.status).toBe('delegated');
    expect((await runnerState(f)).currentStep).toBe('workspace_dispatch');
  });

  it('writes no delegated→in_progress event when another runner already committed the handoff', async () => {
    const f = await warmFreshStart();
    installRemotes(new RoundTripCounter(LATENCY_MS), f.nodeId);
    await advanceTo(f, 'agent_session');
    await env.DATABASE.prepare(
      "UPDATE tasks SET status = 'in_progress', started_at = '2000-01-01T00:00:00.000Z' WHERE id = ?"
    )
      .bind(f.taskId)
      .run();

    await advanceTo(f, 'running');

    const events = await statusEvents(f.taskId);
    expect(events.filter((e) => e.to_status === 'in_progress')).toEqual([]);
    // Control: this runner's own delegation was recorded, so events were being written.
    expect(events.filter((e) => e.to_status === 'delegated')).toHaveLength(1);
    const task = await env.DATABASE.prepare('SELECT status, started_at FROM tasks WHERE id = ?')
      .bind(f.taskId)
      .first<{ status: string; started_at: string }>();
    expect(task).toEqual({ status: 'in_progress', started_at: '2000-01-01T00:00:00.000Z' });
  });
});

describe('TaskRunner bookkeeping waits for the session link', () => {
  it('writes no output branch and creates no remote branch when the session link is refused', async () => {
    const f = await warmFreshStart();
    installRemotes(new RoundTripCounter(LATENCY_MS), f.nodeId);
    await advanceTo(f, 'workspace_creation');
    // After the workspace is claimed, the task row is bound to another conversation just
    // before session linking writes, so linking refuses with a conflicting linkage.
    const competing = await interceptBeforeStatement(
      f,
      /^UPDATE workspaces SET chat_session_id = \?/,
      () =>
        env.DATABASE.prepare('UPDATE tasks SET chat_session_id = ? WHERE id = ?')
          .bind(`other-session-${f.taskId}`, f.taskId)
          .run()
    );

    await runDurableObjectAlarm(f.stub);

    expect(competing.fired()).toBe(true);
    const task = await env.DATABASE.prepare(
      'SELECT output_branch, error_message FROM tasks WHERE id = ?'
    )
      .bind(f.taskId)
      .first<{ output_branch: string | null; error_message: string | null }>();
    expect(task?.output_branch).toBeNull();
    const calls = remoteCalls();
    // The installation token is minted inside the ensure, after its write gate, so a refused
    // link stops every GitHub call, not only the ref create.
    expect(calls.filter((c) => c.includes('/repos/') || c.includes('/access_tokens'))).toEqual([]);
    // Liveness: the step reached the link and it was the link that refused (the happy-path
    // test proves the same fixture does create the branch when the link succeeds).
    expect(task?.error_message ?? '').toContain('conflicting session/workspace linkage');
  });
});
