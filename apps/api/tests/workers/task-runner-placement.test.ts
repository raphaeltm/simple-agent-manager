/**
 * TaskRunner placement through the real `startTaskRunnerDO` and the real TaskRunner (Miniflare).
 *
 * The Worker resolves a location hint from the admin setting and the D1 primary's reported
 * region, creates the stub with it, and hands the runner its placement facts; the runner then
 * measures D1 round trips from inside the object and stores the median in
 * `lifecycle_phase_timings` (operation `runner_placement`). Only the D1 primary's region (local D1
 * reports none) and the Cloudflare trace endpoint are doubled.
 */
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TaskRunner } from '../../src/durable-objects/task-runner';
import type { Env } from '../../src/env';
import { runWithRequestColo } from '../../src/lib/request-colo';
import { invalidateAdminSettings, updateAdminSettings } from '../../src/services/admin-settings';
import { startTaskRunnerDO } from '../../src/services/task-runner-do';
import { seedInstallation, seedProject, seedTask, seedUser } from './helpers/seed-d1';

const bindings = env as unknown as Env;
const USER = 'user-placement-001';
const PROJECT = 'proj-placement-001';

/** The real D1 binding, except that a primary `SELECT 1` reports `region` as D1 does in production. */
function d1WithPrimaryRegion(database: D1Database, region: string): D1Database {
  return {
    prepare: (query: string) => {
      const statement = database.prepare(query);
      if (query !== 'SELECT 1 AS one') return statement;
      return {
        ...statement,
        bind: statement.bind.bind(statement),
        run: async () => {
          const result = await statement.run();
          return {
            ...result,
            meta: { ...result.meta, served_by_region: region, served_by_primary: true },
          };
        },
      } as unknown as D1PreparedStatement;
    },
    batch: database.batch.bind(database),
    exec: database.exec.bind(database),
    dump: database.dump.bind(database),
    withSession: database.withSession.bind(database),
  } as D1Database;
}

/** The real TaskRunner namespace, recording the options each stub is created with. */
function recordingTaskRunner(namespace: DurableObjectNamespace) {
  const options: (DurableObjectNamespaceGetDurableObjectOptions | undefined)[] = [];
  const recording = {
    idFromName: (name: string) => namespace.idFromName(name),
    get: (id: DurableObjectId, opts?: DurableObjectNamespaceGetDurableObjectOptions) => {
      options.push(opts);
      return namespace.get(id, opts);
    },
  } as unknown as DurableObjectNamespace;
  return { recording, options };
}

function startInput(taskId: string) {
  return {
    taskId,
    projectId: PROJECT,
    userId: USER,
    vmSize: 'medium' as const,
    vmLocation: 'nbg1' as const,
    branch: 'main',
    taskTitle: 'Placement probe',
    repository: 'test-org/test-repo',
    installationId: 'inst-placement-001',
    chatSessionId: `chat-${taskId}`,
    resolvedReservation: {
      cpuMillis: 500,
      memoryMb: 512,
      diskMb: 1024,
      exclusiveNode: false,
      source: 'task' as const,
      sourceId: taskId,
      version: 1,
    },
  };
}

async function setPlacementSettings(changes: { name: string; value: unknown }[]): Promise<void> {
  const actor = crypto.randomUUID();
  await seedUser(actor);
  const revision = await bindings.DATABASE.prepare(
    'SELECT revision FROM admin_settings_revision WHERE singleton = 1'
  ).first<{ revision: number }>();
  await updateAdminSettings(bindings, {
    actorUserId: actor,
    expectedRevision: revision?.revision ?? 0,
    changes: changes as never,
  });
  invalidateAdminSettings(bindings);
}

async function placementRows(taskId: string) {
  const { results } = await bindings.DATABASE.prepare(
    `SELECT operation, phase, outcome, duration_ms, project_id, task_id FROM lifecycle_phase_timings
      WHERE task_id = ? AND operation = 'runner_placement'`
  )
    .bind(taskId)
    .all<Record<string, unknown>>();
  return results;
}

