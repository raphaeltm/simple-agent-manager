/**
 * GET /api/projects/:projectId/tasks?fields=summary, through the real router, project
 * authorization and a real SQLite engine. The project chat page loads 200 tasks to label its
 * sidebar; the full rows are megabytes of prompts and results it never reads.
 */
import type {
  ListTasksResponse,
  ListTaskSummariesResponse,
  TaskSummary,
} from '@simple-agent-manager/shared';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import type { AuthContext } from '../../../src/middleware/auth';
import { AppError } from '../../../src/middleware/error';
import { tasksRoutes } from '../../../src/routes/tasks';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const OWNER = 'user-owner';
const OTHER = 'user-other';
const PROJECT = 'project-own';
const FOREIGN_PROJECT = 'project-foreign';
const START = Date.parse('2026-12-01T00:00:00.000Z');

const SUMMARY_FIELDS = [
  'blocked',
  'connectorClientName',
  'dispatchDepth',
  'errorMessage',
  'executionStep',
  'id',
  'parentTaskId',
  'status',
  'taskMode',
  'terminalReason',
  'title',
  'triggeredBy',
] as const satisfies ReadonlyArray<keyof TaskSummary>;

/** Marks every column the summary must neither return nor read from the database. */
const HEAVY = 'HEAVY-COLUMN-VALUE';

let sqlite: Database.Database;
let env: Env;
let app: Hono<{ Bindings: Env }>;
/** Every row value D1 handed to the Worker, so an unread column can be told from an unsent one. */
let readFromD1: string[];

function insert(table: string, row: Record<string, string | number | null>): void {
  const columns = Object.keys(row);
  sqlite
    .prepare(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
    )
    .run(...Object.values(row));
}

const taskId = (index: number) => `01K${String(index).padStart(23, '0')}`;

/** Higher index = newer, with ids in creation order as ULIDs are (the cursor pages by id). */
function seedTask(
  index: number,
  row: Record<string, string | number | null> = {},
  projectId = PROJECT
): string {
  const at = new Date(START + index * 60_000).toISOString();
  insert('tasks', {
    id: taskId(index),
    project_id: projectId,
    user_id: OWNER,
    title: `Task ${index}`,
    status: 'completed',
    priority: index % 3,
    task_mode: 'task',
    dispatch_depth: 0,
    triggered_by: 'user',
    is_idea: 0,
    created_by: OWNER,
    created_at: at,
    updated_at: at,
    ...row,
  });
  return taskId(index);
}

function heavyColumns(text: (length: number) => string = () => '') {
  return {
    description: HEAVY + text(3270),
    output_summary: HEAVY + text(1180),
    completion_evidence: JSON.stringify({ version: 1, summary: HEAVY + text(960) }),
    resolved_reservation_json: JSON.stringify({ note: HEAVY + text(620) }),
    placement_explanation_json: JSON.stringify({ note: HEAVY + text(1700) }),
    resource_requirements_json: JSON.stringify({ note: HEAVY }),
  };
}

function seedProject(id: string, userId: string): void {
  const at = new Date(START).toISOString();
  insert('projects', {
    id,
    user_id: userId,
    name: id,
    normalized_name: id,
    repository: 'acme/repo',
    default_branch: 'main',
    status: 'active',
    created_by: userId,
    created_at: at,
    updated_at: at,
  });
  insert('project_members', {
    project_id: id,
    user_id: userId,
    role: 'owner',
    status: 'active',
    created_at: at,
    updated_at: at,
  });
}

