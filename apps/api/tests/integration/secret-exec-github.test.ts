import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { exportPKCS8, exportSPKI } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../../src/services/node-agent', async () => ({
  ...(await vi.importActual<typeof import('../../src/services/node-agent')>(
    '../../src/services/node-agent'
  )),
  fetchNodeAgent: boundary.fetch,
}));

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { AppError } from '../../src/middleware/error';
import { mcpRoutes } from '../../src/routes/mcp';
import type { JsonRpcResponse } from '../../src/routes/mcp/_helpers';
import { gitTokenRoutes } from '../../src/routes/workspaces/runtime-git-token';
import { signCurrentWorkspaceCallbackToken } from '../../src/services/jwt';
import type { McpTokenData } from '../../src/services/mcp-token';
import { createAllSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';

const INSTALLATION = '9001';
const REPO_ID = 42;
const MINTED = 'synthetic-minted-value';
const BASIC = btoa(`x-access-token:${MINTED}`);
const UPSTREAM = 'synthetic-upstream-text';

let appKey: string;
let publicKey: string;
beforeAll(async () => {
  const keys = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  appKey = await exportPKCS8(keys.privateKey);
  publicKey = await exportSPKI(keys.publicKey);
});

/** What GitHub answers. Each test changes only the part it is about. */
interface GitHub {
  signIn: { status: number };
  accessible: Array<{ id: number; full_name: string }>;
  accessStatus: number;
  granted: Record<string, string>;
  detailStatus: number;
  mintStatus: (permissions: Record<string, string> | undefined) => number;
  mints: Array<{ permissions?: Record<string, string>; repository_ids?: number[] }>;
  accessChecks: number;
  /** Sent with every refusal. */
  refusalHeaders: Record<string, string>;
  /** Runs inside the access check, before GitHub answers. */
  onAccessCheck: () => void;
}
let gitHub: GitHub;
let sqlite: Database.Database;
let kv: Map<string, string>;
let logs: string[];
let refuseCacheWrites: boolean;

const policy = (permissions: Record<string, string>) =>
  JSON.stringify({
    mode: 'custom',
    repositoryScope: 'project',
    permissions: {
      contents: 'read',
      pullRequests: 'none',
      issues: 'none',
      actions: 'none',
      packages: 'none',
      ...permissions,
    },
  });

function insert(table: string, row: Record<string, unknown>) {
  const names = Object.keys(row);
  sqlite
    .prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`)
    .run(...Object.values(row));
}

beforeEach(() => {
  gitHub = {
    signIn: { status: 200 },
    accessible: [{ id: REPO_ID, full_name: 'octo/app' }],
    accessStatus: 200,
    granted: {
      checks: 'read',
      contents: 'write',
      issues: 'write',
      metadata: 'read',
      pull_requests: 'write',
      workflows: 'write',
    },
    detailStatus: 200,
    mintStatus: () => 201,
    mints: [],
    accessChecks: 0,
    refusalHeaders: {},
    onAccessCheck: () => {},
  };
  logs = [];
  refuseCacheWrites = false;
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    });
  }
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = `${init?.method ?? 'GET'} ${url.pathname}`;
    const refused = (status: number) =>
      Response.json({ message: UPSTREAM }, { status, headers: gitHub.refusalHeaders });
    if (path === `GET /user/installations/${INSTALLATION}/repositories`) {
      gitHub.accessChecks++;
      gitHub.onAccessCheck();
      if (gitHub.accessStatus !== 200) return refused(gitHub.accessStatus);
      return Response.json({
        total_count: gitHub.accessible.length,
        repositories: gitHub.accessible.map((repo) => ({
          ...repo,
          node_id: `R_${repo.id}`,
          private: true,
          default_branch: 'main',
        })),
      });
    }
    if (path === `GET /app/installations/${INSTALLATION}`) {
      if (gitHub.detailStatus !== 200) return refused(gitHub.detailStatus);
      return Response.json({
        id: Number(INSTALLATION),
        account: { id: 7, login: 'octo', type: 'Organization' },
        permissions: gitHub.granted,
      });
    }
    if (path === `POST /app/installations/${INSTALLATION}/access_tokens`) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      gitHub.mints.push(body);
      const status = gitHub.mintStatus(body.permissions);
      if (status !== 201) return refused(status);
      return Response.json(
        // GitHub never returns the same token twice.
        {
          token: gitHub.mints.length === 1 ? MINTED : `${MINTED}-${gitHub.mints.length}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        { status }
      );
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  boundary.fetch.mockReset().mockImplementation(async (_node, _env, _url, options) =>
    Response.json({
      jobId: JSON.parse(String(options.body)).jobId,
      status: 'completed',
      stdout: '',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      redacted: false,
      truncated: false,
      execution: { containerId: '', user: '', cwd: '/', environmentMode: 'placeholder' },
    })
  );

  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  for (const id of ['user', 'teammate']) {
    insert('users', { id, email: `${id}@example.test`, status: 'active', role: 'user' });
    insert('project_members', {
      project_id: 'project',
      user_id: id,
      role: 'owner',
      status: 'active',
    });
  }
  insert('github_installations', {
    id: 'inst',
    user_id: 'teammate',
    installation_id: INSTALLATION,
    external_installation_id: INSTALLATION,
  });
  insert('projects', {
    id: 'project',
    user_id: 'teammate',
    installation_id: 'inst',
    repository: 'octo/app',
    repo_provider: 'github',
    github_repo_id: REPO_ID,
  });
  insert('nodes', { id: 'node', user_id: 'user', status: 'running' });
  insert('workspaces', {
    id: 'ws',
    user_id: 'user',
    project_id: 'project',
    installation_id: 'inst',
    node_id: 'node',
    status: 'running',
  });
  insert('agent_sessions', { id: 'session', workspace_id: 'ws', user_id: 'user' });
  kv = new Map();
});
afterEach(() => {
  sqlite.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function addProfile(id: string, row: Record<string, unknown>) {
  insert('agent_profiles', { id, project_id: 'project', user_id: 'user', name: id, ...row });
}
const runWith = (profile: string | null) =>
  sqlite
    .prepare("UPDATE agent_sessions SET agent_profile_id = ? WHERE id = 'session'")
    .run(profile);

function testEnv(): Env {
  return {
    DATABASE: createSqliteD1(sqlite),
    KV: {
      get: async (key: string) => {
        const value = kv.get(key);
        return value ? JSON.parse(value) : null;
      },
      put: async (key: string, value: string) => {
        if (refuseCacheWrites && key.startsWith('github-installation-'))
          throw new Error('KV PUT failed: 429');
        kv.set(key, value);
      },
      delete: async (key: string) => void kv.delete(key),
    },
    GITHUB_USER_ACCESS_TOKEN_LOCK: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () =>
          gitHub.signIn.status === 200
            ? Response.json({ accessToken: 'synthetic-user-value', accessTokenExpiresAt: null })
            : new Response(null, { status: gitHub.signIn.status }),
      }),
    },
    GITHUB_APP_ID: '1',
    GITHUB_APP_PRIVATE_KEY: appKey,
    ENCRYPTION_KEY: btoa('01234567890123456789012345678901'),
    JWT_PRIVATE_KEY: appKey,
    JWT_PUBLIC_KEY: publicKey,
    BASE_DOMAIN: 'synthetic.example',
  } as unknown as Env;
}

