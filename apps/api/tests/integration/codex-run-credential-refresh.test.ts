/**
 * Capability: a Codex run refreshes, and syncs into, exactly the account it was
 * seeded with — profile pin, project pin, user default or legacy row — and never
 * the user's default by assumption.
 *
 * Real path, one real SQLite database with encrypted credentials:
 *   1. `POST /api/workspaces/:id/agent-key` (real route) seeds the run and records
 *      `agent_sessions.agent_credential_reference`;
 *   2. `POST /api/auth/codex-refresh` (real route) resolves the run's credentials and
 *      forwards to a real `CodexRefreshLock`, which calls a faked OpenAI;
 *   3. `POST /api/workspaces/:id/agent-credential-sync` (real route).
 *
 * Every attack case has an owner-path control (rule 28).
 */
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
vi.mock('../../src/services/jwt', () => ({
  verifyCallbackToken: vi.fn(async () => ({ workspace: 'w1', scope: 'workspace' })),
  signCallbackToken: vi.fn(),
  signCurrentWorkspaceCallbackToken: vi.fn(),
}));
vi.mock('../../src/services/project-data', () => ({
  createSession: vi.fn(async (...args) => args[6]),
  persistMessage: vi.fn(async () => 'notice'),
  getActivePolicies: vi.fn(async () => []),
  recordActivityEvent: vi.fn(),
}));
const dispatchMocks = vi.hoisted(() => ({ instant: vi.fn(), start: vi.fn() }));
vi.mock('../../src/services/task-runner-do', () => ({ startTaskRunnerDO: dispatchMocks.start }));
vi.mock('../../src/services/instant-session', () => ({
  launchInstantSession: dispatchMocks.instant,
}));
vi.mock('../../src/routes/projects/_helpers', () => ({ requireRepositoryOwnerAccess: vi.fn() }));
vi.mock('../../src/services/task-title', () => ({
  generateTaskTitle: vi.fn(async () => 'Dispatch child'),
  getTaskTitleConfig: vi.fn(() => ({})),
}));

