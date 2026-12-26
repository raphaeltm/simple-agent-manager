/**
 * Lookups of a few known tasks (by id, or by workspace) that also check the project.
 *
 * Production D1 has no planner statistics. Without them SQLite assumes that any indexed equality
 * matches about ten rows, so for three or more ids, and for "newest task of this workspace", it
 * chose a project index and read every task of the project (3,865 rows on average to return 3,
 * production, 2026-12-25). A unary `+` on `project_id` takes that column out of index selection;
 * the predicate is still evaluated on every row.
 *
 * Each case enters through the function production calls, on the shipped migrations' indexes, and
 * explains the statement that function really bound: without statistics (production today) and
 * after `ANALYZE` (the hint must not make a better-informed planner worse). Each case also plants
 * a row from another project that only the project predicate can refuse, next to the caller's own
 * rows as the control.
 */
import { getIdeaContext } from '@simple-agent-manager/operations';
import { readSessionTasks } from '@simple-agent-manager/operations/internal/idea-list-reads';
import { runMigrations } from '@simple-agent-manager/project-data/internal/do/migrations';
import type { PromptDeliveryClaim } from '@simple-agent-manager/project-data/internal/do/prompt-delivery';
import { invalidParentWakeTargetResult } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-source-guards';
import { processTaskWaits } from '@simple-agent-manager/project-data/internal/do/task-wait-supervisor';
import {
  createTaskWait,
  getTaskWait,
} from '@simple-agent-manager/project-data/internal/do/task-waits';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const projectData = vi.hoisted(() => ({
  getResourceLinkSnapshot: vi.fn(),
  registerTaskWait: vi.fn(),
}));
vi.mock('../../src/services/project-data', async (importActual) => ({
  ...(await importActual<typeof import('../../src/services/project-data')>()),
  ...projectData,
}));

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { operationDeps } from '../../src/operation-ports';
import { handleWaitForSubtasks } from '../../src/routes/mcp/task-wait-tools';
import { verifyAIProxyAuth } from '../../src/services/ai-proxy-auth';
import { signCallbackToken } from '../../src/services/jwt';
import type { McpTokenData } from '../../src/services/mcp-token';
import { resolveWorkspaceRunConfigurationId } from '../../src/services/workspace-runtime-assets';
import {
  applyAllMigrations,
  createSqliteD1,
  queryPlan,
  recordStatements,
} from '../helpers/sqlite-d1';
import { createSqlStorage } from '../unit/durable-objects/sql-storage-test-utils';

const OWN = 'project-own';
const FOREIGN = 'project-foreign';
const BY_ID = 'USING INDEX sqlite_autoindex_tasks_1 (id=?)';
const BY_WORKSPACE = 'USING INDEX idx_tasks_workspace_id (workspace_id=?)';

let sqlite: Database.Database;
let env: Env;
let statements: { sql: string; params: unknown[] }[];
let jwt: { JWT_PRIVATE_KEY: string; JWT_PUBLIC_KEY: string };

function insert(table: string, row: Record<string, unknown>) {
  const columns = Object.keys(row);
  sqlite
    .prepare(`INSERT INTO ${table} (${columns}) VALUES (${columns.map(() => '?')})`)
    .run(...Object.values(row));
}

