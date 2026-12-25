/**
 * GET /api/admin/memory-predictions/scorecard through the real route and query on a real SQL
 * engine. Only the session middleware is stubbed, by role header.
 */
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import type { MemoryPredictionScorecard } from '../../../src/services/memory-prediction/scorecard';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

vi.mock('../../../src/middleware/auth', () => ({
  requireAuth: () => (_c: unknown, next: () => Promise<void>) => next(),
  requireApproved: () => (_c: unknown, next: () => Promise<void>) => next(),
  requireSuperadmin: () => (c: any, next: () => Promise<void>) =>
    c.req.header('x-test-role') === 'user' ? c.json({ error: 'FORBIDDEN' }, 403) : next(),
}));

const { adminMemoryPredictionRoutes } =
  await import('../../../src/routes/admin-memory-predictions');

const GB = 1024 ** 3;
const DAY_MS = 24 * 60 * 60 * 1000;

describe('GET /api/admin/memory-predictions/scorecard', () => {
  let sqlite: Database.Database;
  let env: Env;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createSchemaTables(sqlite, [
      schema.tasks,
      schema.workspaceResourceSummaries,
      schema.taskMemoryPredictions,
    ]);
    env = { DATABASE: createSqliteD1(sqlite) } as unknown as Env;
  });
  afterEach(() => sqlite.close());

  function add(
    taskId: string,
    distribution: number[],
    options: { peaksGb?: number[]; status?: string; requestMb?: number | null; ageDays?: number }
  ) {
    sqlite
      .prepare('INSERT INTO tasks (id, status) VALUES (?, ?)')
      .run(taskId, options.status ?? 'completed');
    for (const [index, gb] of (options.peaksGb ?? []).entries())
      sqlite
        .prepare(
          `INSERT INTO workspace_resource_summaries (id, task_id, memory_working_set_peak_bytes, memory_peak_bytes)
           VALUES (?, ?, ?, ?)`
        )
        .run(`${taskId}-${index}`, taskId, gb * GB, 40 * GB);
    sqlite
      .prepare(
        `INSERT INTO task_memory_predictions VALUES (?, 'p', ?, ?, ?, ?, ?, NULL, 0, ?, 'platform', ?)`
      )
      .run(
        taskId,
        ...distribution,
        options.requestMb === undefined ? 4096 : options.requestMb,
        Date.now() - (options.ageDays ?? 1) * DAY_MS
      );
  }

  async function get(query = '', headers: Record<string, string> = {}) {
    const app = new Hono<{ Bindings: Env }>();
    app.onError(handleAppError);
    app.route('/api/admin/memory-predictions', adminMemoryPredictionRoutes);
    return app.request(`/api/admin/memory-predictions/scorecard${query}`, { headers }, env);
  }

  const score = async (query = '') =>
    ((await (await get(query)).json()) as MemoryPredictionScorecard).predictors[0]!;

  it('scores predictions against the largest working-set peak over all workspaces', async () => {
    // Right bucket; the request chosen at 80% (4 GB) and the real one (4 GB) both fit.
    add('right', [0, 0.1, 0.9, 0, 0], { peaksGb: [1, 3] });
    // Peak 6 GB: the 80% request (2 GB) is too small, and so was the real one.
    add('wrong', [0, 1, 0, 0, 0], { peaksGb: [6, 0.5] });

    expect(await score()).toEqual({
      predictor: 'p',
      predictions: 2,
      scored: 2,
      meanPeakGb: 4.5,
      topBucketAccuracy: 0.5,
      // right: 0.1^2 + 0.1^2 = 0.02; wrong: 1 + 1 = 2.
      brierScore: 1.01,
      predictedRequest: { underRequestedRate: 0.5, meanRequestGb: 3 },
      actualRequest: { underRequestedRate: 0.5, meanRequestGb: 4 },
    });
  });

  it('counts but does not score unfinished tasks and tasks without a peak', async () => {
    add('scored', [1, 0, 0, 0, 0], { peaksGb: [1] });
    add('running', [1, 0, 0, 0, 0], { peaksGb: [9], status: 'in_progress' });
    add('unmeasured', [1, 0, 0, 0, 0], {});

    expect(await score()).toMatchObject({
      predictions: 3,
      scored: 1,
      meanPeakGb: 1,
      topBucketAccuracy: 1,
      brierScore: 0,
      predictedRequest: { underRequestedRate: 0, meanRequestGb: 1 },
    });
  });

  it('confidence changes which bucket is requested', async () => {
    add('task', [0.5, 0.2, 0.2, 0.05, 0.05], { peaksGb: [3] });

    expect((await score('?confidence=0.5')).predictedRequest).toEqual({
      underRequestedRate: 1,
      meanRequestGb: 1,
    });
    expect((await score('?confidence=0.8')).predictedRequest).toEqual({
      underRequestedRate: 0,
      meanRequestGb: 4,
    });
    expect((await score('?confidence=0.99')).predictedRequest.meanRequestGb).toBe(12);
  });

  it.each([
    [5, 0],
    [4, 1],
  ])('a history of %i and %i tasks is exactly sure enough of 2 GB', async (first, second) => {
    const share = (count: number) => (count + 0.5) / 7.5;
    add('task', [share(first), share(second), share(0), share(0), share(0)], { peaksGb: [1] });

    expect((await score()).predictedRequest.meanRequestGb).toBe(2);
  });

  it('peaks over 8 GB, and tasks dispatched without a reservation', async () => {
    add('huge', [0, 0, 0, 0, 1], { peaksGb: [13], requestMb: null });

    expect(await score()).toMatchObject({
      topBucketAccuracy: 1,
      predictedRequest: { underRequestedRate: 1, meanRequestGb: 12 },
      actualRequest: { underRequestedRate: null, meanRequestGb: null },
    });
  });

  it('reads only the window asked for', async () => {
    add('recent', [1, 0, 0, 0, 0], { peaksGb: [1], ageDays: 2 });
    add('older', [1, 0, 0, 0, 0], { peaksGb: [1], ageDays: 40 });

    expect((await score()).predictions).toBe(1);
    expect((await score('?days=60')).predictions).toBe(2);
    const empty = (await (await get('?days=1')).json()) as MemoryPredictionScorecard;
    expect(empty).toMatchObject({ days: 1, confidence: 0.8, predictors: [] });
  });

  it.each([
    'days=0',
    'days=1.5',
    'days=366',
    'days=x',
    'confidence=0',
    'confidence=1',
    'confidence=',
  ])('rejects ?%s', async (query) => {
    expect((await get(`?${query}`)).status).toBe(400);
  });

  it('is for superadmins only', async () => {
    expect((await get('', { 'x-test-role': 'user' })).status).toBe(403);
    expect((await get()).status).toBe(200);
  });
});
