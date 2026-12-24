/**
 * Shadow memory predictions: the predictors, the recorder against the shipped migration on a real
 * SQL engine, and the retention purge through the real daily job. The dispatch path that calls the
 * recorder is covered in tests/workers/memory-prediction-shadow.test.ts.
 */
import Database from 'better-sqlite3';
import { is } from 'drizzle-orm';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { StartTaskInput } from '../../../src/durable-objects/task-runner';
import type { Env } from '../../../src/env';
import { log } from '../../../src/lib/logger';
import { runOperationsTelemetryRetention } from '../../../src/scheduled/operations-telemetry-retention';
import { __resetAdminSettingsCacheForTest } from '../../../src/services/admin-settings-resolution';
import {
  HISTORY_V1_FINISHED_TASKS,
  HISTORY_V1_NEWEST_TASKS,
  memoryBucketIndex,
  type MemoryPredictionInput,
  type MemoryPredictor,
  projectHistoryV1,
  rulesV1,
} from '../../../src/services/memory-prediction/predictors';
import {
  RECENT_PEAKS_SQL,
  recordShadowMemoryPredictions,
} from '../../../src/services/memory-prediction/shadow';
import {
  applySqliteMigration,
  createDeclaredIndexes,
  createSchemaTables,
  createSqliteD1,
} from '../../helpers/sqlite-d1';

const GB = 1024 ** 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const PROMPT = 'Please implement the zebra parser';

function facts(overrides: Partial<MemoryPredictionInput> = {}): MemoryPredictionInput {
  return { title: '', prompt: '', isSubtask: false, recentPeaks: [], ...overrides };
}

async function topBucket(predictor: MemoryPredictor, input: MemoryPredictionInput) {
  const { distribution } = (await predictor.predict(input))!;
  expect(distribution.reduce((sum, p) => sum + p, 0)).toBeCloseTo(1, 10);
  return distribution.indexOf(Math.max(...distribution));
}

describe('memoryBucketIndex', () => {
  it('includes each upper bound in its own bucket, as the offline labels did', () => {
    expect([1, GB, GB + 1, 2 * GB, 4 * GB, 4 * GB + 1, 8 * GB, 8 * GB + 1].map(memoryBucketIndex))
      // prettier-ignore
      .toEqual([0, 0, 1, 1, 2, 3, 3, 4]);
  });
});

describe('rules-v1', () => {
  it.each([
    ['light words only', facts({ title: 'Triage', prompt: 'explain the error' }), 1],
    ['light words in a subtask', facts({ prompt: 'read-only review', isSubtask: true }), 1],
    ['a heavy word beats a light one', facts({ prompt: 'investigate, then implement' }), 3],
    ['a heavy word in the title', facts({ title: 'Docker cleanup' }), 3],
    ['a subtask with neither', facts({ prompt: 'tidy the names', isSubtask: true }), 3],
    ['neither', facts({ prompt: 'tidy the names' }), 2],
    ['part of a word does not count', facts({ prompt: 'rebuilding statuses' }), 2],
    ['the reference quirk: " /do" alone is not heavy', facts({ prompt: 'use /do' }), 2],
  ])('%s', async (_name, input, bucket) => {
    expect(await topBucket(rulesV1, input)).toBe(bucket);
  });
});

describe('project-history-v1', () => {
  const peaks = (count: number, gb: number, isSubtask: boolean) =>
    Array.from({ length: count }, () => ({ peakBytes: gb * GB, isSubtask }));

  it('makes no prediction for a project with no history', () => {
    expect(projectHistoryV1.predict(facts())).toBeNull();
  });

  it('uses tasks of the same kind when there are enough of them', async () => {
    const recentPeaks = [...peaks(10, 6, true), ...peaks(30, 1.5, false)];
    expect(await topBucket(projectHistoryV1, facts({ recentPeaks, isSubtask: true }))).toBe(3);
    expect(await topBucket(projectHistoryV1, facts({ recentPeaks, isSubtask: false }))).toBe(1);
    expect(projectHistoryV1.predict(facts({ recentPeaks, isSubtask: true }))).toMatchObject({
      sampleCount: 10,
    });
  });

  it('falls back to the whole project below that', () => {
    const recentPeaks = [...peaks(9, 6, true), ...peaks(30, 1.5, false)];
    expect(projectHistoryV1.predict(facts({ recentPeaks, isSubtask: true }))).toEqual({
      distribution: [0.5, 30.5, 0.5, 9.5, 0.5].map((count) => count / 41.5),
      sampleCount: 39,
    });
  });
});

