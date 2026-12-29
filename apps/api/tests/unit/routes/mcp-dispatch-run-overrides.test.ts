import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import type { McpTokenData } from '../../../src/routes/mcp/_helpers';
import { handleListDispatchAccounts } from '../../../src/routes/mcp/workspace-tools-accounts';
import { ensureAgentSessionRow } from '../../../src/services/agent-session-bootstrap';
import { ensureDefaultCapacityPoolsForExistingCredentials } from '../../../src/services/default-capacity-pools';
import { encrypt } from '../../../src/services/encryption';
import { validateRunAgentConfiguration } from '../../../src/services/run-agent-configuration';
import { reactivateSleepingTask } from '../../../src/services/session-recovery';
import { loadRecoveryContext } from '../../../src/services/session-recovery-context';
import { buildRecoveryPlacementInput } from '../../../src/services/session-recovery-request';
import { startRecoveryTask } from '../../../src/services/session-recovery-task';
import { pickStarterMachines } from '../../helpers/capacity-pool-picks';
import {
  createAllSchemaTables,
  createSqliteD1WithBindLimit,
  recordStatements,
} from '../../helpers/sqlite-d1';
import { seedCloudCredential, seedProjectWithMember, seedUser } from './capacity-pool-test-seeds';

const mocks = vi.hoisted(() => ({ start: vi.fn(), instant: vi.fn(), session: vi.fn() }));
vi.mock('../../../src/services/project-data', () => ({
  createSession: mocks.session,
  persistMessage: vi.fn(),
  getActivePolicies: vi.fn(async () => []),
  stopSession: vi.fn(),
  recordActivityEvent: vi.fn(),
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
const { handleGetTaskDetails } = await import('../../../src/routes/mcp/task-tools');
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
  it.each(['mcp', 'sam'])(
    '%s dispatch and retry persist the selected skill and original hint through real SQL',
    async (surface) => {
      sqlite.exec(
        `INSERT INTO skills (id,project_id,user_id,name,default_profile_id,model,effort) VALUES ('skill','project','owner','Skill','profile','claude-opus-5','high')`
      );
      const response =
        surface === 'mcp'
          ? await dispatch({ skillId: 'Skill' })
          : await samDispatch(
              { projectId: 'project', description: 'Skill work', skillId: 'Skill' },
              { env: env as unknown as Record<string, unknown>, userId: 'owner' }
            );
      expect((response as { error?: unknown }).error).toBeUndefined();
      const original = mocks.start.mock.calls.at(-1)![1].taskId;
      const skillFor = (id: string) =>
        sqlite.prepare(`SELECT skill_id AS skill,skill_hint AS hint FROM tasks WHERE id=?`).get(id);
      expect(skillFor(original)).toEqual({ skill: 'skill', hint: 'Skill' });
      sqlite.prepare(`UPDATE tasks SET status='failed' WHERE id=?`).run(original);
      const retried =
        surface === 'mcp'
          ? await handleRetrySubtask(1, { taskId: original }, token, env)
          : await samRetry(
              { taskId: original },
              { env: env as unknown as Record<string, unknown>, userId: 'owner' }
            );
      expect((retried as { error?: unknown }).error).toBeUndefined();
      const replacement = mocks.start.mock.calls.at(-1)![1].taskId;
      expect(replacement).not.toBe(original);
      expect(skillFor(replacement)).toEqual({ skill: 'skill', hint: 'Skill' });
      expect(mocks.start).toHaveBeenLastCalledWith(
        env,
        expect.objectContaining({ model: 'claude-opus-5', effort: 'high' })
      );
    }
  );
  it('SQL account ownership excludes a foreign member row while the owner control still starts', async () => {
    await account('foreign', 'member');
    const recorded = recordStatements(env.DATABASE);
    env.DATABASE = recorded.database;
    expect((await dispatch({ agentConfigurationId: 'foreign' })).error?.message).toContain(
      'not found'
    );
    expect((await dispatch({ agentConfigurationId: 'chosen' })).error).toBeUndefined();
    expect(mocks.start).toHaveBeenCalledTimes(1);
    // Observe real SQL results as well as the final refusal: the post-query owner
    // check independently rejects a foreign row if the WHERE guard is removed.
    const observedOwners = recorded.statements
      .filter(
        (statement) =>
          statement.sql.includes('from "cc_configurations"') && statement.sql.includes('left join')
      )
      .flatMap((statement) =>
        (
          sqlite
            .prepare(statement.sql)
            .raw()
            .all(...statement.params) as unknown[][]
        ).map((row) => row[0])
      );
    expect(observedOwners).toEqual(['owner']);
  });

  it('defence in depth rejects a foreign row even if a query adapter returns one', async () => {
    const row = {
      configurationOwnerId: 'member',
      consumerKind: 'agent',
      consumerTarget: 'claude-code',
      configurationActive: true,
      credentialId: 'credential',
      credentialActive: true,
      credentialOwnerId: 'owner',
      credentialKind: 'oauth-token',
      settingsJson: null,
    };
    const db = {
      select: () => ({
        from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => [row] }) }) }),
      }),
    } as unknown as Parameters<typeof validateRunAgentConfiguration>[0];
    await expect(
      validateRunAgentConfiguration(db, {
        userId: 'owner',
        agentType: 'claude-code',
        configurationId: 'chosen',
      })
    ).rejects.toThrow('not found');
    row.configurationOwnerId = 'owner';
    await expect(
      validateRunAgentConfiguration(db, {
        userId: 'owner',
        agentType: 'claude-code',
        configurationId: 'chosen',
      })
    ).resolves.toBe('chosen');
  });

  it('task reads show resolved settings and explicit override provenance without credential references', async () => {
    expect(
      (
        await dispatch({
          model: 'claude-opus-5',
          effort: 'high',
          agentConfigurationId: 'chosen',
        })
      ).error
    ).toBeUndefined();
    const read = await handleGetTaskDetails(1, { taskId: children()[0]!.id }, token, env);
    expect(read.error).toBeUndefined();
    const details = JSON.parse((read.result as { content: { text: string }[] }).content[0]!.text);
    expect(details.run).toMatchObject({
      resolved: { model: 'claude-opus-5', effort: 'high' },
      overriddenFields: expect.arrayContaining(['model', 'effort', 'agentConfigurationId']),
      requestedAccountName: 'chosen',
      started: null,
      bootRecorded: false,
    });
    expect(JSON.stringify(details)).not.toContain('cc_credentials:');
  });

  it('task reads use this task primary boot and ignore newer secondary, foreign-task and malformed sessions', async () => {
    expect(
      (await dispatch({ model: 'claude-opus-5', effort: 'high', agentConfigurationId: 'chosen' }))
        .error
    ).toBeUndefined();
    const child = children()[0]!;
    sqlite.exec(
      `INSERT INTO workspaces (id,user_id,project_id,status) VALUES ('child-workspace','owner','project','running')`
    );
    sqlite.prepare(`UPDATE tasks SET workspace_id='child-workspace' WHERE id=?`).run(child.id);
    const insert = sqlite.prepare(
      `INSERT INTO agent_sessions (id,user_id,workspace_id,status,agent_type,runtime_contract_json,agent_credential_reference,agent_credential_scope,agent_credential_source,updated_at) VALUES (?,'owner','child-workspace','running',?,?,?,?,?,?)`
    );
    const contract = (taskId = child.id, agentType = 'claude-code') =>
      JSON.stringify({
        agentType,
        model: 'claude-opus-5',
        effort: 'high',
        taskContext: { taskId, projectId: 'project' },
      });
    await ensureAgentSessionRow(
      drizzle(env.DATABASE, { schema }),
      {
        nodeId: 'node',
        workspaceId: 'child-workspace',
        projectId: 'project',
        userId: 'owner',
        label: null,
        agentType: 'claude-code',
        visibleInitialPrompt: 'child',
        promptKind: 'task',
        actor: { type: 'system', id: null, reasonPrefix: 'test' },
      },
      'primary',
      contract()
    );
    const readRun = async () => {
      const response = await handleGetTaskDetails(1, { taskId: child.id }, token, env);
      expect(response.error).toBeUndefined();
      return JSON.parse((response.result as { content: { text: string }[] }).content[0]!.text).run;
    };
    expect(await readRun()).toMatchObject({ bootRecorded: false, seededAccountName: null });
    sqlite.exec(
      `UPDATE agent_sessions SET agent_credential_reference='cc_credentials:cred-chosen', agent_credential_scope='run', agent_credential_source='user', agent_credential_generation=1 WHERE id='primary'`
    );
    insert.run(
      'secondary',
      'openai-codex',
      contract(child.id, 'openai-codex'),
      null,
      null,
      null,
      '2026-12-02'
    );
    insert.run(
      'old-task',
      'claude-code',
      contract('different-task'),
      null,
      null,
      null,
      '2026-12-03'
    );
    insert.run('malformed', 'claude-code', 'broken', null, null, null, '2026-12-04');
    expect(await readRun()).toMatchObject({
      started: { agentType: 'claude-code', model: 'claude-opus-5', effort: 'high' },
      bootRecorded: true,
      seededAccountName: 'chosen',
      credentialScope: 'run',
    });
    const otherMember = await handleGetTaskDetails(
      1,
      { taskId: child.id },
      { ...token, userId: 'member' },
      env
    );
    expect(JSON.stringify(otherMember)).not.toContain('chosen');
  });

  it.each(['mcp', 'sam'])(
    '%s retry explicitly refuses Instant rather than silently switching runtime',
    async (surface) => {
      env.CF_CONTAINER_ENABLED = 'true';
      expect(
        (await dispatch({ runtime: 'cf-container', agentConfigurationId: 'chosen' })).error
      ).toBeUndefined();
      const child = children()[0]!;
      sqlite.prepare(`UPDATE tasks SET status='failed' WHERE id=?`).run(child.id);
      const response =
        surface === 'mcp'
          ? await handleRetrySubtask(1, { taskId: child.id, model: 'claude-opus-5' }, token, env)
          : await samRetry(
              { taskId: child.id, model: 'claude-opus-5' },
              { env: env as unknown as Record<string, unknown>, userId: 'owner' }
            );
      expect(JSON.stringify(response)).toContain('Instant retry is not supported');
      expect(children()).toHaveLength(1);
      expect(mocks.start).not.toHaveBeenCalled();
    }
  );

  it.each(['mcp', 'sam'])(
    '%s retry preserves saved null settings when profile defaults are later added',
    async (surface) => {
      sqlite.exec(
        `UPDATE agent_profiles SET model=NULL, effort=NULL, system_prompt_append=NULL WHERE id='profile'`
      );
      expect((await dispatch()).error).toBeUndefined();
      const child = children()[0]!;
      sqlite.prepare(`UPDATE tasks SET status='failed' WHERE id=?`).run(child.id);
      sqlite.exec(
        `UPDATE agent_profiles SET model='claude-opus-5', effort='high', system_prompt_append='new prompt' WHERE id='profile'`
      );
      mocks.start.mockClear();
      const response =
        surface === 'mcp'
          ? await handleRetrySubtask(1, { taskId: child.id }, token, env)
          : await samRetry(
              { taskId: child.id },
              { env: env as unknown as Record<string, unknown>, userId: 'owner' }
            );
      expect((response as { error?: unknown }).error).toBeUndefined();
      expect(mocks.start).toHaveBeenCalledWith(
        env,
        expect.objectContaining({ model: null, effort: 'auto', systemPromptAppend: null })
      );
    }
  );

  it('dispatch refuses a foreign attributed parent despite current project membership, with an owner control', async () => {
    sqlite.exec(`UPDATE tasks SET user_id='member' WHERE id='root'`);
    expect((await dispatch({ agentConfigurationId: 'chosen' })).error?.message).toContain(
      'not found'
    );
    expect(mocks.start).not.toHaveBeenCalled();
    sqlite.exec(`UPDATE tasks SET user_id='owner' WHERE id='root'`);
    expect((await dispatch({ agentConfigurationId: 'chosen' })).error).toBeUndefined();
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it.each(['mcp', 'sam'])(
    '%s retry refuses another attributed user task and the original owner control starts',
    async (surface) => {
      expect((await dispatch({ agentConfigurationId: 'chosen' })).error).toBeUndefined();
      const child = children()[0]!;
      sqlite.prepare(`UPDATE tasks SET status='failed', user_id='member' WHERE id=?`).run(child.id);
      mocks.start.mockClear();
      const retry = () =>
        surface === 'mcp'
          ? handleRetrySubtask(1, { taskId: child.id }, token, env)
          : samRetry(
              { taskId: child.id },
              { env: env as unknown as Record<string, unknown>, userId: 'owner' }
            );
      expect(JSON.stringify(await retry())).toContain('not found');
      expect(mocks.start).not.toHaveBeenCalled();
      sqlite.prepare(`UPDATE tasks SET user_id='owner' WHERE id=?`).run(child.id);
      expect(((await retry()) as { error?: unknown }).error).toBeUndefined();
      expect(mocks.start).toHaveBeenCalledTimes(1);
    }
  );

  it.each([false, true])(
    'real sleep/wake recovery keeps saved settings/account despite a missing snapshot and changed profile (saved nulls: %s)',
    async (savedNulls) => {
      if (savedNulls)
        sqlite.exec(
          `UPDATE agent_profiles SET model=NULL,system_prompt_append=NULL WHERE id='profile'`
        );
      expect(
        (
          await dispatch({
            model: savedNulls ? undefined : 'claude-opus-5',
            effort: 'high',
            systemPromptAppend: savedNulls ? undefined : 'run prompt',
            agentConfigurationId: 'chosen',
          })
        ).error
      ).toBeUndefined();
      const child = children()[0]!;
      const row = sqlite
        .prepare(`SELECT chat_session_id AS chat FROM tasks WHERE id=?`)
        .get(child.id) as { chat: string };
      sqlite
        .prepare(
          `INSERT INTO workspaces (id,user_id,project_id,status,chat_session_id) VALUES ('sleeping-workspace','owner','project','stopped',?)`
        )
        .run(row.chat);
      sqlite
        .prepare(`UPDATE tasks SET workspace_id='sleeping-workspace', status='sleeping' WHERE id=?`)
        .run(child.id);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots (id,project_id,workspace_id,user_id,chat_session_id,runtime,status,degradation,manifest_r2_key,expires_at,sleeping_at,sleep_status,recovery_status,recovery_task_id,recovery_attempt_id,recovery_attempts) VALUES ('snapshot','project','sleeping-workspace','owner',?,'vm','available','none','manifest','2099-01-01','2026-12-01','sleeping','waking',?,'attempt',1)`
        )
        .run(row.chat, child.id);
      // Neither snapshot contract nor manifest is available, and profile defaults
      // changed while sleeping. The persisted dispatch remains authoritative.
      sqlite.exec(
        `UPDATE agent_profiles SET agent_type='opencode', model='changed-model', effort=NULL, system_prompt_append='changed prompt' WHERE id='profile'`
      );
      const db = drizzle(env.DATABASE, { schema });
      const context = (await loadRecoveryContext(db, 'project', row.chat))!;
      const placement = {
        placement: { vmSize: 'small' },
        credentialAttributionUserId: 'owner',
        credentialAttributionProjectId: null,
        credentialAttributionSource: 'user',
        capacityPlacementSnapshot: null,
      } as unknown as Parameters<typeof reactivateSleepingTask>[5];
      expect(await buildRecoveryPlacementInput(db, env, context, child.id)).toMatchObject({
        explicit: { agentType: 'claude-code' },
      });
      const reactivated = await reactivateSleepingTask(
        env.DATABASE,
        db,
        context,
        row.chat,
        child.id,
        placement,
        'attempt'
      );
      expect(reactivated).toMatchObject({
        status: 'queued',
        workspaceId: null,
        agentConfigurationId: 'chosen',
      });
      mocks.start.mockClear();
      await startRecoveryTask(env, context, reactivated, row.chat, placement);
      expect(mocks.start).toHaveBeenCalledWith(
        env,
        expect.objectContaining({
          taskId: child.id,
          agentType: 'claude-code',
          model: savedNulls ? null : 'claude-opus-5',
          effort: 'high',
          systemPromptAppend: savedNulls ? null : 'run prompt',
        }),
        { reactivate: true }
      );
      expect(
        sqlite
          .prepare(`SELECT agent_configuration_id AS account FROM tasks WHERE id=?`)
          .get(child.id)
      ).toEqual({ account: 'chosen' });
    }
  );

  it('explicit settings override skill, skill overrides profile, and project defaults apply without either', async () => {
    sqlite.exec(
      `INSERT INTO skills (id, project_id, user_id, name, model, effort, default_profile_id) VALUES ('skill','project','owner','Skill','claude-opus-5','medium','profile')`
    );
    expect((await dispatch({ skillId: 'skill' })).error).toBeUndefined();
    expect(mocks.start).toHaveBeenLastCalledWith(
      env,
      expect.objectContaining({ model: 'claude-opus-5', effort: 'medium' })
    );
    expect(
      (await dispatch({ skillId: 'skill', model: 'claude-sonnet-5', effort: 'max' })).error
    ).toBeUndefined();
    expect(mocks.start).toHaveBeenLastCalledWith(
      env,
      expect.objectContaining({ model: 'claude-sonnet-5', effort: 'max' })
    );
    sqlite
      .prepare(
        `UPDATE projects SET default_agent_type='claude-code', agent_defaults=? WHERE id='project'`
      )
      .run(JSON.stringify({ 'claude-code': { model: 'claude-opus-5' } }));
    expect((await dispatch({ agentProfileId: undefined })).error).toBeUndefined();
    expect(mocks.start).toHaveBeenLastCalledWith(
      env,
      expect.objectContaining({ model: 'claude-opus-5' })
    );
  });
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
        (
          await dispatch({
            model: 'claude-opus-5',
            effort: 'high',
            agentConfigurationId: 'chosen',
            resourceRequirements: { requiredOs: 'linux' },
          })
        ).error
      ).toBeUndefined();
      const child = children()[0]!;
      sqlite.prepare(`UPDATE tasks SET status='failed' WHERE id=?`).run(child.id);
      // Editing the profile must not change an ordinary retry's saved agent.
      sqlite.exec(
        `UPDATE agent_profiles SET agent_type='openai-codex', model='gpt-6.2-astra', effort='medium' WHERE id='profile'`
      );
      mocks.start.mockClear();
      // Explicitly selecting that edited profile does opt into its new agent,
      // so the retained Claude account must still be rejected.
      const incompatible =
        surface === 'mcp'
          ? await handleRetrySubtask(1, { taskId: child.id, agentProfileId: 'profile' }, token, env)
          : await samRetry(
              { taskId: child.id, agentProfileId: 'profile' },
              { env: env as unknown as Record<string, unknown>, userId: 'owner' }
            );
      expect(JSON.stringify(incompatible)).toContain('but this chat runs openai-codex');
      expect(mocks.start).not.toHaveBeenCalled();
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
        expect.objectContaining({
          agentType: 'claude-code',
          model: 'claude-opus-5',
          effort: 'high',
        })
      );
      const startedId = mocks.start.mock.calls[0]![1].taskId;
      expect(
        sqlite
          .prepare(`SELECT agent_configuration_id AS account FROM tasks WHERE id=?`)
          .get(startedId)
      ).toEqual({ account: 'chosen' });
      const storedResources = sqlite
        .prepare(
          'SELECT resource_requirement_plan_json AS plan, resolved_reservation_json AS reservation FROM tasks WHERE id=?'
        )
        .get(startedId) as { plan: string; reservation: string };
      expect(JSON.parse(storedResources.plan).intent.task).toMatchObject({ requiredOs: 'linux' });
      expect(JSON.parse(storedResources.reservation)).toMatchObject({ requiredOs: 'linux' });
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
    {
      name: 'incompatible provider dialect',
      setup: async () => {
        await account('bad');
        sqlite
          .prepare(`UPDATE cc_configurations SET settings_json=? WHERE id='bad'`)
          .run(JSON.stringify({ dialect: 'gemini' }));
      },
      message: 'gemini',
    },
    {
      name: 'malformed provider settings',
      setup: async () => {
        await account('bad');
        sqlite.exec(`UPDATE cc_configurations SET settings_json='broken' WHERE id='bad'`);
      },
      message: 'invalid provider settings',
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

  it('refuses account/profile agent mismatch even when explicit agentType matches the account; owner control starts', async () => {
    await account('different-agent', 'owner', 'opencode', 'api-key');
    const refused = await dispatch({
      agentType: 'opencode',
      model: 'custom/model',
      agentConfigurationId: 'different-agent',
    });
    expect(refused.error?.message).toContain('selected profile runs claude-code');
    expect(mocks.start).not.toHaveBeenCalled();
    expect((await dispatch({ agentConfigurationId: 'chosen' })).error).toBeUndefined();
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it('refuses a different account agent without a profile, with an owner control', async () => {
    await account('different-agent', 'owner', 'opencode', 'api-key');
    const refused = await dispatch({
      agentProfileId: undefined,
      agentType: 'claude-code',
      agentConfigurationId: 'different-agent',
    });
    expect(refused.error?.message).toContain('account is for opencode');
    expect(mocks.start).not.toHaveBeenCalled();
    expect(
      (
        await dispatch({
          agentProfileId: undefined,
          agentType: 'claude-code',
          agentConfigurationId: 'chosen',
        })
      ).error
    ).toBeUndefined();
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it('discovery returns recorded owner usage, filters agents, excludes foreign-project profile pins and isolates malformed settings', async () => {
    await account('second');
    await account('broken');
    await account('other-agent', 'owner', 'opencode', 'api-key');
    sqlite.exec(`UPDATE cc_configurations SET settings_json='broken' WHERE id='broken'`);
    seedProjectWithMember(sqlite, { projectId: 'outside', userId: 'owner', role: 'owner' });
    sqlite.exec(`INSERT INTO agent_profiles (id,project_id,user_id,name,agent_type) VALUES ('outside-profile','outside','owner','Outside profile','claude-code');
      INSERT INTO cc_profile_attachments (id,configuration_id,user_id,agent_profile_id,consumer_kind,consumer_target) VALUES ('outside-pin','chosen','owner','outside-profile','agent','claude-code');`);
    const now = Date.now();
    sqlite
      .prepare(
        `INSERT INTO credential_limit_windows (project_id,credential_reference,window_type,credential_source,provider,provider_mode,agent_type,user_id,source,status,last_event_level,utilization_percent,window_minutes,resets_at,observed_at,updated_at) VALUES ('project','cc_credentials:cred-chosen','claude.five_hour','user','anthropic','direct','claude-code','owner','claude-acp.rate_limit','allowed','warning',73,300,?,?,?)`
      )
      .run(now + 3600000, now, now);
    const response = await handleListDispatchAccounts(1, { agentType: 'claude-code' }, token, env);
    expect(response.error).toBeUndefined();
    const choices = JSON.parse(
      (response.result as { content: { text: string }[] }).content[0]!.text
    );
    expect(choices.accounts.map((entry: { id: string }) => entry.id).sort()).toEqual([
      'broken',
      'chosen',
      'second',
    ]);
    expect(choices.accounts.find((entry: { id: string }) => entry.id === 'chosen')).toMatchObject({
      provider: 'anthropic',
      kind: 'oauth-token',
      windows: [{ utilizationPercent: 73, windowMinutes: 300 }],
      profiles: [],
    });
    expect(choices.accounts.find((entry: { id: string }) => entry.id === 'broken')).toMatchObject({
      compatible: false,
    });
    expect(JSON.stringify(choices)).not.toContain('Outside profile');
    expect((await dispatch({ agentConfigurationId: 'chosen' })).error).toBeUndefined();
  });

  it('lists only the launching user accounts and their visible profile pins, with no credential ids', async () => {
    await account('foreign', 'member');
    sqlite.exec(
      `INSERT INTO cc_profile_attachments (id, configuration_id, user_id, agent_profile_id, consumer_kind, consumer_target,is_active) VALUES ('pin','chosen','owner','profile','agent','claude-code',1)`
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
    const choices = JSON.parse((result.result as { content: { text: string }[] }).content[0]!.text);
    expect(
      choices.accounts.find((entry: { id: string }) => entry.id === 'chosen').profiles
    ).toEqual([{ id: 'profile', name: 'Profile', agentType: 'claude-code', active: true }]);
    sqlite.exec(`UPDATE cc_profile_attachments SET is_active=0 WHERE id='pin'`);
    const paused = await handleListDispatchAccounts(1, {}, token, env);
    const pausedChoices = JSON.parse(
      (paused.result as { content: { text: string }[] }).content[0]!.text
    );
    expect(
      pausedChoices.accounts.find((entry: { id: string }) => entry.id === 'chosen').profiles
    ).toEqual([{ id: 'profile', name: 'Profile', agentType: 'claude-code', active: false }]);
  });
});
