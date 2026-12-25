/**
 * Shadow memory predictions through the real dispatch path: MCP `dispatch_task` against real D1,
 * the real TaskRunner Durable Object, and the predictions it records in `waitUntil`. The only
 * control is that the runner's first alarm is held, so nothing but the dispatch can change the task.
 *
 * "Shadow only" is checked against what was captured at the dispatch itself: the task row before
 * the runner started, and the runner's whole stored state and alarm the moment `start()` returned.
 */
import { env, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type {
  StartTaskInput,
  TaskRunner,
  TaskRunnerState,
} from '../../src/durable-objects/task-runner';
import type { Env } from '../../src/env';
import type { McpTokenData } from '../../src/routes/mcp/_helpers';
import { handleDispatchTask } from '../../src/routes/mcp/dispatch-tool';
import * as projectHelpers from '../../src/routes/projects/_helpers';
import { __resetAdminSettingsCacheForTest } from '../../src/services/admin-settings-resolution';
import { projectHistoryV1, rulesV1 } from '../../src/services/memory-prediction/predictors';
import * as shadow from '../../src/services/memory-prediction/shadow';
import { ensurePoolsWithStarterMachines } from '../helpers/capacity-pool-picks';
import {
  seedInstallation,
  seedProject,
  seedTask,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';

const testEnv = env as unknown as Env;
const SWITCH = 'operations.memoryPredictionShadowEnabled';
const TIMEOUT = 'operations.memoryPredictionTimeoutMs';
/** Generous: the recorder does several D1 round trips and CI runners are shared. */
const WAIT = { timeout: 10_000 };
let counter = 0;

interface CapturedStart {
  input: StartTaskInput;
  taskRow: string;
  /** The runner's stored state and first alarm when `start()` returned. */
  state: string;
  alarm: number | null;
}

async function taskRowJson(taskId: string): Promise<string> {
  return JSON.stringify(
    await env.DATABASE.prepare('SELECT * FROM tasks WHERE id = ?').bind(taskId).first()
  );
}

async function predictionRows(taskId: string) {
  const { results } = await env.DATABASE.prepare(
    'SELECT * FROM task_memory_predictions WHERE task_id = ? ORDER BY predictor'
  )
    .bind(taskId)
    .all<Record<string, unknown>>();
  return results;
}

/** Production env, except the runner's first alarm is held and its exact start input is kept. */
function capturingEnv(captured: CapturedStart[], onStarted?: () => void): Env {
  return {
    ...testEnv,
    TASK_RUNNER: {
      idFromName: (name: string) => testEnv.TASK_RUNNER.idFromName(name),
      get: (id: DurableObjectId) => ({
        start: async (input: StartTaskInput) => {
          const before = {
            input: structuredClone(input),
            taskRow: await taskRowJson(input.taskId),
          };
          await runInDurableObject(
            testEnv.TASK_RUNNER.get(id) as DurableObjectStub<TaskRunner>,
            async (instance) => {
              await instance.start(input);
              onStarted?.();
              const alarm = await instance.ctx.storage.getAlarm();
              await instance.ctx.storage.deleteAlarm();
              const state = JSON.stringify(await instance.ctx.storage.get('state'));
              captured.push({ ...before, state, alarm });
            }
          );
        },
      }),
    } as unknown as Env['TASK_RUNNER'],
  };
}

interface DispatchOptions {
  description?: string;
  /** Working-set peaks, one per workspace, of a finished task already in the project. */
  finishedPeaksGb?: number[];
  onStarted?: () => void;
}

async function seedFinishedTask(id: string, projectId: string, userId: string, peaksGb: number[]) {
  await seedTask(id, projectId, userId, { status: 'completed' });
  for (const [index, gb] of peaksGb.entries()) {
    const workspaceId = `${id}-workspace-${index}`;
    await seedWorkspace(workspaceId, null, userId, { projectId, status: 'deleted' });
    await env.DATABASE.prepare(
      `INSERT INTO workspace_resource_summaries
         (id, project_id, workspace_id, task_id, source_version, started_at, ended_at, sample_count,
          memory_working_set_peak_bytes, completeness_json, summary_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 0, 1, 1, ?, '{}', '{}', 0, 0)`
    )
      .bind(`${id}-summary-${index}`, projectId, workspaceId, id, gb * 1024 ** 3)
      .run();
  }
}

async function dispatch({
  description = 'Implement the zebra parser',
  finishedPeaksGb,
  onStarted,
}: DispatchOptions = {}) {
  counter += 1;
  const suffix = `memory-shadow-${Date.now().toString(36)}-${counter}`;
  const userId = `user-${suffix}`;
  const projectId = `project-${suffix}`;
  const parentTaskId = `parent-${suffix}`;
  const now = new Date().toISOString();
  await seedUser(userId, { githubId: `gh-${suffix}`, email: `${suffix}@example.com` });
  await seedInstallation(`installation-${suffix}`, userId, {
    installationIdValue: `external-${suffix}`,
  });
  await seedProject(projectId, userId, `installation-${suffix}`, { repository: `acme/${suffix}` });
  await env.DATABASE.batch([
    env.DATABASE.prepare(
      `UPDATE projects SET default_provider = 'hetzner', default_location = 'nbg1',
              default_vm_size = 'small', default_branch = 'main', default_agent_type = 'opencode'
        WHERE id = ?`
    ).bind(projectId),
    env.DATABASE.prepare(
      `INSERT INTO credentials (id, user_id, project_id, provider, credential_type, credential_kind,
                                is_active, encrypted_token, iv, created_at, updated_at)
       VALUES (?, ?, ?, 'hetzner', 'cloud-provider', 'api-key', 1, ?, ?, ?, ?)`
    ).bind(`credential-${suffix}`, userId, projectId, `token-${suffix}`, `iv-${suffix}`, now, now),
  ]);
  await ensurePoolsWithStarterMachines(drizzle(env.DATABASE, { schema }) as never, {
    userId,
    projectId,
    includeInstallation: false,
    owner: { userId, projectId },
  });
  await seedTask(parentTaskId, projectId, userId, { status: 'in_progress' });
  if (finishedPeaksGb)
    await seedFinishedTask(`finished-${suffix}`, projectId, userId, finishedPeaksGb);
  const token: McpTokenData = {
    taskId: parentTaskId,
    projectId,
    userId,
    workspaceId: `workspace-${parentTaskId}`,
    createdAt: now,
  };
  const captured: CapturedStart[] = [];
  const response = await handleDispatchTask(
    1,
    { description },
    token,
    capturingEnv(captured, onStarted)
  );
  expect(response.error).toBeUndefined();
  expect(captured).toHaveLength(1);
  return captured[0]!;
}

/** Nothing the dispatch decided differs from what it was before the runner started. */
async function expectDispatchUnchanged({ input, taskRow, ...started }: CapturedStart) {
  expect(await taskRowJson(input.taskId)).toBe(taskRow);
  const stub = env.TASK_RUNNER.get(
    env.TASK_RUNNER.idFromName(input.taskId)
  ) as DurableObjectStub<TaskRunner>;
  const state = await runInDurableObject(stub, (_instance, ctx) =>
    ctx.storage.get<TaskRunnerState>('state')
  );
  expect(JSON.stringify(state)).toBe(started.state);
  // Due at once. The runtime moves an alarm that is already due to its own clock, a moment later.
  expect(started.alarm).toBeGreaterThanOrEqual(state!.createdAt);
  expect(started.alarm).toBeLessThan(state!.createdAt + 10_000);
  expect(input.config.resolvedReservation?.memoryMb).toBeGreaterThan(0);
  expect(JSON.stringify(state?.config)).toBe(JSON.stringify(input.config));
  expect(state).toMatchObject({
    currentStep: 'node_selection',
    retryCount: 0,
    completed: false,
    stepResults: { nodeId: null, workspaceId: null },
  });
}

beforeEach(() => {
  vi.spyOn(projectHelpers, 'requireRepositoryOwnerAccess').mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await env.DATABASE.prepare('DELETE FROM platform_settings WHERE key IN (?, ?)')
    .bind(SWITCH, TIMEOUT)
    .run();
  __resetAdminSettingsCacheForTest();
});

describe('shadow memory predictions at dispatch', () => {
  it('records the prediction with the real request, and changes nothing about the task', async () => {
    const start = await dispatch();
    const { taskId, config } = start.input;

    const rows = await vi.waitFor(async () => {
      const found = await predictionRows(taskId);
      expect(found).toHaveLength(1);
      return found;
    }, WAIT);

    // A new project has no history, so only the rules can predict.
    expect(rows[0]).toMatchObject({
      predictor: 'rules-v1',
      p_4_to_8gb: 0.8,
      is_subtask: 1,
      requested_memory_mb: config.resolvedReservation!.memoryMb,
      requested_memory_source: config.resolvedReservation!.source,
    });
    expect(JSON.stringify(rows)).not.toContain('zebra');
    await expectDispatchUnchanged(start);

    // The row goes with its task.
    await env.DATABASE.prepare('DELETE FROM tasks WHERE id = ?').bind(taskId).run();
    expect(await predictionRows(taskId)).toEqual([]);
  });

  it('a failing predictor leaves the dispatch alone and is logged', async () => {
    vi.spyOn(rulesV1, 'predict').mockImplementation(() => {
      throw new Error('predictor broke');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const start = await dispatch();

    await vi.waitFor(
      () => expect(JSON.stringify(warn.mock.calls)).toContain('memory_prediction.predictor_failed'),
      WAIT
    );
    expect(await predictionRows(start.input.taskId)).toEqual([]);
    await expectDispatchUnchanged(start);
  });

  it('predicts from the real task text and the project history', async () => {
    // Light words win over "subtask", so this bucket can only come from the description.
    const start = await dispatch({
      description: 'Explain the zebra parser',
      finishedPeaksGb: [3, 2],
    });

    const rows = await vi.waitFor(async () => {
      const found = await predictionRows(start.input.taskId);
      expect(found).toHaveLength(2);
      return found;
    }, WAIT);
    expect(rows[0]).toMatchObject({ predictor: 'project-history-v1', sample_count: 1 });
    expect(rows[0]!.p_2_to_4gb).toBeCloseTo(1.5 / 3.5, 10);
    expect(rows[1]).toMatchObject({ predictor: 'rules-v1', p_1_to_2gb: 0.8 });
    await expectDispatchUnchanged(start);
  });

  it('dispatch does not wait for a predictor that never answers', async () => {
    await env.DATABASE.prepare('INSERT INTO platform_settings (key, value) VALUES (?, ?)')
      .bind(TIMEOUT, '1000')
      .run();
    __resetAdminSettingsCacheForTest();
    vi.spyOn(projectHistoryV1, 'predict').mockImplementation(() => new Promise(() => {}));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const gaveUp = () =>
      JSON.stringify(warn.mock.calls).includes('memory_prediction.shadow_failed');
    let gaveUpBeforeStartReturned: boolean | undefined;

    const start = await dispatch({
      onStarted: () => {
        gaveUpBeforeStartReturned = gaveUp();
      },
    });

    // The prediction runs into its deadline, and `start()` had returned before that.
    await vi.waitFor(() => expect(gaveUp()).toBe(true), WAIT);
    expect(gaveUpBeforeStartReturned).toBe(false);
    expect(await predictionRows(start.input.taskId)).toEqual([]);
    await expectDispatchUnchanged(start);
  });

  it('the switch stops the rows, and the dispatch is the same without them', async () => {
    await env.DATABASE.prepare('INSERT INTO platform_settings (key, value) VALUES (?, ?)')
      .bind(SWITCH, 'false')
      .run();
    __resetAdminSettingsCacheForTest();
    const record = vi.spyOn(shadow, 'recordShadowMemoryPredictions');

    const start = await dispatch();

    // The recorder ran to its end, so the missing rows are the switch and not a lost call.
    expect(record).toHaveBeenCalledTimes(1);
    await record.mock.results[0]!.value;
    expect(await predictionRows(start.input.taskId)).toEqual([]);
    await expectDispatchUnchanged(start);
  });

  it('starting the same task again records nothing new', async () => {
    const start = await dispatch();
    const { taskId } = start.input;
    await vi.waitFor(async () => expect(await predictionRows(taskId)).toHaveLength(1), WAIT);
    const record = vi.spyOn(shadow, 'recordShadowMemoryPredictions');

    const stub = env.TASK_RUNNER.get(
      env.TASK_RUNNER.idFromName(taskId)
    ) as DurableObjectStub<TaskRunner>;
    await runInDurableObject(stub, async (instance) => {
      await instance.start(start.input);
      await instance.ctx.storage.deleteAlarm();
    });

    expect(record).not.toHaveBeenCalled();
    await expectDispatchUnchanged(start);
  });
});