import * as schema from '../../src/db/schema';
import { CodexRefreshLock } from '../../src/durable-objects/codex-refresh-lock';
import type { Env } from '../../src/env';
import { AppError } from '../../src/middleware/error';
import { codexRefreshRoutes } from '../../src/routes/codex-refresh';
import { handleDispatchTask } from '../../src/routes/mcp/dispatch-tool';
import { agentCredentialSyncRoutes } from '../../src/routes/workspaces/agent-credential-sync';
import { runtimeRoutes } from '../../src/routes/workspaces/runtime';
import { ensureDefaultCapacityPoolsForExistingCredentials } from '../../src/services/default-capacity-pools';
import { decrypt, encrypt } from '../../src/services/encryption';
import { verifyCallbackToken } from '../../src/services/jwt';
import * as runAccounts from '../../src/services/run-agent-configuration';
import { RUN_CREDENTIAL_CANDIDATE_LIMIT } from '../../src/services/run-agent-credential';
import { reactivateSleepingTask } from '../../src/services/session-recovery';
import { loadRecoveryContext } from '../../src/services/session-recovery-context';
import { startRecoveryTask } from '../../src/services/session-recovery-task';
import { pickStarterMachines } from '../helpers/capacity-pool-picks';
import { createAllSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';
import { seedCloudCredential } from '../unit/routes/capacity-pool-test-seeds';

const ENCRYPTION_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const NOW = '2026-11-08T00:00:00.000Z';
const CODEX = 'openai-codex';

let sqlite: Database.Database;
let env: Env;
let upstreamRefreshTokens: string[];
let doRequestBodies: Array<Record<string, unknown>>;
/** Runs once just before the next D1 batch (the credential write), to stage a race. */
let beforeNextBatch: (() => void) | null;

/** An unsigned JWT access token issued at `generation` (seconds), as OpenAI's carry an `iat`. */
const accessToken = (who: string, generation: number) =>
  `${['{"alg":"none"}', JSON.stringify({ sub: who, iat: generation })]
    .map((part) => Buffer.from(part).toString('base64url'))
    .join('.')}.sig`;

const codexAuth = (who: string, generation = 1) =>
  JSON.stringify({
    tokens: {
      access_token: accessToken(who, generation),
      refresh_token: `${who}-refresh-${generation}`,
      id_token: `${who}-id-${generation}`,
      account_id: `acct-${who}`,
    },
  });

/** A Codex auth.json account as cc_* rows (credential + configuration). */
async function seedCcAccount(who: string, owner = 'u1'): Promise<void> {
  const { ciphertext, iv } = await encrypt(codexAuth(who), ENCRYPTION_KEY);
  sqlite
    .prepare(
      `INSERT INTO cc_credentials (id, owner_id, name, kind, encrypted_token, iv, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 'auth-json', ?, ?, 1, ?, ?)`
    )
    .run(`cred-${who}`, owner, who, ciphertext, iv, NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO cc_configurations (id, owner_id, name, consumer_kind, consumer_target, credential_id, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 'agent', ?, ?, 1, ?, ?)`
    )
    .run(`cfg-${who}`, owner, who, CODEX, `cred-${who}`, NOW, NOW);
}

async function seedLegacyAccount(
  id: string,
  who: string,
  opts: { projectId?: string | null; active?: boolean } = {}
): Promise<void> {
  const { ciphertext, iv } = await encrypt(codexAuth(who), ENCRYPTION_KEY);
  sqlite
    .prepare(
      `INSERT INTO credentials (id, user_id, project_id, provider, credential_type, agent_type,
         credential_kind, is_active, encrypted_token, iv, created_at, updated_at)
       VALUES (?, 'u1', ?, ?, 'agent-api-key', ?, 'oauth-token', ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      opts.projectId ?? null,
      CODEX,
      CODEX,
      opts.active === false ? 0 : 1,
      ciphertext,
      iv,
      NOW,
      NOW
    );
}

function attachDefault(who: string): void {
  sqlite.exec(`INSERT INTO cc_attachments (id, configuration_id, consumer_kind, consumer_target, user_id, project_id, is_active)
    VALUES ('att-default', 'cfg-${who}', 'agent', '${CODEX}', 'u1', NULL, 1)`);
}
function pinProject(who: string, active = true): void {
  sqlite.exec(`INSERT INTO cc_attachments (id, configuration_id, consumer_kind, consumer_target, user_id, project_id, is_active)
    VALUES ('att-project', 'cfg-${who}', 'agent', '${CODEX}', 'u1', 'p1', ${active ? 1 : 0})`);
}
function pinProfile(who: string, active = true): void {
  sqlite.exec(`INSERT INTO cc_profile_attachments (id, configuration_id, user_id, agent_profile_id, consumer_kind, consumer_target, is_active)
    VALUES ('pin-profile', 'cfg-${who}', 'u1', 'prof-1', 'agent', '${CODEX}', ${active ? 1 : 0})`);
}

async function secret(table: 'cc_credentials' | 'credentials', id: string): Promise<string> {
  const row = sqlite
    .prepare(`SELECT encrypted_token AS t, iv FROM ${table} WHERE id = ?`)
    .get(id) as {
    t: string;
    iv: string;
  };
  return decrypt(row.t, row.iv, ENCRYPTION_KEY);
}

const refreshTokenOf = async (table: 'cc_credentials' | 'credentials', id: string) =>
  JSON.parse(await secret(table, id)).tokens.refresh_token as string;

function app(): Hono<{ Bindings: Env }> {
  const hono = new Hono<{ Bindings: Env }>();
  hono.onError((err, c) =>
    err instanceof AppError
      ? c.json(err.toJSON(), err.statusCode as never)
      : c.json({ error: String(err) }, 500)
  );
  hono.route('/api/workspaces', runtimeRoutes);
  hono.route('/api/workspaces', agentCredentialSyncRoutes);
  hono.route('/api/auth', codexRefreshRoutes);
  return hono;
}

async function agentKey(workspaceId = 'w1', agentSessionId = 's1') {
  vi.mocked(verifyCallbackToken).mockResolvedValueOnce({
    workspace: workspaceId,
    scope: 'workspace',
  } as never);
  const response = await app().request(
    `/api/workspaces/${workspaceId}/agent-key`,
    {
      method: 'POST',
      headers: { Authorization: 'Bearer cb', 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentType: CODEX, agentSessionId }),
    },
    env
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function refresh(refreshToken: string, workspaceId = 'w1') {
  vi.mocked(verifyCallbackToken).mockResolvedValueOnce({
    workspace: workspaceId,
    scope: 'workspace',
  } as never);
  const response = await app().request(
    `/api/auth/codex-refresh?token=cb`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    },
    env
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function sync(credential: string, workspaceId = 'w1') {
  vi.mocked(verifyCallbackToken).mockResolvedValueOnce({
    workspace: workspaceId,
    scope: 'workspace',
  } as never);
  const response = await app().request(
    `/api/workspaces/${workspaceId}/agent-credential-sync`,
    {
      method: 'POST',
      headers: { Authorization: 'Bearer cb', 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentType: CODEX, credentialKind: 'oauth-token', credential }),
    },
    env
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  upstreamRefreshTokens = [];
  doRequestBodies = [];
  beforeNextBatch = null;
  const store = new Map<string, unknown>();
  const ctx = {
    storage: {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => void store.set(key, value),
    },
  };
  const d1 = createSqliteD1(sqlite);
  const database = new Proxy(d1, {
    get(target, prop, receiver) {
      if (prop === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          const hook = beforeNextBatch;
          beforeNextBatch = null;
          hook?.();
          return target.batch(statements);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const base = {
    DATABASE: database,
    ENCRYPTION_KEY,
    BASE_DOMAIN: 'sammy.party',
    CODEX_EXPECTED_SCOPES: '',
    KV: { get: vi.fn(async () => null), put: vi.fn(async () => {}) },
  };
  // One lock instance per user, as `idFromName(userId)` gives in production.
  const locks = new Map<string, CodexRefreshLock>();
  env = {
    ...base,
    CODEX_REFRESH_LOCK: {
      idFromName: (name: string) => name,
      get: (name: string) => {
        if (!locks.has(name)) locks.set(name, new CodexRefreshLock(ctx as never, base as never));
        return {
          fetch: async (request: Request) => {
            doRequestBodies.push((await request.clone().json()) as Record<string, unknown>);
            return locks.get(name)!.fetch(request);
          },
        };
      },
    },
  } as unknown as Env;

  // OpenAI: rotate whatever account presented the token, to that account's next generation.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      const presented = JSON.parse(String(init?.body)).refresh_token as string;
      upstreamRefreshTokens.push(presented);
      const who = presented.replace(/-refresh-\d+$/, '');
      return new Response(
        JSON.stringify({
          access_token: accessToken(who, 2),
          refresh_token: `${who}-refresh-2`,
          id_token: `${who}-id-2`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    })
  );

  sqlite.exec(`
    INSERT INTO users (id, email, role, status) VALUES ('u1', 'u1@example.com', 'user', 'active'),
      ('u2', 'u2@example.com', 'user', 'active');
    INSERT INTO projects (id, user_id, name, normalized_name, repository, default_branch, status, created_by, created_at, updated_at)
      VALUES ('p1', 'u1', 'P', 'p', 'acme/repo', 'main', 'active', 'u1', '${NOW}', '${NOW}');
    INSERT INTO project_members (project_id, user_id, role, status, created_at, updated_at)
      VALUES ('p1', 'u1', 'owner', 'active', '${NOW}', '${NOW}');
    INSERT INTO agent_profiles (id, project_id, user_id, name, agent_type, created_at, updated_at)
      VALUES ('prof-1', 'p1', 'u1', 'Codex deep work', '${CODEX}', '${NOW}', '${NOW}');
    INSERT INTO nodes (id, user_id, status) VALUES ('n1', 'u1', 'running'), ('n2', 'u2', 'running');
    INSERT INTO workspaces (id, user_id, node_id, project_id, status)
      VALUES ('w1', 'u1', 'n1', 'p1', 'running'), ('w2', 'u2', 'n2', NULL, 'running');
    INSERT INTO tasks (id, project_id, user_id, workspace_id, status, agent_profile_hint)
      VALUES ('t1', 'p1', 'u1', 'w1', 'in_progress', 'prof-1');
    INSERT INTO agent_sessions (id, user_id, workspace_id, status, agent_type, agent_profile_id, agent_credential_generation)
      VALUES ('s1', 'u1', 'w1', 'running', '${CODEX}', 'prof-1', 0),
             ('s2', 'u2', 'w2', 'running', '${CODEX}', NULL, 0);
  `);
});

afterEach(() => {
  sqlite.close();
  vi.unstubAllGlobals();
});

async function dispatchRunAccount(
  configurationId?: string,
  runtime: 'vm' | 'cf-container' = 'cf-container'
) {
  env.CF_CONTAINER_ENABLED = 'true';
  const bindWorkspace = async (input: { taskId: string; chatSessionId: string }) => {
    // Runtime allocation is the external boundary. Bind the real dispatched
    // row without handing the selected account or credential reference to boot.
    sqlite.prepare(`UPDATE tasks SET workspace_id = NULL WHERE id = 't1'`).run();
    sqlite.prepare(`UPDATE tasks SET workspace_id = 'w1' WHERE id = ?`).run(input.taskId);
    sqlite
      .prepare(`UPDATE workspaces SET chat_session_id = ? WHERE id = 'w1'`)
      .run(input.chatSessionId);
    return {};
  };
  if (runtime === 'vm') {
    seedCloudCredential(sqlite, { id: 'cloud', userId: 'u1', projectId: 'p1' });
    env.COMPUTE_QUOTA_ENFORCEMENT_ENABLED = 'false';
    const db = drizzle(env.DATABASE, { schema });
    await ensureDefaultCapacityPoolsForExistingCredentials(db, {
      userId: 'u1',
      projectId: 'p1',
      includeInstallation: false,
    });
    await pickStarterMachines(db as never);
    dispatchMocks.start.mockImplementationOnce(async (_env, input) => bindWorkspace(input));
  } else
    dispatchMocks.instant.mockImplementationOnce(async (_db, _env, input) => bindWorkspace(input));
  const result = await handleDispatchTask(
    1,
    {
      description: 'Use chosen run settings',
      agentProfileId: 'prof-1',
      agentConfigurationId: configurationId,
      model: 'gpt-6.3-astra',
      effort: 'high',
      runtime,
    },
    { taskId: 't1', projectId: 'p1', userId: 'u1', workspaceId: 'w1', createdAt: NOW },
    env
  );
  expect(result.error).toBeUndefined();
  const db = drizzle(env.DATABASE, { schema });
  return (await db.select().from(schema.tasks).where(eq(schema.tasks.workspaceId, 'w1')).get())!;
}

describe('a Codex run refreshes the account it was seeded with', () => {
  beforeEach(async () => {
    await seedCcAccount('default');
    await seedCcAccount('project');
    await seedCcAccount('profile');
    attachDefault('default');
  });

  it('dispatch account override reaches real boot attribution and refresh writes only the selected account', async () => {
    pinProject('project');
    pinProfile('profile');
    await dispatchRunAccount('cfg-default');
    expect(dispatchMocks.instant).toHaveBeenCalledWith(
      expect.anything(),
      env,
      expect.objectContaining({
        overrides: expect.objectContaining({ model: 'gpt-6.3-astra', effort: 'high' }),
      })
    );
    const key = await agentKey();
    expect(key.status).toBe(200);
    expect(key.body.credentialReference).toBe('cc_credentials:cred-default');
    expect(
      sqlite
        .prepare(
          `SELECT agent_credential_reference AS reference, agent_credential_scope AS scope FROM agent_sessions WHERE id = 's1'`
        )
        .get()
    ).toEqual({ reference: 'cc_credentials:cred-default', scope: 'run' });
    expect((await refresh('default-refresh-1')).status).toBe(200);
    expect(await refreshTokenOf('cc_credentials', 'cred-default')).toBe('default-refresh-2');
    expect(await secret('cc_credentials', 'cred-profile')).toBe(codexAuth('profile'));
    expect(await secret('cc_credentials', 'cred-project')).toBe(codexAuth('project'));
  });

  it('plain dispatch without a named account boots on its profile pin as before', async () => {
    pinProfile('profile');
    await dispatchRunAccount();
    const key = await agentKey();
    expect(key.status).toBe(200);
    expect(key.body.credentialReference).toBe('cc_credentials:cred-profile');
  });

  it('dispatched VM sleep/wake keeps the named account through real recovery, boot attribution and refresh', async () => {
    pinProfile('profile');
    const child = await dispatchRunAccount('cfg-default', 'vm');
    expect((await agentKey()).body.credentialReference).toBe('cc_credentials:cred-default');
    sqlite.prepare(`UPDATE tasks SET status='sleeping' WHERE id=?`).run(child.id);
    sqlite
      .prepare(
        `INSERT INTO session_snapshots (id,project_id,workspace_id,user_id,chat_session_id,runtime,status,degradation,manifest_r2_key,expires_at,sleeping_at,sleep_status,recovery_status,recovery_task_id,recovery_attempt_id,recovery_attempts) VALUES ('dispatch-snapshot','p1','w1','u1',?,'vm','available','none','manifest','2099-01-01',?,'sleeping','waking',?,'wake-attempt',1)`
      )
      .run(child.chatSessionId, NOW, child.id);
    const db = drizzle(env.DATABASE, { schema });
    const context = (await loadRecoveryContext(db, 'p1', child.chatSessionId!))!;
    const placement = {
      placement: { vmSize: 'small' },
      credentialAttributionUserId: 'u1',
      credentialAttributionProjectId: null,
      credentialAttributionSource: 'user',
      capacityPlacementSnapshot: null,
    } as unknown as Parameters<typeof reactivateSleepingTask>[5];
    const reactivated = await reactivateSleepingTask(
      env.DATABASE,
      db,
      context,
      child.chatSessionId!,
      child.id,
      placement,
      'wake-attempt'
    );
    expect(reactivated).toMatchObject({
      status: 'queued',
      workspaceId: null,
      agentConfigurationId: 'cfg-default',
    });
    dispatchMocks.start.mockImplementationOnce(async (_env, input) => {
      // Real allocation boundary again. Neither the account id nor a credential
      // reference is injected into the restarted session.
      sqlite
        .prepare(`UPDATE tasks SET workspace_id='w1',status='in_progress' WHERE id=?`)
        .run(input.taskId);
      sqlite.exec(
        `UPDATE agent_sessions SET agent_credential_reference=NULL,agent_credential_scope=NULL,agent_credential_generation=0 WHERE id='s1'`
      );
    });
    await startRecoveryTask(env, context, reactivated, child.chatSessionId!, placement);
    expect(dispatchMocks.start).toHaveBeenLastCalledWith(
      env,
      expect.objectContaining({ agentType: CODEX, model: 'gpt-6.3-astra', effort: 'high' }),
      { reactivate: true }
    );
    const key = await agentKey();
    expect(key.status).toBe(200);
    expect(key.body.credentialReference).toBe('cc_credentials:cred-default');
    expect(
      sqlite
        .prepare(
          `SELECT agent_credential_reference AS reference, agent_credential_scope AS scope FROM agent_sessions WHERE id='s1'`
        )
        .get()
    ).toEqual({ reference: 'cc_credentials:cred-default', scope: 'run' });
    expect((await refresh('default-refresh-1')).status).toBe(200);
    expect(await refreshTokenOf('cc_credentials', 'cred-default')).toBe('default-refresh-2');
    expect(await secret('cc_credentials', 'cred-profile')).toBe(codexAuth('profile'));
  });

  it('a binding change after validation cannot cause a second selection to seed a different account', async () => {
    pinProfile('profile');
    await dispatchRunAccount('cfg-default');
    const resolve = runAccounts.resolveRunAgentConfiguration;
    const barrier = vi
      .spyOn(runAccounts, 'resolveRunAgentConfiguration')
      .mockImplementationOnce(async (...args) => {
        const selected = await resolve(...args);
        // Deterministic interleaving: the validated snapshot is already selected,
        // but the callback has not yet seeded or recorded the key.
        sqlite.exec(
          `UPDATE cc_configurations SET consumer_target='claude-code' WHERE id='cfg-default'`
        );
        return selected;
      });
    try {
      const key = await agentKey();
      expect(key.status).toBe(200);
      expect(key.body.credentialReference).toBe('cc_credentials:cred-default');
      expect((await refresh('default-refresh-1')).status).toBe(200);
      expect(await refreshTokenOf('cc_credentials', 'cred-default')).toBe('default-refresh-2');
      expect(await secret('cc_credentials', 'cred-profile')).toBe(codexAuth('profile'));
    } finally {
      barrier.mockRestore();
    }
  });

  it.each(['not JSON', '{}', '{"tokens":{"access_token":"access-only"}}'])(
    'dispatch refuses malformed Codex auth JSON and a valid owner account still starts (%#)',
    async (badAuth) => {
      const encrypted = await encrypt(badAuth, ENCRYPTION_KEY);
      sqlite
        .prepare(`UPDATE cc_credentials SET encrypted_token=?, iv=? WHERE id='cred-default'`)
        .run(encrypted.ciphertext, encrypted.iv);
      env.CF_CONTAINER_ENABLED = 'true';
      const refused = await handleDispatchTask(
        1,
        {
          description: 'Unusable account',
          agentProfileId: 'prof-1',
          agentConfigurationId: 'cfg-default',
          runtime: 'cf-container',
        },
        { taskId: 't1', projectId: 'p1', userId: 'u1', workspaceId: 'w1', createdAt: NOW },
        env
      );
      expect(refused.error?.message).toContain('invalid Codex auth JSON');
      expect(dispatchMocks.instant).not.toHaveBeenCalled();
      await dispatchRunAccount('cfg-profile');
      expect((await agentKey()).body.credentialReference).toBe('cc_credentials:cred-profile');
    }
  );

  it.each([
    {
      name: 'configuration paused',
      mutate: `UPDATE cc_configurations SET is_active=0 WHERE id='cfg-default'`,
    },
    {
      name: 'credential paused',
      mutate: `UPDATE cc_credentials SET is_active=0 WHERE id='cred-default'`,
    },
    {
      name: 'agent/provider changed',
      mutate: `UPDATE cc_configurations SET consumer_target='claude-code' WHERE id='cfg-default'`,
    },
    {
      name: 'kind changed',
      mutate: `UPDATE cc_credentials SET kind='cloud-provider' WHERE id='cred-default'`,
    },
    {
      name: 'undecryptable row',
      mutate: `UPDATE cc_credentials SET iv='broken' WHERE id='cred-default'`,
    },
  ])(
    'boot refuses when named $name after dispatch; ordinary boot still succeeds',
    async ({ mutate }) => {
      pinProfile('profile');
      await dispatchRunAccount('cfg-default');
      sqlite.exec(mutate);
      const refused = await agentKey();
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).toContain(
        'named account is no longer usable for openai-codex'
      );
      expect(
        sqlite.prepare(`SELECT error_message FROM tasks WHERE workspace_id='w1'`).get()
      ).toEqual({ error_message: expect.stringContaining('named account is no longer usable') });
      expect(
        sqlite.prepare(`SELECT agent_credential_reference FROM agent_sessions WHERE id='s1'`).get()
      ).toEqual({ agent_credential_reference: null });
      sqlite.exec(`UPDATE tasks SET agent_configuration_id=NULL WHERE workspace_id='w1'`);
      const ownerControl = await agentKey();
      expect(ownerControl.status).toBe(200);
      expect(ownerControl.body.credentialReference).toBe('cc_credentials:cred-profile');
    }
  );

  it('profile pin: the pinned account rotates and the default is untouched', async () => {
    pinProject('project');
    pinProfile('profile');
    expect((await agentKey()).body.credentialReference).toBe('cc_credentials:cred-profile');

    const res = await refresh('profile-refresh-1');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      access_token: accessToken('profile', 2),
      refresh_token: 'profile-refresh-2',
    });
    expect(upstreamRefreshTokens).toEqual(['profile-refresh-1']);
    expect(await refreshTokenOf('cc_credentials', 'cred-profile')).toBe('profile-refresh-2');
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
    expect(await secret('cc_credentials', 'cred-project')).toBe(codexAuth('project'));
  });

  it('project pin (no legacy project row): the pinned account rotates, the default is untouched', async () => {
    pinProject('project');
    expect((await agentKey()).body.credentialReference).toBe('cc_credentials:cred-project');

    const res = await refresh('project-refresh-1');

    expect(res.status).toBe(200);
    expect(await refreshTokenOf('cc_credentials', 'cred-project')).toBe('project-refresh-2');
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });

  it('attack: a pinned run presenting a token it does not hold never receives the default account', async () => {
    pinProject('project');
    await agentKey();

    const res = await refresh('unknown-refresh');

    expect(res.body).toEqual({
      access_token: accessToken('project', 1),
      id_token: 'project-id-1',
      stale: true,
    });
    expect(JSON.stringify(res.body)).not.toContain('default');
    expect(upstreamRefreshTokens).toEqual([]);
  });

  it('control: an unpinned run refreshes the user default', async () => {
    expect((await agentKey()).body.credentialReference).toBe('cc_credentials:cred-default');

    const res = await refresh('default-refresh-1');

    expect(res.status).toBe(200);
    expect(await refreshTokenOf('cc_credentials', 'cred-default')).toBe('default-refresh-2');
  });

  it.each([
    { tier: 'profile', pin: () => pinProfile('profile', false) },
    { tier: 'project', pin: () => pinProject('project', false) },
  ])('an inactive $tier pin blocks fallback to the default', async ({ pin }) => {
    pin();
    await agentKey(); // halts: records nothing

    const res = await refresh('default-refresh-1');

    expect(res.status).toBe(401);
    expect(upstreamRefreshTokens).toEqual([]);
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });

  it('a session without a recorded reference resolves through the same resolver (profile pin)', async () => {
    pinProject('project');
    pinProfile('profile');

    const res = await refresh('profile-refresh-1'); // no agent-key call: nothing recorded

    expect(res.status).toBe(200);
    expect(await refreshTokenOf('cc_credentials', 'cred-profile')).toBe('profile-refresh-2');
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });

  it('keeps refreshing the seeded account after the user re-pins mid-run', async () => {
    pinProject('project');
    await agentKey();
    sqlite.exec(
      `UPDATE cc_attachments SET configuration_id = 'cfg-default' WHERE id = 'att-project'`
    );

    const res = await refresh('project-refresh-1');

    expect(res.status).toBe(200);
    expect(await refreshTokenOf('cc_credentials', 'cred-project')).toBe('project-refresh-2');
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });

  it('attack: a forged reference to another user’s credential is refused; owner control succeeds', async () => {
    sqlite.exec(`UPDATE agent_sessions SET agent_credential_reference = 'cc_credentials:cred-profile',
      agent_credential_source = 'user' WHERE id IN ('s1', 's2')`);

    const attack = await refresh('profile-refresh-1', 'w2');
    expect(attack.status).toBe(401);
    expect(upstreamRefreshTokens).toEqual([]);

    const owner = await refresh('profile-refresh-1', 'w1');
    expect(owner.status).toBe(200);
    expect(upstreamRefreshTokens).toEqual(['profile-refresh-1']);
  });
});

describe('which recorded references are candidates', () => {
  beforeEach(async () => {
    await seedCcAccount('default');
    await seedCcAccount('project');
    await seedCcAccount('profile');
    attachDefault('default');
  });

  function record(sessionId: string, reference: string, updatedAt: string, source = 'user') {
    sqlite
      .prepare(
        `INSERT INTO agent_sessions (id, user_id, workspace_id, status, agent_type, agent_credential_source,
           agent_credential_reference, agent_credential_generation, updated_at)
         VALUES (?, 'u1', 'w1', 'stopped', ?, ?, ?, 1, ?)`
      )
      .run(sessionId, CODEX, source, reference, updatedAt);
  }

  it('several sessions: deduplicated, most recently used first, chosen by possession', async () => {
    record('s-old', 'cc_credentials:cred-project', '2026-11-07T00:00:00.000Z');
    record('s-new', 'cc_credentials:cred-profile', '2026-11-08T00:00:00.000Z');
    record('s-new2', 'cc_credentials:cred-profile', '2026-11-08T01:00:00.000Z');

    const res = await refresh('project-refresh-1');

    // Only ended sessions recorded a reference, so the current selection is added last.
    expect(doRequestBodies[0]?.credentialReferences).toEqual([
      'cc_credentials:cred-profile',
      'cc_credentials:cred-project',
      'cc_credentials:cred-default',
    ]);
    expect(res.status).toBe(200);
    expect(await refreshTokenOf('cc_credentials', 'cred-project')).toBe('project-refresh-2');
    expect(await secret('cc_credentials', 'cred-profile')).toBe(codexAuth('profile'));
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });

  it('several sessions and no proof of possession: nothing is handed out', async () => {
    record('s-old', 'cc_credentials:cred-project', '2026-11-07T00:00:00.000Z');
    record('s-new', 'cc_credentials:cred-profile', '2026-11-08T00:00:00.000Z');

    const res = await refresh('unknown-refresh');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'refresh_token_invalidated' });
  });

  it('caps the candidates at the most recently used, dropping only the oldest', async () => {
    for (let n = 0; n <= RUN_CREDENTIAL_CANDIDATE_LIMIT; n++) {
      const minute = String(n).padStart(2, '0');
      record(`s-${n}`, `cc_credentials:cred-gone-${n}`, `2026-11-08T00:${minute}:00.000Z`);
    }

    await refresh('profile-refresh-1');

    const refs = doRequestBodies[0]?.credentialReferences as string[];
    // The recorded references are capped; the current selection is still added after them.
    expect(refs).toHaveLength(RUN_CREDENTIAL_CANDIDATE_LIMIT + 1);
    expect(refs[0]).toBe(`cc_credentials:cred-gone-${RUN_CREDENTIAL_CANDIDATE_LIMIT}`);
    expect(refs.at(-1)).toBe('cc_credentials:cred-default');
    expect(refs).not.toContain('cc_credentials:cred-gone-0');
  });

  it('a recorded legacy reference is honoured', async () => {
    await seedLegacyAccount('leg-pinned', 'legacy');
    record('s-legacy', 'credentials:leg-pinned', '2026-11-08T00:00:00.000Z');

    const res = await refresh('legacy-refresh-1');

    expect(res.status).toBe(200);
    expect(await refreshTokenOf('credentials', 'leg-pinned')).toBe('legacy-refresh-2');
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });

  it('a platform-seeded run never falls back to a personal default configured later', async () => {
    record('s-platform', 'platform_proxy:openai', '2026-11-08T00:00:00.000Z', 'platform');

    const res = await refresh('default-refresh-1');

    expect(res.status).toBe(401);
    expect(doRequestBodies).toEqual([]);
    expect(upstreamRefreshTokens).toEqual([]);
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });

  it('a platform-sourced recording is not a candidate even if it names a user credential', async () => {
    record('s-platform', 'cc_credentials:cred-profile', '2026-11-08T00:00:00.000Z', 'platform');

    const res = await refresh('profile-refresh-1');

    expect(res.status).toBe(401);
    expect(upstreamRefreshTokens).toEqual([]);
    expect(await secret('cc_credentials', 'cred-profile')).toBe(codexAuth('profile'));
  });

  it('control: no recorded attribution at all falls back to the resolver (user default)', async () => {
    const res = await refresh('default-refresh-1');

    expect(doRequestBodies[0]?.credentialReferences).toEqual(['cc_credentials:cred-default']);
    expect(res.status).toBe(200);
  });

  it('a live session’s credential ranks ahead of newer references from ended sessions', async () => {
    sqlite
      .prepare(
        `INSERT INTO agent_sessions (id, user_id, workspace_id, status, agent_type, agent_credential_source,
           agent_credential_reference, agent_credential_generation, updated_at)
         VALUES ('s-live', 'u1', 'w1', 'running', ?, 'user', 'cc_credentials:cred-project', 1, '2026-11-01T00:00:00.000Z')`
      )
      .run(CODEX);
    record('s-ended', 'cc_credentials:cred-profile', '2026-11-08T00:00:00.000Z');

    await refresh('project-refresh-1');

    expect(doRequestBodies[0]?.credentialReferences).toEqual([
      'cc_credentials:cred-project',
      'cc_credentials:cred-profile',
    ]);
  });

  it('a malformed recorded reference is skipped, and a valid one still refreshes', async () => {
    sqlite
      .prepare(
        `INSERT INTO agent_sessions (id, user_id, workspace_id, status, agent_type, agent_credential_source,
           agent_credential_reference, agent_credential_generation, updated_at)
         VALUES ('s-blob', 'u1', 'w1', 'stopped', ?, 'user', X'00ff', 1, '2026-11-08T01:00:00.000Z')`
      )
      .run(CODEX);
    record('s-ok', 'cc_credentials:cred-project', '2026-11-08T00:00:00.000Z');

    const res = await refresh('project-refresh-1');

    expect(res.status).toBe(200);
    expect(doRequestBodies[0]?.credentialReferences).toEqual([
      'cc_credentials:cred-project',
      'cc_credentials:cred-default',
    ]);
  });

  // A run agent-key could not attribute (no running D1 session) leaves only ended
  // sessions' references behind. Those must not answer alone for it.
  it('an unattributed run: an ended run’s account is not handed to a token it does not hold', async () => {
    record('s-ended', 'cc_credentials:cred-project', '2026-11-08T00:00:00.000Z');

    const res = await refresh('unknown-refresh');

    expect(doRequestBodies[0]?.credentialReferences).toEqual([
      'cc_credentials:cred-project',
      'cc_credentials:cred-default',
    ]);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'refresh_token_invalidated' });
    expect(upstreamRefreshTokens).toEqual([]);
  });

  it('an unattributed run seeded with the current selection refreshes that account', async () => {
    record('s-ended', 'cc_credentials:cred-project', '2026-11-08T00:00:00.000Z');

    const res = await refresh('default-refresh-1');

    expect(res.status).toBe(200);
    expect(await refreshTokenOf('cc_credentials', 'cred-default')).toBe('default-refresh-2');
    expect(await secret('cc_credentials', 'cred-project')).toBe(codexAuth('project'));
  });
});

