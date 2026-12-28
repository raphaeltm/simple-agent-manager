import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import type { McpTokenData } from '../../../src/routes/mcp/_helpers';
import { handleListDispatchAccounts } from '../../../src/routes/mcp/workspace-tools-accounts';
import { ensureDefaultCapacityPoolsForExistingCredentials } from '../../../src/services/default-capacity-pools';
import { encrypt } from '../../../src/services/encryption';
import { pickStarterMachines } from '../../helpers/capacity-pool-picks';
import { createAllSchemaTables, createSqliteD1WithBindLimit } from '../../helpers/sqlite-d1';
import { seedCloudCredential, seedProjectWithMember, seedUser } from './capacity-pool-test-seeds';

const mocks = vi.hoisted(() => ({ start: vi.fn(), instant: vi.fn(), session: vi.fn() }));
vi.mock('../../../src/services/project-data', () => ({
  createSession: mocks.session,
  persistMessage: vi.fn(),
  getActivePolicies: vi.fn(async () => []),
  stopSession: vi.fn(),
}));
vi.mock('../../../src/services/task-runner-do', () => ({ startTaskRunnerDO: mocks.start }));
vi.mock('../../../src/services/instant-session', () => ({ launchInstantSession: mocks.instant }));
vi.mock('../../../src/routes/projects/_helpers', () => ({ requireRepositoryOwnerAccess: vi.fn() }));
vi.mock('../../../src/services/task-title', () => ({
  generateTaskTitle: vi.fn(async () => 'Child'),
  getTaskTitleConfig: vi.fn(() => ({})),
}));

const { handleDispatchTask } = await import('../../../src/routes/mcp/dispatch-tool');
const { handleRetrySubtask } = await import('../../../src/routes/mcp/orchestration-tools');
const { dispatchTask: samDispatch } =
  await import('../../../src/durable-objects/sam-session/tools/dispatch-task');
const { retrySubtask: samRetry } =
  await import('../../../src/durable-objects/sam-session/tools/retry-subtask');
const KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const token: McpTokenData = {
  taskId: 'root',
  projectId: 'project',
  userId: 'owner',
  workspaceId: 'parent-workspace',
  createdAt: '2026-12-01T00:00:00Z',
};
let sqlite: Database.Database;
let env: Env;

async function account(id: string, owner = 'owner', agent = 'claude-code', kind = 'oauth-token') {
  const encrypted = await encrypt(`fixture-${id}`, KEY);
  sqlite
    .prepare(
      `INSERT INTO cc_credentials (id, owner_id, name, kind, encrypted_token, iv, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)`
    )
    .run(`cred-${id}`, owner, id, kind, encrypted.ciphertext, encrypted.iv);
  sqlite
    .prepare(
      `INSERT INTO cc_configurations (id, owner_id, name, consumer_kind, consumer_target, credential_id, is_active) VALUES (?, ?, ?, 'agent', ?, ?, 1)`
    )
    .run(id, owner, id, agent, `cred-${id}`);
}
const dispatch = (params: Record<string, unknown> = {}) =>
  handleDispatchTask(
    1,
    { description: 'Child work', agentProfileId: 'profile', ...params },
    token,
    env
  );
const children = () =>
  sqlite
    .prepare(
      `SELECT id, agent_configuration_id AS account, agent_run_settings_json AS settings FROM tasks WHERE parent_task_id = 'root' ORDER BY created_at DESC, id DESC`
    )
    .all() as { id: string; account: string | null; settings: string }[];

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.session.mockImplementation(async (...args) => args[6]);
  mocks.start.mockResolvedValue(undefined);
  mocks.instant.mockResolvedValue({});
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  seedUser(sqlite, 'owner');
  seedUser(sqlite, 'member');
  seedProjectWithMember(sqlite, { projectId: 'project', userId: 'owner', role: 'owner' });
  seedCloudCredential(sqlite, { id: 'cloud', userId: 'owner', projectId: 'project' });
  sqlite.exec(`INSERT INTO project_members (project_id,user_id,role,status) VALUES ('project','member','viewer','active');
    INSERT INTO tasks (id, project_id, user_id, title, status, dispatch_depth) VALUES ('root','project','owner','Root','in_progress',0);
    INSERT INTO agent_profiles (id, project_id, user_id, name, agent_type, model, effort, system_prompt_append) VALUES ('profile','project','owner','Profile','claude-code','claude-sonnet-5','low','profile addition');`);
  env = {
    DATABASE: createSqliteD1WithBindLimit(sqlite, 100),
    ENCRYPTION_KEY: KEY,
    BASE_DOMAIN: 'example.test',
    COMPUTE_QUOTA_ENFORCEMENT_ENABLED: 'false',
    MCP_DISPATCH_MAX_DEPTH: '5',
  } as Env;
  const db = drizzle(env.DATABASE, { schema });
  await ensureDefaultCapacityPoolsForExistingCredentials(db, {
    userId: 'owner',
    projectId: 'project',
    includeInstallation: false,
  });
  await pickStarterMachines(db as never);
  await account('chosen');
});
afterEach(() => sqlite.close());