describe('recordShadowMemoryPredictions', () => {
  let sqlite: Database.Database;
  let env: Env;
  let writes: string[];

  beforeEach(() => {
    __resetAdminSettingsCacheForTest();
    sqlite = new Database(':memory:');
    const tables = Object.values(schema).filter(
      (value): value is SQLiteTable =>
        is(value, SQLiteTable) && value !== schema.taskMemoryPredictions
    );
    createSchemaTables(sqlite, tables);
    createDeclaredIndexes(sqlite, tables);
    applySqliteMigration(
      sqlite,
      new URL('../../../src/db/migrations/0279_task_memory_predictions.sql', import.meta.url)
    );
    writes = [];
    const db = createSqliteD1(sqlite);
    const prepare = db.prepare.bind(db);
    db.prepare = (query: string) => {
      if (/^\s*(INSERT|UPDATE|DELETE)/i.test(query)) writes.push(query);
      return prepare(query);
    };
    env = { DATABASE: db } as unknown as Env;
    addTask('task', 'project', { status: 'queued' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  function addTask(
    id: string,
    projectId: string,
    options: { status?: string; parent?: string; createdAt?: string; peaksGb?: number[] } = {}
  ) {
    sqlite
      .prepare(
        `INSERT INTO tasks (id, project_id, status, parent_task_id, created_at) VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        id,
        projectId,
        options.status ?? 'completed',
        options.parent ?? null,
        options.createdAt ?? '2026-12-01T00:00:00.000Z'
      );
    for (const [index, gb] of (options.peaksGb ?? []).entries())
      sqlite
        .prepare(
          `INSERT INTO workspace_resource_summaries (id, project_id, workspace_id, task_id, memory_working_set_peak_bytes, memory_peak_bytes)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(`${id}-${index}`, projectId, `${id}-ws-${index}`, id, gb * GB, 40 * GB);
  }

  function setSetting(name: string, value: unknown) {
    sqlite
      .prepare('INSERT INTO platform_settings (key, value, updated_at) VALUES (?, ?, 0)')
      .run(name, JSON.stringify(value));
  }

  function startInput(config: Record<string, unknown> = {}): StartTaskInput {
    return {
      taskId: 'task',
      projectId: 'project',
      userId: 'user',
      config: {
        taskTitle: 'Zebra parser',
        taskDescription: PROMPT,
        resolvedReservation: { memoryMb: 3072, source: 'project' },
        ...config,
      },
    } as unknown as StartTaskInput;
  }

  const rows = () =>
    sqlite.prepare('SELECT * FROM task_memory_predictions ORDER BY predictor').all() as Array<
      Record<string, unknown>
    >;

  it('writes every prediction with one statement, and no text from the task', async () => {
    addTask('done', 'project', { peaksGb: [3] });

    await recordShadowMemoryPredictions(env, startInput());

    expect(writes).toHaveLength(1);
    expect(rows()).toEqual([
      expect.objectContaining({
        task_id: 'task',
        predictor: 'project-history-v1',
        sample_count: 1,
        requested_memory_mb: 3072,
        requested_memory_source: 'project',
      }),
      expect.objectContaining({
        predictor: 'rules-v1',
        p_4_to_8gb: 0.8,
        sample_count: null,
        is_subtask: 0,
      }),
    ]);
    expect(JSON.stringify(rows()).toLowerCase()).not.toContain('zebra');
  });

  it('takes the subtask flag from the task row and tolerates a missing reservation', async () => {
    sqlite.prepare(`UPDATE tasks SET parent_task_id = 'parent' WHERE id = 'task'`).run();

    await recordShadowMemoryPredictions(env, startInput({ resolvedReservation: null }));

    expect(rows()).toEqual([
      expect.objectContaining({ predictor: 'rules-v1', is_subtask: 1, requested_memory_mb: null }),
    ]);
  });

  it('learns only from finished tasks of this project, by their largest working-set peak', async () => {
    // Largest 3 GB. The sum (5), the last (2) and the raw peak (40) are all in other buckets.
    addTask('two-workspaces', 'project', { peaksGb: [3, 2] });
    addTask('still-running', 'project', { status: 'in_progress', peaksGb: [1.5] });
    addTask('no-peak', 'project');
    addTask('other-project', 'other', { peaksGb: [1.5] });

    await recordShadowMemoryPredictions(env, startInput());

    const history = rows()[0]!;
    expect(history).toMatchObject({ predictor: 'project-history-v1', sample_count: 1 });
    expect(history.p_2_to_4gb).toBeCloseTo(1.5 / 3.5, 10);
  });

  it('looks past newer unfinished tasks, but only within the newest tasks of the project', async () => {
    addTask('older', 'project', { createdAt: '2026-11-01T00:00:00.000Z', peaksGb: [6] });
    sqlite.transaction(() => {
      // With the task being dispatched, exactly enough newer rows to leave room for one more.
      for (let index = 0; index < HISTORY_V1_NEWEST_TASKS - 2; index++)
        addTask(`idea-${index}`, 'project', { status: 'draft' });
    })();

    await recordShadowMemoryPredictions(env, startInput());
    expect(rows()[0]).toMatchObject({ predictor: 'project-history-v1', sample_count: 1 });

    sqlite.exec('DELETE FROM task_memory_predictions');
    addTask('one-idea-more', 'project', { status: 'draft' });
    await recordShadowMemoryPredictions(env, startInput());
    expect(rows().map((row) => row.predictor)).toEqual(['rules-v1']);
  });

  it('learns from no more than the newest finished tasks', async () => {
    addTask('oldest', 'project', { createdAt: '2026-11-01T00:00:00.000Z', peaksGb: [20] });
    sqlite.transaction(() => {
      for (let index = 0; index < HISTORY_V1_FINISHED_TASKS; index++)
        addTask(`done-${index}`, 'project', { peaksGb: [3] });
    })();

    await recordShadowMemoryPredictions(env, startInput());

    expect(rows()[0]).toMatchObject({ sample_count: HISTORY_V1_FINISHED_TASKS });
    expect(rows()[0]!.p_over_8gb).toBeCloseTo(0.5 / (HISTORY_V1_FINISHED_TASKS + 2.5), 10);
  });

  it('reads the history through indexes, without scanning either table', () => {
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${RECENT_PEAKS_SQL}`)
      .all('project', 2000, 300) as Array<{ detail: string }>;
    const details = plan.map((step) => step.detail).join('\n');
    expect(details).toMatch(/SEARCH tasks USING INDEX idx_tasks_project_created_at/);
    expect(details).toMatch(/SEARCH summary USING INDEX \S+ \(task_id=\?\)/);
    expect(details).not.toMatch(/SCAN (tasks|summary)/);
  });

  it('stops when the switch is off', async () => {
    const warn = vi.spyOn(log, 'warn');
    setSetting('operations.memoryPredictionShadowEnabled', false);
    await recordShadowMemoryPredictions(env, startInput());
    expect(rows()).toEqual([]);
    // The stored value was read and obeyed; this is not the settings-unreadable fallback.
    expect(warn).not.toHaveBeenCalled();
  });

  it('stops when the stored switch value is unusable', async () => {
    setSetting('operations.memoryPredictionShadowEnabled', 'maybe');
    await recordShadowMemoryPredictions(env, startInput());
    expect(rows()).toEqual([]);
  });

  it.each(['recoveryAttemptId', 'resumeSnapshotChatSessionId'])(
    'writes nothing for a wake (%s)',
    async (field) => {
      await recordShadowMemoryPredictions(env, startInput({ [field]: 'wake' }));
      expect(rows()).toEqual([]);
    }
  );

  it('keeps the first prediction when a dispatch is recorded twice', async () => {
    await recordShadowMemoryPredictions(env, startInput());
    const first = rows();
    await recordShadowMemoryPredictions(env, startInput({ taskDescription: 'explain' }));
    expect(rows()).toEqual(first);
  });

  it.each<[string, MemoryPredictor['predict']]>([
    [
      'throws',
      () => {
        throw new Error('model broke');
      },
    ],
    ['rejects', () => Promise.reject(new Error('model broke'))],
    ['returns no distribution', () => ({ distribution: [1, 1, 0, 0, 0], sampleCount: null })],
    ['returns NaN', () => ({ distribution: [NaN, 1, 0, 0, 0], sampleCount: null })],
  ])('a predictor that %s loses only its own row', async (_name, predict) => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    await recordShadowMemoryPredictions(env, startInput(), [{ id: 'broken', predict }, rulesV1]);

    expect(rows().map((row) => row.predictor)).toEqual(['rules-v1']);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'memory_prediction.predictor_failed',
      expect.objectContaining({ taskId: 'task', projectId: 'project', predictor: 'broken' })
    );
  });

  it.each([
    ['the read fails', 'batch', false],
    ['the write fails', 'prepare', true],
  ] as const)('%s: no row, one log line, no throw', async (_name, method, insertSent) => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const original = env.DATABASE[method].bind(env.DATABASE) as (arg: never) => unknown;
    env.DATABASE[method] = ((arg: never) => {
      if (method === 'batch' || String(arg).includes('INSERT')) throw new Error('D1 down');
      return original(arg);
    }) as never;

    await expect(recordShadowMemoryPredictions(env, startInput())).resolves.toBeUndefined();

    expect(rows()).toEqual([]);
    expect(warn).toHaveBeenCalledExactlyOnceWith('memory_prediction.shadow_failed', {
      taskId: 'task',
      projectId: 'project',
      insertSent,
      error: 'D1 down',
    });
  });

  it('gives up at the deadline and does not write afterwards', async () => {
    setSetting('operations.memoryPredictionTimeoutMs', 100);
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    let answer!: () => void;
    const slow: MemoryPredictor = {
      id: 'slow',
      predict: () =>
        new Promise((resolve) => {
          answer = () => resolve({ distribution: [1, 0, 0, 0, 0], sampleCount: null });
        }),
    };

    await recordShadowMemoryPredictions(env, startInput(), [slow]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'memory_prediction.shadow_failed',
      expect.objectContaining({ insertSent: false, error: expect.stringContaining('timed out') })
    );
    answer();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(writes).toEqual([]);
  });

  it('a write still in flight at the deadline is logged as sent, not as never written', async () => {
    setSetting('operations.memoryPredictionTimeoutMs', 100);
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    let finishInsert!: () => Promise<unknown>;
    const prepare = env.DATABASE.prepare.bind(env.DATABASE);
    env.DATABASE.prepare = ((query: string) => {
      const statement = prepare(query);
      if (!query.includes('INSERT')) return statement;
      return {
        bind: (...params: unknown[]) => ({
          run: () =>
            new Promise((resolve) => {
              finishInsert = async () => resolve(await statement.bind(...params).run());
            }),
        }),
      };
    }) as never;

    await recordShadowMemoryPredictions(env, startInput());

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'memory_prediction.shadow_failed',
      expect.objectContaining({ insertSent: true, error: expect.stringContaining('timed out') })
    );
    await finishInsert();
    expect(rows()).not.toEqual([]);
  });

  it('time spent reading settings counts towards the deadline', async () => {
    setSetting('operations.memoryPredictionTimeoutMs', 1_000);
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    // The first reading is the start; the clock then jumps, as if the settings read took 950 ms.
    const start = Date.now();
    vi.spyOn(Date, 'now')
      .mockReturnValueOnce(start)
      .mockReturnValue(start + 950);

    await recordShadowMemoryPredictions(env, startInput(), [
      { id: 'hung', predict: () => new Promise(() => {}) },
    ]);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'memory_prediction.shadow_failed',
      expect.objectContaining({ error: expect.stringContaining('timed out after 50ms') })
    );
  });

  it('the daily retention job deletes rows past the configured age and keeps the rest', async () => {
    vi.spyOn(log, 'error').mockImplementation(() => {});
    setSetting('operations.memoryPredictionRetentionDays', 30);
    const now = new Date('2026-12-24T03:00:00.000Z');
    const insert = sqlite.prepare(
      `INSERT INTO task_memory_predictions VALUES (?, 'rules-v1', 0, 0, 1, 0, 0, NULL, 0, NULL, NULL, ?)`
    );
    // More than one purge batch, so the drain loop is what clears them.
    sqlite.transaction(() => {
      for (let index = 0; index < 1_001; index++) {
        addTask(`old-${index}`, 'project');
        insert.run(`old-${index}`, now.getTime() - 31 * DAY_MS);
      }
      addTask('recent', 'project');
      insert.run('recent', now.getTime() - 29 * DAY_MS);
    })();

    const result = await runOperationsTelemetryRetention(env, '0 3 * * *', now);

    expect(result.memoryPredictionsDeleted).toBe(1_001);
    expect(rows().map((row) => row.task_id)).toEqual(['recent']);
  });
});