describe('workspace lifecycle', () => {
  beforeEach(async () => {
    await seedCcAccount('default');
    attachDefault('default');
  });

  it.each([
    {
      name: 'a stopped workspace',
      sql: `UPDATE workspaces SET status = 'stopped' WHERE id = 'w1'`,
    },
    { name: 'a deleted node', sql: `UPDATE nodes SET status = 'deleted' WHERE id = 'n1'` },
  ])('refuses a refresh from $name (410) and rotates nothing', async ({ sql }) => {
    sqlite.exec(sql);

    const res = await refresh('default-refresh-1');

    expect(res.status).toBe(410);
    expect(upstreamRefreshTokens).toEqual([]);
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });

  it('control: the same workspace while running refreshes', async () => {
    const res = await refresh('default-refresh-1');

    expect(res.status).toBe(200);
    expect(upstreamRefreshTokens).toEqual(['default-refresh-1']);
  });
});

describe('legacy-only users', () => {
  it('a legacy project row is refreshed in place (no cc data, nothing recorded)', async () => {
    await seedLegacyAccount('leg-user', 'default');
    await seedLegacyAccount('leg-project', 'project', { projectId: 'p1' });

    const res = await refresh('project-refresh-1');

    expect(res.status).toBe(200);
    expect(await refreshTokenOf('credentials', 'leg-project')).toBe('project-refresh-2');
    expect(await secret('credentials', 'leg-user')).toBe(codexAuth('default'));
  });

  it('an inactive legacy project row blocks fallback to the legacy user row', async () => {
    await seedLegacyAccount('leg-user', 'default');
    await seedLegacyAccount('leg-project', 'project', { projectId: 'p1', active: false });

    const res = await refresh('default-refresh-1');

    expect(res.status).toBe(401);
    expect(await secret('credentials', 'leg-user')).toBe(codexAuth('default'));
  });

  it('no project row falls back to the legacy user row', async () => {
    await seedLegacyAccount('leg-user', 'default');

    const res = await refresh('default-refresh-1');

    expect(res.status).toBe(200);
    expect(await refreshTokenOf('credentials', 'leg-user')).toBe('default-refresh-2');
  });

  it('no credential at all is a 401', async () => {
    const res = await refresh('default-refresh-1');

    expect(res.status).toBe(401);
    expect(upstreamRefreshTokens).toEqual([]);
  });

  it('after agent-key backfills cc, the rotation lands in both stores', async () => {
    await seedLegacyAccount('leg-user', 'default');
    const key = await agentKey();
    expect(String(key.body.credentialReference)).toMatch(/^cc_credentials:/);

    const res = await refresh('default-refresh-1');

    expect(res.status).toBe(200);
    const ccId = String(key.body.credentialReference).slice('cc_credentials:'.length);
    expect(await refreshTokenOf('cc_credentials', ccId)).toBe('default-refresh-2');
    expect(await secret('credentials', 'leg-user')).toBe(await secret('cc_credentials', ccId));
  });
});