/** Record the rows each statement returns; behaviour is the real engine's. */
function recordReads(d1: D1Database): D1Database {
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        if (property === 'bind') return (...args: unknown[]) => wrap(target.bind(...args));
        return async (...args: unknown[]) => {
          const result: unknown = await Reflect.apply(value, target, args);
          readFromD1.push(JSON.stringify(result));
          return result;
        };
      },
    });
  return new Proxy(d1, {
    get(target, property, receiver) {
      if (property === 'prepare') return (sql: string) => wrap(target.prepare(sql));
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

function request(query: string, projectId = PROJECT): Promise<Response> {
  return Promise.resolve(app.request(`/api/projects/${projectId}/tasks${query}`, {}, env));
}

async function list(query: string): Promise<ListTasksResponse> {
  const response = await request(query);
  expect(response.status).toBe(200);
  return response.json();
}

async function listSummaries(query: string): Promise<ListTaskSummariesResponse> {
  return list(`${query}${query ? '&' : '?'}fields=summary`);
}

const pickSummary = (task: TaskSummary) =>
  Object.fromEntries(SUMMARY_FIELDS.map((field) => [field, task[field]]));

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  readFromD1 = [];
  env = { DATABASE: recordReads(createSqliteD1(sqlite)) } as Env;

  const auth: AuthContext = {
    user: {
      id: OWNER,
      email: 'owner@example.test',
      name: 'Owner',
      avatarUrl: null,
      role: 'user',
      status: 'active',
    },
    session: { id: 'session-owner', expiresAt: new Date('2027-01-01T00:00:00.000Z') },
  };
  app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.set('auth', auth);
    c.set('signupApprovalRequired', false);
    await next();
  });
  app.onError((err, c) =>
    err instanceof AppError
      ? c.json(err.toJSON(), err.statusCode as never)
      : c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500)
  );
  app.route('/api/projects/:projectId/tasks', tasksRoutes);

  seedProject(PROJECT, OWNER);
  seedProject(FOREIGN_PROJECT, OTHER);
});

afterEach(() => sqlite.close());