async function waitForPlacementRow(taskId: string) {
  for (let i = 0; i < 50; i++) {
    const rows = await placementRows(taskId);
    if (rows.length > 0) return rows;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return placementRows(taskId);
}

async function startWith(taskId: string, region = 'ENAM') {
  await seedTask(taskId, PROJECT, USER, { status: 'delegated', executionStep: 'node_selection' });
  const { recording, options } = recordingTaskRunner(bindings.TASK_RUNNER);
  const scoped = {
    ...bindings,
    DATABASE: d1WithPrimaryRegion(bindings.DATABASE, region),
    TASK_RUNNER: recording,
  } as Env;
  await startTaskRunnerDO(scoped, startInput(taskId));
  const stub = bindings.TASK_RUNNER.get(
    bindings.TASK_RUNNER.idFromName(taskId)
  ) as DurableObjectStub<TaskRunner>;
  // The start path under test ends at the committed start; keep the first step from running.
  await runInDurableObject(stub, (instance) => instance.ctx.storage.deleteAlarm());
  return { options };
}

beforeEach(async () => {
  await seedUser(USER);
  await seedInstallation('inst-placement-001', USER);
  await seedProject(PROJECT, USER, 'inst-placement-001');
  await bindings.DATABASE.prepare(
    "DELETE FROM platform_settings WHERE key LIKE 'taskRunner.%'"
  ).run();
  invalidateAdminSettings(bindings);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `https://api.${bindings.BASE_DOMAIN}/cdn-cgi/trace`) {
      return new Response('fl=1\nh=api\ncolo=IAD\nloc=US\n');
    }
    return new Response('unexpected', { status: 599 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TaskRunner placement near the D1 primary', () => {
  it('creates a new runner in the D1 primary region by default and records its round trip', async () => {
    const { options } = await startWith('task-placement-auto', 'ENAM');
    expect(options).toEqual([{ locationHint: 'enam' }]);
    const rows = await waitForPlacementRow('task-placement-auto');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      operation: 'runner_placement',
      phase: 'd1_round_trip',
      outcome: 'success',
      project_id: PROJECT,
      task_id: 'task-placement-auto',
    });
    expect(Number(rows[0]?.duration_ms)).toBeGreaterThanOrEqual(0);
  });

  it('follows a different primary region on another installation', async () => {
    const { options } = await startWith('task-placement-wnam', 'WNAM');
    expect(options).toEqual([{ locationHint: 'wnam' }]);
  });

  it('passes no hint when the primary region has no matching hint', async () => {
    const { options } = await startWith('task-placement-unmapped', 'MARS');
    expect(options).toEqual([undefined]);
    // The start itself still committed, and was still measured.
    expect(await waitForPlacementRow('task-placement-unmapped')).toHaveLength(1);
  });

  it('passes no hint when the setting is none, which is the old placement', async () => {
    await setPlacementSettings([{ name: 'taskRunner.locationHint', value: 'none' }]);
    const { options } = await startWith('task-placement-none', 'ENAM');
    expect(options).toEqual([undefined]);
    expect(await waitForPlacementRow('task-placement-none')).toHaveLength(1);
  });

  it('forces the region named by the setting over the derived one', async () => {
    await setPlacementSettings([{ name: 'taskRunner.locationHint', value: 'weur' }]);
    const { options } = await startWith('task-placement-explicit', 'ENAM');
    expect(options).toEqual([{ locationHint: 'weur' }]);
  });

  it('records nothing when the measurement is turned off, and still places the runner', async () => {
    await setPlacementSettings([{ name: 'taskRunner.placementProbeSamples', value: 0 }]);
    const { options } = await startWith('task-placement-noprobe', 'ENAM');
    expect(options).toEqual([{ locationHint: 'enam' }]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await placementRows('task-placement-noprobe')).toEqual([]);
  });

  it('logs what it measured: the object colo, each sample, and the caller-supplied facts', async () => {
    await setPlacementSettings([{ name: 'taskRunner.placementProbeSamples', value: 4 }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    // The caller's colo comes from the Worker request the start runs under.
    const request = new Request('https://api.example.test/', {
      cf: { colo: 'LHR' },
    } as RequestInit);
    await runWithRequestColo(request, () => startWith('task-placement-log', 'ENAM'));
    expect(await waitForPlacementRow('task-placement-log')).toHaveLength(1);
    const probe = lines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find(
        (entry) =>
          entry?.event === 'task_runner.placement_probe' ||
          entry?.message === 'task_runner.placement_probe'
      );
    expect(probe).toMatchObject({
      taskId: 'task-placement-log',
      operation: 'start',
      objectColo: 'IAD',
      callerColo: 'LHR',
      locationHint: 'enam',
      hintSource: 'd1-primary',
    });
    expect(probe?.roundTripsMs).toHaveLength(4);
  });

  it('still records the round trip when the colo cannot be read', async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      throw new Error('network connection lost');
    });
    await startWith('task-placement-nocolo', 'ENAM');
    expect(await waitForPlacementRow('task-placement-nocolo')).toHaveLength(1);
  });

  it('starts with no hint and no measurement when the settings cannot be read', async () => {
    // A primary that reports its region, so a fallback to `auto` would show as a hint.
    const real = d1WithPrimaryRegion(bindings.DATABASE, 'ENAM');
    const failingSettings = {
      ...real,
      prepare: (query: string) => {
        if (/platform_settings|admin_settings_revision/.test(query)) {
          throw new Error('D1_ERROR: settings unavailable');
        }
        return real.prepare(query);
      },
      batch: real.batch.bind(real),
      exec: real.exec.bind(real),
      dump: real.dump.bind(real),
      withSession: real.withSession.bind(real),
    } as unknown as D1Database;
    await seedTask('task-placement-nosettings', PROJECT, USER, {
      status: 'delegated',
      executionStep: 'node_selection',
    });
    invalidateAdminSettings({ ...bindings, DATABASE: failingSettings } as Env);
    const { recording, options } = recordingTaskRunner(bindings.TASK_RUNNER);
    await startTaskRunnerDO(
      { ...bindings, DATABASE: failingSettings, TASK_RUNNER: recording } as Env,
      startInput('task-placement-nosettings')
    );
    const stub = bindings.TASK_RUNNER.get(
      bindings.TASK_RUNNER.idFromName('task-placement-nosettings')
    ) as DurableObjectStub<TaskRunner>;
    // Liveness: the start committed.
    const state = await runInDurableObject(stub, async (instance) => {
      await instance.ctx.storage.deleteAlarm();
      return instance.ctx.storage.get('state');
    });
    expect(state).toBeTruthy();
    expect(options).toEqual([undefined]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await placementRows('task-placement-nosettings')).toEqual([]);
  });
});