describe('agent-credential-sync writes into the seeded account', () => {
  beforeEach(async () => {
    await seedCcAccount('default');
    await seedCcAccount('project');
    attachDefault('default');
    pinProject('project');
    await agentKey();
  });

  it('a pinned run syncs into the pinned account; the default is untouched', async () => {
    const res = await sync(codexAuth('project', 3));

    expect(res.body).toEqual({ success: true, updated: true });
    expect(await secret('cc_credentials', 'cred-project')).toBe(codexAuth('project', 3));
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });

  it('attack: an auth.json of another account is refused; nothing is written', async () => {
    const res = await sync(codexAuth('default', 3));

    expect(res.body).toEqual({ success: false, reason: 'credential_account_mismatch' });
    expect(await secret('cc_credentials', 'cred-project')).toBe(codexAuth('project'));
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });

  it.each([
    { name: 'not JSON', body: 'not-json{' },
    { name: 'without an account id', body: JSON.stringify({ tokens: { refresh_token: 'x' } }) },
  ])('an auth.json $name is refused; the pinned credential is untouched', async ({ body }) => {
    const res = await sync(body);

    expect(res.body.success).toBe(false);
    expect(await secret('cc_credentials', 'cred-project')).toBe(codexAuth('project'));
  });

  it('an unchanged auth.json is a no-op', async () => {
    expect((await sync(codexAuth('project'))).body).toEqual({ success: true, updated: false });
  });

  // The VM agent syncs auth.json on every session stop, changed or not. A run that
  // never refreshed still holds the generation another run has since rotated away.
  it('a stopping run’s older auth.json does not overwrite a newer rotation', async () => {
    expect((await refresh('project-refresh-1')).status).toBe(200);
    const rotated = await secret('cc_credentials', 'cred-project');

    const res = await sync(codexAuth('project', 1));

    expect(res.body).toEqual({ success: false, reason: 'credential_stale' });
    expect(await secret('cc_credentials', 'cred-project')).toBe(rotated);
    expect(await refreshTokenOf('cc_credentials', 'cred-project')).toBe('project-refresh-2');
  });

  it('the workspace moving between read and write: nothing is written (410)', async () => {
    beforeNextBatch = () => sqlite.exec(`UPDATE workspaces SET status = 'stopped' WHERE id = 'w1'`);

    const res = await sync(codexAuth('project', 3));

    expect(res.status).toBe(410);
    expect(await secret('cc_credentials', 'cred-project')).toBe(codexAuth('project'));
  });

  it('the credential rotating between read and write: credential_changed, nothing overwritten', async () => {
    const rotated = await encrypt(codexAuth('project', 2), ENCRYPTION_KEY);
    beforeNextBatch = () =>
      sqlite
        .prepare(`UPDATE cc_credentials SET encrypted_token = ?, iv = ? WHERE id = 'cred-project'`)
        .run(rotated.ciphertext, rotated.iv);

    const res = await sync(codexAuth('project', 3));

    expect(res.body).toEqual({ success: false, reason: 'credential_changed' });
    expect(await secret('cc_credentials', 'cred-project')).toBe(codexAuth('project', 2));
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });

  it('attack: a forged reference to another user’s credential is not written; owner control is', async () => {
    await seedCcAccount('victim', 'u2');
    sqlite.exec(`INSERT INTO workspaces (id, user_id, node_id, project_id, status)
      VALUES ('w3', 'u1', 'n1', NULL, 'running')`);
    sqlite.exec(`INSERT INTO agent_sessions (id, user_id, workspace_id, status, agent_type,
      agent_credential_source, agent_credential_reference, agent_credential_generation)
      VALUES ('s3', 'u1', 'w3', 'running', '${CODEX}', 'user', 'cc_credentials:cred-victim', 1)`);

    const attack = await sync(codexAuth('victim', 3), 'w3');
    expect(attack.body.success).toBe(false);
    expect(await secret('cc_credentials', 'cred-victim')).toBe(codexAuth('victim'));

    const owner = await sync(codexAuth('project', 3), 'w1');
    expect(owner.body).toEqual({ success: true, updated: true });
  });

  it('an inactive pinned credential is not replaced by the default', async () => {
    sqlite.exec(`UPDATE cc_credentials SET is_active = 0 WHERE id = 'cred-project'`);

    const res = await sync(codexAuth('project', 3));

    expect(res.body).toEqual({ success: false, reason: 'credential_not_found' });
    expect(await secret('cc_credentials', 'cred-default')).toBe(codexAuth('default'));
  });
});
