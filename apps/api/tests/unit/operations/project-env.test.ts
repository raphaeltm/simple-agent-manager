import {
  samProjectEnvList,
  samProjectEnvRemove,
  samProjectEnvSet,
} from '@simple-agent-manager/operations';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { createOperationPorts } from '../../../src/operation-ports';
import { getWorkspaceRuntimeAssets } from '../../../src/services/workspace-runtime-assets';
import {
  callMcpTool,
  createJsonKv,
  createMcpApp,
  seedActiveMcpWorkspace,
  storeMcpToken,
  toolResult,
} from '../../helpers/mcp-route';
import {
  createAllSchemaTables,
  createDeclaredIndexes,
  createSqliteD1,
} from '../../helpers/sqlite-d1';

const projectId = 'project-a';
const otherProjectId = 'project-b';

describe('project environment operations on SQLite', () => {
  let sqlite: Database.Database;
  let env: Env;
  function ctx(userId = 'owner', tokenProject = projectId) {
    return {
      env,
      ports: createOperationPorts(env),
      requestId: 'test',
      actor: {
        userId,
        via: 'workspace-agent' as const,
        scopes: new Set(['sam.read', 'sam.write'] as const),
        workspace: { projectId: tokenProject, workspaceId: 'workspace-a' },
      },
    };
  }
  const set = (key: string, value = 'public value', userId = 'owner', target = projectId) =>
    samProjectEnvSet.run(ctx(userId), { projectId: target, key, value });
  const remove = (key: string, userId = 'owner', target = projectId) =>
    samProjectEnvRemove.run(ctx(userId), { projectId: target, key });
  function seed(key: string, secret = false, requestId: string | null = null, project = projectId) {
    sqlite
      .prepare(
        `INSERT INTO project_runtime_env_vars
      (id,project_id,user_id,env_key,stored_value,is_secret,secret_request_id)
      VALUES (?,?,?,?,?,?,?)`
      )
      .run(`${project}-${key}`, project, 'owner', key, 'hidden fixture', Number(secret), requestId);
  }
  const row = (key: string, project = projectId) =>
    sqlite
      .prepare('SELECT * FROM project_runtime_env_vars WHERE project_id=? AND env_key=?')
      .get(project, key);

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    createDeclaredIndexes(sqlite, [schema.projectRuntimeEnvVars]);
    env = {
      DATABASE: createSqliteD1(sqlite),
      MAX_PROJECT_RUNTIME_ENV_VARS_PER_PROJECT: '2',
      MAX_PROJECT_RUNTIME_ENV_VALUE_BYTES: '8',
    } as Env;
    for (const id of [projectId, otherProjectId]) {
      sqlite.prepare('INSERT INTO projects (id) VALUES (?)').run(id);
      sqlite
        .prepare(
          "INSERT INTO project_members (project_id,user_id,role,status) VALUES (?,?,'owner','active')"
        )
        .run(id, 'owner');
    }
    sqlite
      .prepare(
        "INSERT INTO project_members (project_id,user_id,role,status) VALUES (?,?,'viewer','active')"
      )
      .run(projectId, 'viewer');
  });
  afterEach(() => sqlite.close());

  it('reserves project network recording consent for project settings', async () => {
    const key = 'SAM_NETWORK_AUDIT';
    await expect(set(key, '1')).rejects.toThrow();
    expect(row(key)).toBeUndefined();
    seed(key);
    await expect(remove(key)).rejects.toThrow();
    expect(row(key)).toMatchObject({ stored_value: 'hidden fixture' });
  });

  it('sets, lists and removes for the owner', async () => {
    await set('SETTING', 'one');
    expect(await samProjectEnvList.run(ctx(), { projectId })).toMatchObject({
      envVars: [{ key: 'SETTING', value: 'one', isSecret: false }],
    });
    await set('SETTING', 'two');
    expect(row('SETTING')).toMatchObject({ stored_value: 'two' });
    await remove('SETTING');
    expect(row('SETTING')).toBeUndefined();
  });

  it('lists only the token project, with an owner control for the other project', async () => {
    seed('LOCAL');
    seed('OTHER', false, null, otherProjectId);
    expect(await samProjectEnvList.run(ctx(), { projectId })).toMatchObject({
      envVars: [{ key: 'LOCAL' }],
    });
    const other = await samProjectEnvList.run(ctx('owner', otherProjectId), {
      projectId: otherProjectId,
    });
    expect(other.envVars.map((item) => item.key)).toEqual(['OTHER']);
    await expect(samProjectEnvList.run(ctx(), { projectId: otherProjectId })).rejects.toThrow();
  });

  it('cannot mutate another project even when the actor owns both', async () => {
    seed('OTHER', false, null, otherProjectId);
    await expect(set('OTHER', 'new', 'owner', otherProjectId)).rejects.toThrow();
    await expect(remove('OTHER', 'owner', otherProjectId)).rejects.toThrow();
    expect(row('OTHER', otherProjectId)).toMatchObject({ stored_value: 'hidden fixture' });
    await samProjectEnvSet.run(ctx('owner', otherProjectId), {
      projectId: otherProjectId,
      key: 'OTHER',
      value: 'new',
    });
    await samProjectEnvRemove.run(ctx('owner', otherProjectId), {
      projectId: otherProjectId,
      key: 'OTHER',
    });
    expect(row('OTHER', otherProjectId)).toBeUndefined();
  });

  it.each([
    [true, null],
    [false, 'request-a'],
  ] as const)(
    'never exposes, overwrites or deletes protected values (%s, %s)',
    async (secret, request) => {
      seed('PROTECTED', secret, request);
      const result = await samProjectEnvList.run(ctx(), { projectId });
      expect(JSON.stringify(result)).not.toContain('hidden fixture');
      expect(result.envVars[0]).toMatchObject({ key: 'PROTECTED', value: null, isSecret: true });
      await expect(set('PROTECTED', 'new')).rejects.toThrow(/request_secret|settings/);
      await expect(remove('PROTECTED')).rejects.toThrow(/request_secret|settings/);
      expect(row('PROTECTED')).toMatchObject({
        stored_value: 'hidden fixture',
        secret_request_id: request,
        is_secret: Number(secret),
      });
      await set('PUBLIC', 'ok');
      await remove('PUBLIC');
    }
  );

  it('refuses secret creation', async () => {
    await expect(
      samProjectEnvSet.run(ctx(), { projectId, key: 'SECRET', value: 'secret', isSecret: true })
    ).rejects.toThrow(/request_secret/);
    expect(row('SECRET')).toBeUndefined();
    await set('PUBLIC', 'ok');
  });

  it.each(['viewer', 'outsider'])('requires the REST capabilities for %s', async (user) => {
    seed('PUBLIC');
    await expect(samProjectEnvList.run(ctx(user), { projectId })).rejects.toThrow();
    await expect(set('PUBLIC', 'new', user)).rejects.toThrow();
    await expect(remove('PUBLIC', user)).rejects.toThrow();
    expect(row('PUBLIC')).toMatchObject({ stored_value: 'hidden fixture' });
    await set('PUBLIC', 'ok');
    await remove('PUBLIC');
  });

  it('enforces value-byte and per-project count limits, allowing replacements at the limit', async () => {
    await expect(set('LARGE', 'é'.repeat(5))).rejects.toThrow(/max size/);
    await set('FIRST', 'é'.repeat(4));
    await set('SECOND', 'ok');
    await expect(set('THIRD', 'no')).rejects.toThrow(/Maximum/);
    await set('FIRST', 'changed');
    await remove('SECOND');
    await set('THIRD', 'ok');
  });

  it.each(['BAD-KEY', '', 'A B'])('uses REST key validation for %j', async (key) => {
    await expect(set(key, 'ok')).rejects.toThrow();
    await expect(remove(key)).rejects.toThrow();
  });
  it.each(['PATH', 'LD_PRELOAD', 'BASH_ENV', 'SAM_TEST_SETTING'])(
    'preserves REST name policy for %s',
    async (key) => {
      await set(key, 'ok');
      await remove(key);
    }
  );
  it('scopes each SQL mutation when the same key exists in both projects', async () => {
    seed('SHARED');
    seed('SHARED', false, null, otherProjectId);
    await set('SHARED', 'local');
    expect(row('SHARED')).toMatchObject({ stored_value: 'local' });
    expect(row('SHARED', otherProjectId)).toMatchObject({ stored_value: 'hidden fixture' });
    await remove('SHARED');
    expect(row('SHARED')).toBeUndefined();
    expect(row('SHARED', otherProjectId)).toMatchObject({ stored_value: 'hidden fixture' });
  });

  it.each(['set', 'remove'] as const)(
    'protects a secret saved after the pre-read, before %s SQL',
    async (method) => {
      await set('RACING', 'public');
      const prepare = env.DATABASE.prepare.bind(env.DATABASE);
      let raced = false;
      env.DATABASE.prepare = (query) => {
        if (
          !raced &&
          query.startsWith(
            method === 'set'
              ? 'INSERT INTO project_runtime_env_vars'
              : 'DELETE FROM project_runtime_env_vars'
          )
        ) {
          raced = true;
          sqlite
            .prepare(
              "UPDATE project_runtime_env_vars SET is_secret=1, stored_value='concurrent secret' WHERE env_key='RACING'"
            )
            .run();
        }
        return prepare(query);
      };
      await expect(method === 'set' ? set('RACING', 'new') : remove('RACING')).rejects.toThrow(
        /request_secret|settings/
      );
      expect(raced).toBe(true);
      expect(row('RACING')).toMatchObject({ is_secret: 1, stored_value: 'concurrent secret' });
    }
  );

  it('enforces count again inside the insert if the last slot is filled after the pre-read', async () => {
    await set('FIRST', 'ok');
    const prepare = env.DATABASE.prepare.bind(env.DATABASE);
    let raced = false;
    env.DATABASE.prepare = (query) => {
      if (!raced && query.startsWith('INSERT INTO project_runtime_env_vars')) {
        raced = true;
        seed('CONCURRENT');
      }
      return prepare(query);
    };
    await expect(set('LAST', 'no')).rejects.toThrow(/Maximum/);
    expect(raced).toBe(true);
    expect(row('LAST')).toBeUndefined();
  });

  it('runs through the real MCP entry and reaches a new session with a different profile', async () => {
    env.KV = createJsonKv();
    const token = { taskId: 'task-a', projectId, userId: 'owner', workspaceId: 'workspace-a' };
    seedActiveMcpWorkspace(sqlite, token);
    await storeMcpToken(env.KV, 'test-token', token);
    for (const profile of ['profile-a', 'profile-b']) {
      sqlite
        .prepare('INSERT INTO agent_profiles (id, project_id, user_id) VALUES (?, ?, ?)')
        .run(profile, projectId, 'owner');
    }
    const startSession = (profile: string) =>
      sqlite
        .prepare(
          'INSERT INTO agent_sessions (id,workspace_id,user_id,agent_profile_id) VALUES (?,?,?,?)'
        )
        .run(profile + '-session', token.workspaceId, 'owner', profile);
    startSession('profile-a');
    const db = drizzle(env.DATABASE, { schema });
    const prior = await getWorkspaceRuntimeAssets(
      db,
      { workspaceId: token.workspaceId, agentSessionId: 'profile-a-session' },
      'unused-key'
    );
    expect(prior.envVars).toEqual([]);
    const app = await createMcpApp();
    const saved = toolResult<{ saved: boolean; effect: string }>(
      await callMcpTool(app, env, 'test-token', 'project_env_write', {
        method: 'set',
        key: 'PROJECT_SETTING',
        value: 'shared',
      })
    );
    expect(saved.saved).toBe(true);
    expect(saved.effect).toContain('next agent start');
    startSession('profile-b');
    const next = await getWorkspaceRuntimeAssets(
      db,
      { workspaceId: token.workspaceId, agentSessionId: 'profile-b-session' },
      'unused-key'
    );
    expect(next.envVars).toContainEqual({
      key: 'PROJECT_SETTING',
      value: 'shared',
      isSecret: false,
    });
    expect(prior.envVars).toEqual([]);
    const listed = toolResult<{ envVars: unknown[] }>(
      await callMcpTool(app, env, 'test-token', 'project_env_read', { method: 'list' })
    );
    expect(listed.envVars).toContainEqual({
      key: 'PROJECT_SETTING',
      value: 'shared',
      isSecret: false,
    });
    for (const args of [
      { method: 'set', key: 'PROJECT_SETTING', value: 'bad', projectId: otherProjectId },
      { method: 'set', key: 'SECRET', value: 'hidden', isSecret: true },
    ]) {
      expect(
        (await callMcpTool(app, env, 'test-token', 'project_env_write', args)).error
      ).toBeDefined();
    }
    toolResult(
      await callMcpTool(app, env, 'test-token', 'project_env_write', {
        method: 'remove',
        key: 'PROJECT_SETTING',
      })
    );
    expect(
      (
        await getWorkspaceRuntimeAssets(
          db,
          { workspaceId: token.workspaceId, agentSessionId: 'profile-b-session' },
          'unused-key'
        )
      ).envVars
    ).toEqual([]);
  });
});