async function exec(args: Record<string, unknown>): Promise<JsonRpcResponse> {
  const token: McpTokenData = {
    taskId: 'task',
    workspaceId: 'ws',
    agentSessionId: 'session',
    userId: 'user',
    projectId: 'project',
    createdAt: new Date().toISOString(),
  };
  kv.set('mcp:synthetic-test-token', JSON.stringify(token));
  const response = await mcpRoutes.request(
    '/',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer synthetic-test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'exec_with_secrets', arguments: args },
      }),
    },
    testEnv()
  );
  return response.json();
}

/** The workspace's own credential helper, as the VM agent calls it. */
async function gitToken(): Promise<Response> {
  const env = testEnv();
  const app = new Hono<{ Bindings: Env }>();
  app.onError((err, c) =>
    err instanceof AppError ? c.json(err.toJSON(), err.statusCode as 403) : c.json({}, 500)
  );
  app.route('/', gitTokenRoutes);
  const token = await signCurrentWorkspaceCallbackToken('ws', env);
  return app.request(
    '/ws/git-token',
    { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
    env
  );
}

const read = { argv: ['gh', 'pr', 'view'], secretNames: [], github: { access: 'read' } };
const write = {
  argv: ['gh', 'pr', 'comment'],
  secretNames: [],
  github: { access: 'write' },
  idempotencyKey: 'comment-1',
};
const sentToVm = () =>
  boundary.fetch.mock.calls.map((call) => JSON.parse(String(call[3].body)) as Record<string, any>);

function expectRefused(response: JsonRpcResponse, reason: string) {
  expect(response.error?.message).toContain(`No GitHub token (${reason})`);
  expect(boundary.fetch).not.toHaveBeenCalled();
  const log = logs.find((line) => line.includes('secret_exec.github_token_refused'));
  expect(log).toContain(reason);
  // Upstream text can quote credential material, so the agent never sees it.
  expect(JSON.stringify(response)).not.toContain(UPSTREAM);
}

describe('exec_with_secrets github access', () => {
  it('sends the VM a token for this job only, and never repeats it anywhere else', async () => {
    const response = await exec(read);

    expect(response.error).toBeUndefined();
    const [job] = sentToVm();
    expect(job!.secretNames).toEqual(['GH_TOKEN', 'GITHUB_TOKEN', 'SAM_GITHUB_TOKEN_BASIC']);
    expect(job!.managedEnv).toEqual([
      { key: 'GH_TOKEN', value: MINTED, isSecret: true },
      { key: 'GITHUB_TOKEN', value: MINTED, isSecret: true },
      { key: 'SAM_GITHUB_TOKEN_BASIC', value: BASIC, isSecret: true },
    ]);
    expect(job!.env).toMatchObject({ SAM_GITHUB_TOKEN_INJECTED: '1' });
    expect(job!.env.GIT_CONFIG_PARAMETERS).toContain('credential.https://github.com.helper=');
    // An older VM agent rejects fields it does not know.
    expect(job).not.toHaveProperty('github');
    for (const text of [JSON.stringify(response), ...logs]) {
      expect(text).not.toContain(MINTED);
      expect(text).not.toContain(BASIC);
    }
    const issued = logs.find((line) => line.includes('secret_exec.github_token_issued'));
    expect(issued).toContain('expiresAt');
  });

  it('read lowers everything the App was granted, for this repository only', async () => {
    await exec(read);
    expect(gitHub.mints).toEqual([
      {
        repository_ids: [REPO_ID],
        permissions: {
          checks: 'read',
          contents: 'read',
          issues: 'read',
          metadata: 'read',
          pull_requests: 'read',
        },
      },
    ]);
  });

  it('write without a profile limit carries what the App was granted', async () => {
    expect((await exec(write)).error).toBeUndefined();
    expect(gitHub.mints).toEqual([{ repository_ids: [REPO_ID] }]);
  });

  it('gives a request without github no token and leaves its payload alone', async () => {
    expect(
      (await exec({ argv: ['true'], secretNames: [], env: { A: '1' } })).error
    ).toBeUndefined();
    expect(sentToVm()[0]).toMatchObject({ secretNames: [], managedEnv: [], env: { A: '1' } });
    expect(gitHub).toMatchObject({ mints: [], accessChecks: 0 });
  });

  it('retries with the same job identity, although the token is minted again', async () => {
    await exec(write);
    kv.clear();
    await exec(write);
    const [first, second] = sentToVm();
    expect(gitHub.mints).toHaveLength(2);
    expect(second!.managedEnv).not.toEqual(first!.managedEnv);
    expect(second).toMatchObject({ jobId: first!.jobId, fingerprint: first!.fingerprint });
    await exec({ ...write, github: { access: 'read' } });
    expect(sentToVm()[2]!.fingerprint).not.toBe(first!.fingerprint);
  });

  it.each([
    ['write without an idempotencyKey', { ...write, idempotencyKey: undefined }],
    ['an unknown access level', { ...read, github: { access: 'admin' } }],
    ['an unknown option', { ...read, github: { access: 'read', repository: 'octo/other' } }],
    ['selecting GH_TOKEN', { ...read, secretNames: ['GH_TOKEN'] }],
    ['setting GITHUB_TOKEN', { ...read, env: { GITHUB_TOKEN: 'mine' } }],
    ['setting the shim marker', { ...read, env: { SAM_GITHUB_TOKEN_INJECTED: '1' } }],
    ['setting the encoded form', { ...read, env: { SAM_GITHUB_TOKEN_BASIC: 'mine' } }],
  ])('rejects %s before asking GitHub for anything', async (_name, args) => {
    expect((await exec(args)).error?.code).toBe(-32602);
    expect(gitHub).toMatchObject({ mints: [], accessChecks: 0 });
    expect(boundary.fetch).not.toHaveBeenCalled();
  });

  it('replaces a stored GH_TOKEN variable for this job and keeps other stored variables', async () => {
    for (const [name, value, secret] of [
      ['GH_TOKEN', 'unreadable-cipher', 1],
      ['PLAIN', 'kept', 0],
    ] as const) {
      insert('project_runtime_env_vars', {
        id: name,
        project_id: 'project',
        env_key: name,
        stored_value: value,
        is_secret: secret,
      });
    }
    expect((await exec(read)).error).toBeUndefined();
    const managed = sentToVm()[0]!.managedEnv as Array<{ key: string; value: string }>;
    expect(managed.filter((item) => item.key === 'GH_TOKEN').map((item) => item.value)).toEqual([
      MINTED,
    ]);
    expect(managed).toContainEqual({ key: 'PLAIN', value: 'kept', isSecret: false });
  });

  it('does not claim a retried write never ran when the retry gets no token', async () => {
    expect((await exec(write)).error).toBeUndefined();
    boundary.fetch.mockClear();
    gitHub.accessStatus = 500;
    const retry = await exec(write);
    expectRefused(retry, 'github_unavailable');
    expect(retry.error?.message).toContain('an earlier call with this idempotencyKey');
    expect(retry.error?.message).not.toContain('The command did not run');
    // The control: nothing can have run before a request that has no key.
    expect((await exec(read)).error?.message).toContain('The command did not run.');
  });

  it('keeps git settings stored for the project', async () => {
    insert('project_runtime_env_vars', {
      id: 'git-config',
      project_id: 'project',
      env_key: 'GIT_CONFIG_PARAMETERS',
      stored_value: "'core.pager=less'",
      is_secret: 0,
    });
    await exec(read);
    const [job] = sentToVm();
    expect(job!.env.GIT_CONFIG_PARAMETERS).toMatch(/^'core\.pager=less' 'credential\./);
    expect(JSON.stringify(job!.managedEnv)).not.toContain('GIT_CONFIG_PARAMETERS');
  });

  it('keeps git settings the request passes', async () => {
    await exec({ ...read, env: { GIT_CONFIG_PARAMETERS: "'core.pager=cat'" } });
    expect(sentToVm()[0]!.env.GIT_CONFIG_PARAMETERS).toMatch(/^'core\.pager=cat' 'credential\./);
  });
});

describe('the profile that limits the token', () => {
  it('is the running session’s, not the workspace’s, in both directions', async () => {
    addProfile('open', {});
    addProfile('narrow', { github_cli_policy: policy({ issues: 'write' }) });
    const hint = sqlite.prepare("UPDATE workspaces SET agent_profile_hint = ? WHERE id = 'ws'");

    hint.run('open');
    runWith('narrow');
    await exec(write);
    expect(gitHub.mints.at(-1)?.permissions).toEqual({ contents: 'read', issues: 'write' });

    hint.run('narrow');
    runWith('open');
    await exec({ ...write, idempotencyKey: 'comment-2' });
    expect(gitHub.mints.at(-1)?.permissions).toBeUndefined();
  });

  it('is the workspace’s when the chat was opened without one', async () => {
    addProfile('narrow', { github_cli_policy: policy({ issues: 'write' }) });
    sqlite.exec("UPDATE workspaces SET agent_profile_hint = 'narrow'");
    runWith(null);
    await exec(write);
    expect(gitHub.mints.at(-1)?.permissions).toEqual({ contents: 'read', issues: 'write' });
  });

  it('limits a member who runs a teammate’s project profile', async () => {
    addProfile('shared', { user_id: 'teammate', github_cli_policy: policy({ issues: 'write' }) });
    runWith('shared');
    await exec(write);
    expect(gitHub.mints.at(-1)?.permissions).toEqual({ contents: 'read', issues: 'write' });
    await exec(read);
    expect(gitHub.mints.at(-1)?.permissions).toEqual({
      contents: 'read',
      issues: 'read',
      metadata: 'read',
    });
  });

  it('refuses write when it allows none, while read still works', async () => {
    addProfile('reader', { github_cli_policy: policy({}) });
    runWith('reader');
    expectRefused(await exec(write), 'profile_policy_no_write');
    expect(gitHub.mints).toEqual([]);
    expect((await exec(read)).error).toBeUndefined();
  });

  it('refuses both when its setting cannot be read', async () => {
    addProfile('broken', { github_cli_policy: '{invalid' });
    runWith('broken');
    expectRefused(await exec(read), 'profile_policy_invalid');
    expect(gitHub.mints).toEqual([]);
  });
});

describe('the workspace’s own credential helper', () => {
  const hint = (profile: string) =>
    sqlite.prepare("UPDATE workspaces SET agent_profile_hint = ? WHERE id = 'ws'").run(profile);
  const narrow = policy({ issues: 'write' });
  const minted = async () => {
    expect((await gitToken()).status).toBe(200);
    return gitHub.mints.at(-1);
  };

  it('gets everything the App was granted when no profile limits the workspace', async () => {
    expect(await minted()).toEqual({ repository_ids: [REPO_ID] });
  });

  it.each([
    ['a project profile of the person', { user_id: 'user' }],
    ['a teammate’s project profile', { user_id: 'teammate' }],
    ['the person’s own global profile', { user_id: 'user', project_id: null }],
  ])('is limited by %s, including its write access', async (_name, row) => {
    addProfile('limited', { ...row, github_cli_policy: narrow });
    hint('limited');
    // The running session's profile is for jobs, not for this helper.
    addProfile('open', {});
    runWith('open');
    expect((await minted())?.permissions).toEqual({ contents: 'read', issues: 'write' });
  });

  it('never applies a profile that is not valid for this person and project', async () => {
    addProfile('foreign-project', { project_id: 'other', github_cli_policy: narrow });
    addProfile('foreign-global', {
      user_id: 'teammate',
      project_id: null,
      github_cli_policy: narrow,
    });
    for (const profile of ['foreign-project', 'foreign-global']) {
      hint(profile);
      expect((await minted())?.permissions).toBeUndefined();
      // A job refuses to run with such a profile at all.
      runWith(profile);
      expect((await exec(read)).error).toBeDefined();
      expect(boundary.fetch).not.toHaveBeenCalled();
    }
  });

  it('mints nothing when the workspace stops during the access check', async () => {
    gitHub.onAccessCheck = () => sqlite.exec("UPDATE workspaces SET status = 'stopped'");
    expect((await gitToken()).status).toBe(410);
    expect(gitHub).toMatchObject({ mints: [], accessChecks: 1 });
  });
});

describe('refusals', () => {
  it('stops at once when the person loses the repository, even with a usable cached token', async () => {
    // The control: the same person and request succeed, and leave a token in the cache.
    expect((await exec(read)).error).toBeUndefined();
    expect([...kv.keys()].some((key) => key.startsWith('github-installation-token:'))).toBe(true);
    boundary.fetch.mockClear();

    gitHub.accessible = [{ id: 7, full_name: 'octo/other' }];
    expectRefused(await exec(read), 'repository_access_revoked');
    expect(gitHub.mints).toHaveLength(1);
  });

  it('refuses a repository recreated under the same name', async () => {
    gitHub.accessible = [{ id: REPO_ID + 1, full_name: 'octo/app' }];
    expectRefused(await exec(read), 'repository_access_revoked');
  });

  it('refuses a member removed from the project before any GitHub call', async () => {
    sqlite.exec("UPDATE project_members SET status = 'removed' WHERE user_id = 'user'");
    const response = await exec(read);
    expect(response.error).toBeDefined();
    expect(response).not.toHaveProperty('result');
    expect(gitHub).toMatchObject({ mints: [], accessChecks: 0 });
    expect(boundary.fetch).not.toHaveBeenCalled();
  });

  it.each<[string, () => void, string]>([
    ['sign-in is missing', () => (gitHub.signIn.status = 401), 'owner_sign_in_required'],
    ['sign-in cannot be checked', () => (gitHub.signIn.status = 503), 'github_unavailable'],
    ['the sign-in was revoked', () => (gitHub.accessStatus = 401), 'owner_sign_in_required'],
    [
      'GitHub denies the installation',
      () => (gitHub.accessStatus = 403),
      'repository_access_revoked',
    ],
    ['GitHub rate limits', () => (gitHub.accessStatus = 429), 'github_unavailable'],
    [
      'GitHub rate limits the access check with 403',
      () => {
        gitHub.accessStatus = 403;
        gitHub.refusalHeaders = { 'x-ratelimit-remaining': '0' };
      },
      'github_unavailable',
    ],
    [
      'GitHub rate limits the token with 403',
      () => {
        gitHub.mintStatus = () => 403;
        gitHub.refusalHeaders = { 'retry-after': '60' };
      },
      'github_unavailable',
    ],
    ['GitHub rate limits the token', () => (gitHub.mintStatus = () => 429), 'github_unavailable'],
    [
      'the installation is gone',
      () => sqlite.exec('DELETE FROM github_installations'),
      'app_not_installed',
    ],
    ['GitHub is down', () => (gitHub.accessStatus = 500), 'github_unavailable'],
    ['the App was uninstalled', () => (gitHub.detailStatus = 404), 'app_not_installed'],
    ['the grant cannot be read', () => (gitHub.detailStatus = 502), 'github_unavailable'],
    ['GitHub refuses the token', () => (gitHub.mintStatus = () => 403), 'github_refused'],
    ['minting fails', () => (gitHub.mintStatus = () => 500), 'github_unavailable'],
    [
      'the project has no installation',
      () => sqlite.exec('UPDATE workspaces SET installation_id = NULL'),
      'app_not_installed',
    ],
    [
      'the repository is not on GitHub',
      () => sqlite.exec("UPDATE projects SET repo_provider = 'artifacts'"),
      'not_github_repository',
    ],
  ])('names the reason when %s', async (_name, change, reason) => {
    change();
    expectRefused(await exec(read), reason);
    // Only a withdrawn permission (422) is worth a second request.
    expect(gitHub.mints.length).toBeLessThanOrEqual(1);
  });
});

describe('cached state', () => {
  it('asks for the App’s permissions again when one was withdrawn', async () => {
    await exec(read);
    for (const key of [...kv.keys()]) {
      if (key.startsWith('github-installation-token:')) kv.delete(key);
    }
    delete gitHub.granted.issues;
    gitHub.mintStatus = (permissions) => (permissions?.issues ? 422 : 201);

    expect((await exec(read)).error).toBeUndefined();
    expect(gitHub.mints).toHaveLength(3);
    expect(gitHub.mints.at(-1)?.permissions).not.toHaveProperty('issues');
  });

  it('retries a refused request once, not for ever', async () => {
    gitHub.mintStatus = () => 422;
    expectRefused(await exec(read), 'github_refused');
    expect(gitHub.mints).toHaveLength(2);
  });

  it('refuses read when the App has nothing that can be read', async () => {
    gitHub.granted = { workflows: 'write' };
    expectRefused(await exec(read), 'github_refused');
    expect(gitHub.mints).toEqual([]);
  });

  it('mints a new token when the cached one would expire during the job', async () => {
    await exec(read);
    const [key, value] = [...kv].find(([name]) => name.startsWith('github-installation-token:'))!;
    kv.set(
      key,
      JSON.stringify({
        ...JSON.parse(value),
        expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
      })
    );
    // The control: 20 minutes is enough for a job with the default 10-minute limit.
    await exec(read);
    expect(gitHub.mints).toHaveLength(1);
    await exec({ ...read, timeoutMs: 30 * 60_000 });
    expect(gitHub.mints).toHaveLength(2);
  });

  it('uses the default job limit when the request names none', async () => {
    await exec(read);
    const [key, value] = [...kv].find(([name]) => name.startsWith('github-installation-token:'))!;
    // Past the ordinary refresh margin, but shorter than the default 10-minute limit.
    const expiresAt = new Date(Date.now() + 8 * 60_000).toISOString();
    const nearlyExpired = JSON.stringify({ ...JSON.parse(value), expiresAt });
    kv.set(key, nearlyExpired);
    await exec({ ...read, timeoutMs: 60_000 });
    expect(gitHub.mints).toHaveLength(1);
    await exec(read);
    expect(gitHub.mints).toHaveLength(2);
    // Sent along, or a VM with a longer default would run past the token. Other jobs keep the VM's.
    await exec({ argv: ['true'], secretNames: [] });
    expect(sentToVm().map((job) => job.timeoutMs)).toEqual([600_000, 60_000, 600_000, undefined]);
  });

  it('still answers when GitHub’s answers cannot be cached', async () => {
    refuseCacheWrites = true;
    expect((await exec(read)).error).toBeUndefined();
    expect(gitHub.mints).toHaveLength(1);
  });
});