describe('real dispatch run overrides and SQL persistence', () => {
  it('SAM dispatch uses the same model/effort/account resolver and persists the choice', async () => {
    const result = (await samDispatch(
      {
        projectId: 'project',
        description: 'SAM work',
        agentProfileId: 'profile',
        model: 'claude-opus-5',
        effort: 'high',
        agentConfigurationId: 'chosen',
      },
      { env: env as unknown as Record<string, unknown>, userId: 'owner' }
    )) as { error?: string; taskId: string };
    expect(result.error).toBeUndefined();
    expect(
      sqlite
        .prepare(`SELECT agent_configuration_id AS account FROM tasks WHERE id=?`)
        .get(result.taskId)
    ).toEqual({ account: 'chosen' });
    expect(mocks.start).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ model: 'claude-opus-5', effort: 'high' })
    );
  });

  it.each(['mcp', 'sam'])(
    '%s retry keeps the original account/settings and accepts a replacement profile and account',
    async (surface) => {
      expect(
        (await dispatch({ model: 'claude-opus-5', effort: 'high', agentConfigurationId: 'chosen' }))
          .error
      ).toBeUndefined();
      const child = children()[0]!;
      sqlite.prepare(`UPDATE tasks SET status='failed' WHERE id=?`).run(child.id);
      mocks.start.mockClear();
      const result =
        surface === 'mcp'
          ? await handleRetrySubtask(1, { taskId: child.id }, token, env)
          : await samRetry(
              { taskId: child.id },
              { env: env as unknown as Record<string, unknown>, userId: 'owner' }
            );
      expect((result as { error?: unknown }).error).toBeUndefined();
      expect(mocks.start).toHaveBeenCalledWith(
        env,
        expect.objectContaining({ model: 'claude-opus-5', effort: 'high' })
      );
      const startedId = mocks.start.mock.calls[0]![1].taskId;
      expect(
        sqlite
          .prepare(`SELECT agent_configuration_id AS account FROM tasks WHERE id=?`)
          .get(startedId)
      ).toEqual({ account: 'chosen' });
      await account('replacement');
      sqlite.exec(
        `INSERT INTO agent_profiles (id, project_id, user_id, name, agent_type, model, effort) VALUES ('replacement-profile','project','owner','Replacement','claude-code','claude-sonnet-5','medium')`
      );
      mocks.start.mockClear();
      const replaced =
        surface === 'mcp'
          ? await handleRetrySubtask(
              1,
              {
                taskId: child.id,
                agentProfileId: 'replacement-profile',
                agentConfigurationId: 'replacement',
                effort: 'max',
              },
              token,
              env
            )
          : await samRetry(
              {
                taskId: child.id,
                agentProfileId: 'replacement-profile',
                agentConfigurationId: 'replacement',
                effort: 'max',
              },
              { env: env as unknown as Record<string, unknown>, userId: 'owner' }
            );
      expect((replaced as { error?: unknown }).error).toBeUndefined();
      expect(mocks.start).toHaveBeenCalledWith(
        env,
        expect.objectContaining({
          model: 'claude-sonnet-5',
          effort: 'max',
          agentProfileHint: 'replacement-profile',
        })
      );
      const replacedId = mocks.start.mock.calls[0]![1].taskId;
      expect(
        sqlite
          .prepare(`SELECT agent_configuration_id AS account FROM tasks WHERE id=?`)
          .get(replacedId)
      ).toEqual({ account: 'replacement' });
    }
  );

  it('starts VM with explicit model/effort/prompt over profile and records account and provenance', async () => {
    const result = await dispatch({
      model: 'claude-opus-5',
      effort: 'high',
      systemPromptAppend: 'run addition',
      agentConfigurationId: 'chosen',
    });
    expect(result.error).toBeUndefined();
    expect(mocks.start).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        model: 'claude-opus-5',
        effort: 'high',
        systemPromptAppend: 'run addition',
        agentType: 'claude-code',
      })
    );
    expect(children()[0]?.account).toBe('chosen');
    expect(JSON.parse(children()[0]!.settings)).toMatchObject({
      model: 'claude-opus-5',
      effort: 'high',
      overriddenFields: expect.arrayContaining(['model', 'effort', 'agentConfigurationId']),
    });
  });

  it('Instant receives the same model/effort and prompt addition', async () => {
    env.CF_CONTAINER_ENABLED = 'true';
    expect(
      (
        await dispatch({
          runtime: 'cf-container',
          model: 'claude-opus-5',
          effort: 'high',
          systemPromptAppend: 'instant addition',
          agentConfigurationId: 'chosen',
        })
      ).error
    ).toBeUndefined();
    expect(mocks.instant).toHaveBeenCalledWith(
      expect.anything(),
      env,
      expect.objectContaining({
        overrides: expect.objectContaining({ model: 'claude-opus-5', effort: 'high' }),
        initialPrompt: expect.stringContaining('instant addition'),
      })
    );
    expect(children()[0]?.account).toBe('chosen');
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('inherits profile settings and leaves the child account unset when omitted', async () => {
    sqlite.prepare(`UPDATE tasks SET agent_configuration_id = 'chosen' WHERE id = 'root'`).run();
    expect((await dispatch()).error).toBeUndefined();
    expect(mocks.start).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        model: 'claude-sonnet-5',
        effort: 'low',
        systemPromptAppend: 'profile addition',
      })
    );
    expect(children()[0]?.account).toBeNull();
  });

  it.each([
    { params: { model: 3 }, message: 'Invalid run override' },
    { params: { effort: 'turbo' }, message: 'Invalid run override' },
    {
      params: { agentType: 'opencode', model: 'opencode/gpt-6.3-astra', effort: 'high' },
      message: 'not supported',
    },
    { params: { model: 'gpt-6.3-astra' }, message: 'openai-codex' },
    { params: { permissionMode: 'bypassPermissions' }, message: 'security-related' },
    { params: { maxTurns: 5 }, message: 'not supported' },
    { params: { timeoutMinutes: 5 }, message: 'not supported' },
  ])('refuses unsupported override $params before starting', async ({ params, message }) => {
    expect((await dispatch(params)).error?.message).toContain(message);
    expect(children()).toHaveLength(0);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'another member account',
      setup: async () => account('bad', 'member'),
      message: 'not found',
    },
    { name: 'missing account', setup: async () => {}, message: 'not found' },
    {
      name: 'inactive configuration',
      setup: async () => {
        await account('bad');
        sqlite.exec(`UPDATE cc_configurations SET is_active=0 WHERE id='bad'`);
      },
      message: 'paused',
    },
    {
      name: 'inactive credential',
      setup: async () => {
        await account('bad');
        sqlite.exec(`UPDATE cc_credentials SET is_active=0 WHERE id='cred-bad'`);
      },
      message: 'paused',
    },
    {
      name: 'different agent/provider',
      setup: async () => account('bad', 'owner', 'openai-codex', 'auth-json'),
      message: 'openai-codex',
    },
    {
      name: 'wrong credential kind',
      setup: async () => account('bad', 'owner', 'claude-code', 'auth-json'),
      message: 'incompatible',
    },
    {
      name: 'undecryptable credential',
      setup: async () => {
        await account('bad');
        sqlite.exec(`UPDATE cc_credentials SET iv='broken' WHERE id='cred-bad'`);
      },
      message: 'unusable',
    },
    {
      name: 'foreign credential behind own configuration',
      setup: async () => {
        await account('bad', 'member');
        sqlite.exec(`UPDATE cc_configurations SET owner_id='owner' WHERE id='bad'`);
      },
      message: 'not found',
    },
  ])('refuses $name, alongside a live owner control', async ({ setup, message }) => {
    await setup();
    const refused = await dispatch({ agentConfigurationId: 'bad' });
    expect(refused.error?.message).toContain(message);
    expect(children()).toHaveLength(0);
    expect(mocks.start).not.toHaveBeenCalled();
    expect((await dispatch({ agentConfigurationId: 'chosen' })).error).toBeUndefined();
    expect(children()[0]?.account).toBe('chosen');
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it('lists only the launching user accounts and their visible profile pins, with no credential ids', async () => {
    await account('foreign', 'member');
    sqlite.exec(
      `INSERT INTO cc_profile_attachments (id, configuration_id, user_id, agent_profile_id, consumer_kind, consumer_target) VALUES ('pin','chosen','owner','profile','agent','claude-code')`
    );
    const result = await handleListDispatchAccounts(1, {}, token, env);
    const text = JSON.stringify(result);
    expect(text).toContain('chosen');
    expect(text).toContain('Profile');
    expect(text).not.toContain('foreign');
    expect(text).not.toContain('cred-chosen');
    expect(text).not.toContain('fixture-');
    expect(text).not.toContain('encrypted');
    expect(result.error).toBeUndefined();
  });
});
