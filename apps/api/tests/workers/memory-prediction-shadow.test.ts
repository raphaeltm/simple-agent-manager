/**
 * Shadow memory predictions through the real dispatch path: MCP `dispatch_task` against real D1,
 * the real TaskRunner Durable Object, and the predictions it records in `waitUntil`. The only
 * control is that the runner's first alarm is held, so nothing but the dispatch can change the task.
 *
 * "Shadow only" is checked against the state captured before the runner started: the task row, the
 * runner's stored config (request, reservation, placement selection) and its step.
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
import { seedInstallation, seedProject, seedTask, seedUser } from './helpers/seed-d1';

const testEnv = env as unknown as Env;
const SWITCH = 'operations.memoryPredictionShadowEnabled';
const DESCRIPTION = 'Implement the zebra parser';
let counter = 0;

interface CapturedStart {
  input: StartTaskInput;
  taskRow: string;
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
function capturingEnv(captured: CapturedStart[]): Env {
  return {
    ...testEnv,
    TASK_RUNNER: {
      idFromName: (name: string) => testEnv.TASK_RUNNER.idFromName(name),
      get: (id: DurableObjectId) => ({
        start: async (input: StartTaskInput) => {
          captured.push({
            input: structuredClone(input),
            taskRow: await taskRowJson(input.taskId),
          });
          await runInDurableObject(
            testEnv.TASK_RUNNER.get(id) as DurableObjectStub<TaskRunner>,
            async (instance) => {
              await instance.start(input);
              await instance.ctx.storage.deleteAlarm();
            }
          );
        },
      }),
    } as unknown as Env['TASK_RUNNER'],
  };
}

async function dispatch() {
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
    { description: DESCRIPTION },
    token,
    capturingEnv(captured)
  );
  expect(response.error).toBeUndefined();
  expect(captured).toHaveLength(1);
  return captured[0]!;
}

/** Nothing the dispatch decided differs from what it was before the runner started. */
async function expectDispatchUnchanged({ input, taskRow }: CapturedStart) {
  expect(await taskRowJson(input.taskId)).toBe(taskRow);
  const stub = env.TASK_RUNNER.get(
    env.TASK_RUNNER.idFromName(input.taskId)
  ) as DurableObjectStub<TaskRunner>;
  const state = await runInDurableObject(stub, (_instance, ctx) =>
    ctx.storage.get<TaskRunnerState>('state')
  );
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
  await env.DATABASE.prepare('DELETE FROM platform_settings WHERE key = ?').bind(SWITCH).run();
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
    });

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

    await vi.waitFor(() =>
      expect(JSON.stringify(warn.mock.calls)).toContain('memory_prediction.predictor_failed')
    );
    expect(await predictionRows(start.input.taskId)).toEqual([]);
    await expectDispatchUnchanged(start);
  });

  it('dispatch does not wait for a predictor that never answers', async () => {
    const hung = vi
      .spyOn(projectHistoryV1, 'predict')
      .mockImplementation(() => new Promise(() => {}));

    const start = await dispatch();

    await vi.waitFor(() => expect(hung).toHaveBeenCalledTimes(1));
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
    await vi.waitFor(async () => expect(await predictionRows(taskId)).toHaveLength(1));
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