function task(id: string, projectId: string, row: Record<string, unknown> = {}) {
  insert('tasks', {
    id,
    project_id: projectId,
    user_id: 'user-1',
    created_by: 'user-1',
    title: id,
    status: 'in_progress',
    ...row,
  });
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  jwt = {
    JWT_PRIVATE_KEY: await exportPKCS8(pair.privateKey),
    JWT_PUBLIC_KEY: await exportSPKI(pair.publicKey),
  };
  sqlite = new Database(':memory:');
  applyAllMigrations(sqlite);
  sqlite.pragma('foreign_keys = OFF');
  // The project's other tasks, which none of these lookups needs to read.
  for (let i = 0; i < 400; i += 1) {
    task(`bulk-${i}`, OWN, { status: 'completed', is_idea: i % 6 ? 0 : 1, workspace_id: `w-${i}` });
  }
  task('parent', OWN, { chat_session_id: 'chat-parent' });
  for (const id of ['child-1', 'child-2', 'child-3']) task(id, OWN);
  task('foreign', FOREIGN, { chat_session_id: 'chat-foreign' });
  task('idea-own', OWN, { is_idea: 1, status: 'draft' });
  task('idea-foreign', FOREIGN, { is_idea: 1, status: 'draft' });
  // Two tasks this workspace served, and newer ones the project or the user check must refuse.
  for (const [id, projectId, account, day, userId] of [
    ['served-old', OWN, 'account-old', '01', 'user-1'],
    ['served-new', OWN, 'account-new', '02', 'user-1'],
    ['served-foreign-project', FOREIGN, 'account-foreign', '03', 'user-1'],
    ['served-other-user', OWN, 'account-other-user', '04', 'user-2'],
  ] as const) {
    task(id, projectId, {
      workspace_id: 'ws-1',
      agent_configuration_id: account,
      user_id: userId,
      created_at: `2026-12-${day}T00:00:00.000Z`,
    });
  }
  insert('nodes', {
    id: 'node-1',
    user_id: 'user-1',
    name: 'n',
    status: 'running',
    vm_size: 'small',
    vm_location: 'x',
  });
  insert('workspaces', {
    id: 'ws-1',
    user_id: 'user-1',
    project_id: OWN,
    node_id: 'node-1',
    name: 'w',
    repository: 'o/r',
    vm_size: 'small',
    vm_location: 'x',
    status: 'running',
  });
  insert('agent_sessions', {
    id: 'agent-1',
    workspace_id: 'ws-1',
    user_id: 'user-1',
    status: 'running',
  });
}, 60_000);
afterAll(() => sqlite.close());

beforeEach(() => {
  const recorded = recordStatements(createSqliteD1(sqlite));
  statements = recorded.statements;
  env = {
    DATABASE: recorded.database,
    DURABLE_PROMPT_DELIVERY_ENABLED: 'true',
    BASE_DOMAIN: 'example.test',
    ...jwt,
  } as unknown as Env;
});

/** Plans of the one lookup under test, without and then with planner statistics. */
function expectLookupPlan(isLookup: RegExp, index: string) {
  const lookup = statements.find(({ sql }) => isLookup.test(sql.replace(/\s+/g, ' ')));
  if (!lookup) throw new Error(`The lookup never ran: ${isLookup}`);
  for (const statistics of [false, true]) {
    // On a copy: a connection keeps the statistics in memory even after `sqlite_stat1` is dropped,
    // which would silently turn every later "without statistics" pass into one with them.
    const planned = statistics ? new Database(sqlite.serialize()) : sqlite;
    if (statistics) planned.exec('ANALYZE');
    const taskSteps = queryPlan(planned, lookup).filter((step) => /\btasks\b/.test(step));
    if (statistics) planned.close();
    expect(taskSteps).toContainEqual(expect.stringContaining(index));
    // No step may enter `tasks` through the project: that reads the whole project.
    expect(taskSteps.filter((step) => step.includes('project_id=?'))).toEqual([]);
  }
}