describe('GET /api/projects/:projectId/tasks?fields=summary', () => {
  function seedVariety(): void {
    const parent = seedTask(1, { status: 'in_progress', execution_step: 'running' });
    seedTask(2, {
      parent_task_id: parent,
      status: 'queued',
      dispatch_depth: 1,
      triggered_by: 'mcp',
      connector_client_name: 'Desk client',
      ...heavyColumns(),
    });
    seedTask(3, {
      status: 'failed',
      terminal_reason: 'provider_error',
      error_message: 'Provider refused',
      ...heavyColumns(),
    });
    seedTask(4, { status: 'queued', admission_state: 'provider_limit_blocked' });
    seedTask(5, { status: 'in_progress', execution_step: 'not-a-known-step' });
    seedTask(6, { task_mode: 'conversation', triggered_by: 'cron' });
    insert('task_dependencies', {
      task_id: taskId(2),
      depends_on_task_id: parent,
      created_by: OWNER,
      created_at: new Date(START).toISOString(),
    });
  }

  it('returns the same values as the full list for every summary field', async () => {
    seedVariety();

    const full = await list('');
    const summary = await listSummaries('');

    expect(summary.tasks).toHaveLength(6);
    expect(summary.tasks).toEqual(full.tasks.map(pickSummary));
    // The rows really differ in the fields that are derived rather than copied.
    const byId = new Map(summary.tasks.map((task) => [task.id, task]));
    expect(byId.get(taskId(2))).toMatchObject({ blocked: true, parentTaskId: taskId(1) });
    expect(byId.get(taskId(4))?.blocked).toBe(true);
    expect(byId.get(taskId(1))).toMatchObject({ blocked: false, executionStep: 'running' });
    expect(byId.get(taskId(5))?.executionStep).toBeNull();
  });

  it('neither returns nor reads the heavy columns, while the default list still does', async () => {
    seedVariety();

    const summary = await listSummaries('');
    for (const task of summary.tasks) expect(Object.keys(task).sort()).toEqual([...SUMMARY_FIELDS]);
    const summaryReads = readFromD1.join('\n');
    expect(summaryReads).toContain('Provider refused');
    expect(summaryReads).not.toContain(HEAVY);

    readFromD1 = [];
    const full = await list('');
    expect(full.tasks.find((task) => task.id === taskId(3))).toMatchObject({
      description: HEAVY,
      outputSummary: HEAVY,
      projectId: PROJECT,
    });
    expect(readFromD1.join('\n')).toContain(HEAVY);
  });

  it('pages through the same tasks with the same cursors as the full list', async () => {
    for (let index = 0; index < 7; index += 1) seedTask(index);

    const seen: string[] = [];
    let cursor: string | null | undefined;
    do {
      const query = `?limit=3${cursor ? `&cursor=${cursor}` : ''}`;
      const [full, summary] = [await list(query), await listSummaries(query)];
      expect(summary.nextCursor).toBe(full.nextCursor);
      expect(summary.tasks.map((task) => task.id)).toEqual(full.tasks.map((task) => task.id));
      seen.push(...summary.tasks.map((task) => task.id));
      cursor = summary.nextCursor;
    } while (cursor);

    expect(seen).toEqual([6, 5, 4, 3, 2, 1, 0].map(taskId));
  });

  it.each(['?sort=updatedAtDesc', '?sort=priorityDesc', '?status=failed', '?minPriority=1'])(
    'applies %s exactly as the full list does',
    async (query) => {
      for (let index = 0; index < 6; index += 1) {
        seedTask(index, {
          status: index % 2 ? 'failed' : 'completed',
          updated_at: new Date(START - index * 60_000).toISOString(),
        });
      }

      const full = await list(query);
      const summary = await listSummaries(query);

      expect(full.tasks.length).toBeGreaterThan(1);
      expect(summary.tasks.map((task) => task.id)).toEqual(full.tasks.map((task) => task.id));
    }
  );

  it('refuses a project the caller is not a member of, and lists only the requested project', async () => {
    seedTask(1);
    seedTask(2, { title: 'Foreign task' }, FOREIGN_PROJECT);

    const [foreignSummary, foreignFull] = [
      await request('?fields=summary', FOREIGN_PROJECT),
      await request('', FOREIGN_PROJECT),
    ];
    expect(foreignSummary.status).toBe(404);
    expect(foreignSummary.status).toBe(foreignFull.status);
    expect(await foreignSummary.text()).not.toContain('Foreign task');

    const own = await listSummaries('');
    expect(own.tasks.map((task) => task.id)).toEqual([taskId(1)]);
  });

  it('rejects an unknown fields value instead of guessing', async () => {
    seedTask(1);
    expect((await request('?fields=title')).status).toBe(400);
    expect((await listSummaries('')).tasks).toHaveLength(1);
  });

  it('keeps a full page small when prompts and results are long', async () => {
    const text = (length: number) => 'Investigate the failing build. '.repeat(120).slice(0, length);
    for (let index = 0; index < 200; index += 1) {
      seedTask(index, { title: `${text(60)} ${index}`, ...heavyColumns(text) });
    }

    const full = await (await request('?limit=200')).text();
    const summary = await (await request('?limit=200&fields=summary')).text();

    expect((JSON.parse(summary) as ListTaskSummariesResponse).tasks).toHaveLength(200);
    // The full page shows the fixture is as heavy as real tasks; the summary must not follow it.
    expect(full.length).toBeGreaterThan(1_000_000);
    expect(summary.length).toBeLessThan(100_000);
  });
});

describe('GET /api/projects/:projectId/tasks without fields', () => {
  it('names the agent profile of each task and keeps a hint it cannot resolve', async () => {
    const at = new Date(START).toISOString();
    insert('agent_profiles', {
      id: 'profile-1',
      project_id: PROJECT,
      user_id: OWNER,
      name: 'Backend Implementation',
      created_at: at,
      updated_at: at,
    });
    seedTask(1, { agent_profile_hint: 'profile-1' });
    seedTask(2, { agent_profile_hint: 'profile-deleted' });
    seedTask(3);

    const { tasks } = await list('');

    expect(tasks.map((task) => [task.id, task.agentProfileHint])).toEqual([
      [taskId(3), null],
      [taskId(2), 'profile-deleted'],
      [taskId(1), 'Backend Implementation'],
    ]);
  });
});