const TASKS_BY_ID = /FROM tasks WHERE \+?project_id ?= ?\? AND \(? ?id IN/;

describe('project-checked task lookups do not read the whole project', () => {
  it('task wait supervisor: observes the waiting parent and its children', async () => {
    const storage = new Database(':memory:');
    try {
      const sql = createSqlStorage(storage);
      runMigrations(sql);
      const config = {
        reconcileIntervalMs: 30_000,
        maxChildren: 20,
        maxActivePerProject: 100,
        maxDurationMs: 86_400_000,
        maxCandidatesPerAlarm: 10,
      };
      for (const [id, parentTaskId, parentSessionId] of [
        ['wait-own', 'parent', 'chat-parent'],
        ['wait-foreign', 'foreign', 'chat-foreign'],
      ] as const) {
        createTaskWait(
          sql,
          config,
          {
            id,
            parentTaskId,
            parentSessionId,
            idempotencyKey: id,
            condition: 'all',
            childTaskIds: ['child-1', 'child-2', 'child-3'],
            wakeDeadline: 60_000,
            wakeDeliveryId: `delivery-${id}`,
          },
          0
        );
      }
      await processTaskWaits(
        sql,
        env as never,
        {
          getProjectId: () => OWN,
          transactionSync: (callback) => callback(),
          acceptPromptDelivery: vi.fn(),
          recalculateAlarm: vi.fn().mockResolvedValue(undefined),
        },
        { now: 1_000 }
      );
      expect(getTaskWait(sql, 'wait-own')).toMatchObject({ state: 'active' });
      expect(getTaskWait(sql, 'wait-foreign')).toMatchObject({
        state: 'cancelled',
        resolutionReason: 'parent_missing',
      });
    } finally {
      storage.close();
    }
    expectLookupPlan(TASKS_BY_ID, BY_ID);
  });

  it('parent wake delivery: checks the parent before waking it', async () => {
    const claim = (sourceTaskId: string, targetSessionId: string) =>
      ({
        message: {
          sourceKind: 'parent_wakeup',
          sourceTaskId,
          targetSessionId,
          runtimeIdentity: null,
          metadata: { childTaskIds: ['child-1', 'child-2', 'child-3'] },
        },
      }) as unknown as PromptDeliveryClaim;

    await expect(
      invalidParentWakeTargetResult(env as never, OWN, claim('parent', 'chat-parent'))
    ).resolves.toBeNull();
    await expect(
      invalidParentWakeTargetResult(env as never, OWN, claim('foreign', 'chat-foreign'))
    ).resolves.toMatchObject({ kind: 'failed', error: 'Parent task no longer exists' });
    expectLookupPlan(TASKS_BY_ID, BY_ID);
  });

  it('wait_for_subtasks: checks the caller and the children', async () => {
    projectData.registerTaskWait.mockReset().mockResolvedValue({
      created: true,
      subscription: {
        id: 'wait-1',
        idempotencyKey: 'k',
        state: 'active',
        condition: 'all',
        wakeDeadline: 0,
        children: [],
      },
    });
    const token = {
      taskId: 'parent',
      projectId: OWN,
      userId: 'user-1',
      workspaceId: 'ws-1',
      chatSessionId: 'chat-parent',
      createdAt: '2026-12-25T00:00:00.000Z',
    } as McpTokenData;
    const wait = (taskIds: string[]) =>
      handleWaitForSubtasks(1, { taskIds, waitKey: 'round-1' }, token, env);

    expect((await wait(['child-1', 'child-2', 'child-3'])).error).toBeUndefined();
    expect(projectData.registerTaskWait).toHaveBeenCalledTimes(1);
    expect((await wait(['child-1', 'child-2', 'foreign'])).error?.message).toContain(
      'Task foreign was not found in this project'
    );
    expect(projectData.registerTaskWait).toHaveBeenCalledTimes(1);
    expectLookupPlan(TASKS_BY_ID, BY_ID);
  });

  it('linked context: reads the linked ideas', async () => {
    projectData.getResourceLinkSnapshot.mockReset().mockResolvedValue({
      exists: true,
      links: ['idea-foreign', 'bulk-6'].map((targetId) => ({
        sourceKind: 'idea',
        sourceId: 'idea-own',
        targetKind: 'idea',
        targetId,
        relation: 'related',
        origin: 'explicit',
        context: null,
        firstAt: 1,
        lastAt: 1,
        hitCount: 1,
      })),
      sessions: [],
      totals: { sessions: 0, strongSessions: 0, ideas: 2, files: 0, prs: 0 },
    });
    const context = await getIdeaContext(operationDeps(env), OWN, 'idea-own');
    expect(context.relatedIdeas.items.map((idea) => idea.ideaId)).toEqual(['bulk-6']);
    expectLookupPlan(TASKS_BY_ID, BY_ID);
  });

  it('ideas list: reads the tasks behind the linked chats', async () => {
    const rows = await readSessionTasks({ env } as never, OWN, ['child-1', 'parent', 'foreign']);
    expect([...rows.keys()].sort()).toEqual(['child-1', 'parent']);
    expectLookupPlan(TASKS_BY_ID, BY_ID);
  });

  it('workspace startup: reads the newest task the workspace serves', async () => {
    const account = await resolveWorkspaceRunConfigurationId(drizzle(env.DATABASE, { schema }), {
      id: 'ws-1',
      userId: 'user-1',
      projectId: OWN,
      agentProfileHint: null,
    });
    expect(account).toBe('account-new');
    expectLookupPlan(/from "tasks" where/, BY_WORKSPACE);
  });

  it('AI proxy: reads the run account of the same newest task on every model call', async () => {
    const token = await signCallbackToken('ws-1', env, { callbackGeneration: null });
    const auth = await verifyAIProxyAuth(token, env, drizzle(env.DATABASE, { schema }));
    expect(auth.runtimeRows.agentSession?.runConfigurationId).toBe('account-new');
    expectLookupPlan(/from "agent_sessions"/, BY_WORKSPACE);
  });
});
