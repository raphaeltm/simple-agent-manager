import { readFileSync } from 'node:fs';

import { answerInboxItem, type OperationContext } from '@simple-agent-manager/operations';
import type { ApprovedCommandRun } from '@simple-agent-manager/shared';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { AppError } from '../../src/middleware/error';
import { createOperationPorts } from '../../src/operation-ports';
import { mcpRoutes } from '../../src/routes/mcp';
import { handleApprovedCommand } from '../../src/routes/mcp/approved-command-tools';
import { LISTED_MCP_TOOLS } from '../../src/routes/mcp/tool-catalog';
import { resolveGroupedToolCall } from '../../src/routes/mcp/tool-group-dispatch';
import { listMcpToolsForToken } from '../../src/routes/mcp/tool-listing';
import { projectsRoutes } from '../../src/routes/projects';
import { workspacesRoutes } from '../../src/routes/workspaces';
import { approvedCommandCallbackRoutes } from '../../src/routes/workspaces/approved-command-callback';
import { invalidateAdminSettings } from '../../src/services/admin-settings';
import { admitRun } from '../../src/services/approved-commands/admission';
import {
  authorizeRun,
  cancelRun,
  dispatchRun,
  finishRun,
  reconcileRun,
} from '../../src/services/approved-commands/execution';
import { type CommandCaller, verifiedCaller } from '../../src/services/approved-commands/identity';
import { scheduleCommandMaintenance } from '../../src/services/approved-commands/maintenance';
import {
  commandLimits,
  loadRun,
  runView,
  safeHistory,
} from '../../src/services/approved-commands/models';
import { decideRevision, proposeRevision } from '../../src/services/approved-commands/revisions';
import { commandsView } from '../../src/services/approved-commands/view';
import {
  signCurrentNodeCallbackToken,
  signCurrentWorkspaceCallbackToken,
} from '../../src/services/jwt';
import type { McpTokenData } from '../../src/services/mcp-token';
import { readDbMigration } from '../helpers/capacity-pool-migrations';
import { createAllSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';

const mocks = vi.hoisted(() => ({
  chat: vi.fn(),
  acp: vi.fn(),
  deliver: vi.fn(),
  fetchNode: vi.fn(),
  transport: vi.fn(),
  announce: vi.fn(),
}));
vi.mock('../../src/services/node-agent', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  fetchNodeAgent: mocks.fetchNode,
}));
vi.mock('../../src/services/project-data', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getSession: mocks.chat,
  getAcpSession: mocks.acp,
  acceptPromptDelivery: mocks.deliver,
}));
vi.mock('../../src/routes/mcp/workspace-tools', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  proxyApprovedCommandOnVm: mocks.transport,
}));
vi.mock('../../src/services/inbox/agent-asks', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  announceAgentAsk: mocks.announce,
}));
// Browser cookie auth is the external boundary in these tests. Callback JWT verification
// and production combined-router ordering stay real (including generation reads).
vi.mock('../../src/middleware/auth', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  requireAuth: () => async (c: unknown, next: () => Promise<void>) => {
    const ctx = c as { req: { header: (s: string) => string | undefined } };
    if (!ctx.req.header('x-test-user')) throw new AppError(401, 'UNAUTHORIZED', 'Session required');
    await next();
  },
  requireApproved: () => async (_c: unknown, next: () => Promise<void>) => next(),
  getUserId: (c: { req: { header: (s: string) => string | undefined } }) =>
    c.req.header('x-test-user') ?? 'owner',
  assertNotAgentSignInSession: () => undefined,
}));

const SHA = 'a'.repeat(40);
const defs = [
  { name: 'test', argv: ['true'], requires: [], timeoutMs: 10000 },
  { name: 'lint', argv: ['true'], requires: [], timeoutMs: 10000 },
  { name: 'build', argv: ['true'], requires: ['test'], timeoutMs: 10000 },
  {
    name: 'check',
    argv: ['reader'],
    requires: ['lint', 'build'],
    timeoutMs: 10000,
    secretName: 'fixture-key',
  },
];
let sql: Database.Database;
let env: Env;
let caller: CommandCaller;
let token: McpTokenData;
let keys: { privateKey: string; publicKey: string };
let app: Hono<{ Bindings: Env }>;
let revisionId: string;
beforeAll(async () => {
  const p = await generateKeyPair('RS256', { extractable: true });
  keys = { privateKey: await exportPKCS8(p.privateKey), publicKey: await exportSPKI(p.publicKey) };
});
beforeEach(async () => {
  vi.clearAllMocks();
  sql = new Database(':memory:');
  createAllSchemaTables(sql, schema as unknown as Record<string, unknown>);
  for (const file of [
    '0275_approved_commands.sql',
    '0276_command_notice_retries.sql',
    '0277_command_output_flags.sql',
  ])
    sql.exec(readDbMigration(file));
  sql.exec(`INSERT INTO users(id,status) VALUES ('owner','active'),('writer','active'),('other','active');
    INSERT INTO projects(id,user_id) VALUES ('p','owner'),('other-p','other');
    INSERT INTO project_members(project_id,user_id,role,status) VALUES ('p','owner','owner','active'),('p','writer','maintainer','active');
    INSERT INTO nodes(id,user_id,status,runtime) VALUES ('n','owner','running','vm');
    INSERT INTO workspaces(id,node_id,user_id,project_id,chat_session_id,status,callback_generation) VALUES ('w','n','owner','p','chat','running','g1');
    INSERT INTO agent_sessions(id,workspace_id,user_id,status,agent_type) VALUES ('a','w','owner','running','codex');
    INSERT INTO tasks(id,project_id,user_id,chat_session_id,workspace_id,status) VALUES ('task','p','owner','chat','w','in_progress');`);
  sql.exec(
    "INSERT INTO platform_settings(key,value,updated_at) VALUES ('approvedCommands.enabled','true',CURRENT_TIMESTAMP)"
  );
  env = {
    DATABASE: createSqliteD1(sql),
    BASE_DOMAIN: 'example.test',
    JWT_PRIVATE_KEY: keys.privateKey,
    JWT_PUBLIC_KEY: keys.publicKey,
    CREDENTIAL_ENCRYPTION_KEY: btoa('x'.repeat(32)),
    DURABLE_PROMPT_DELIVERY_ENABLED: 'true',
  } as unknown as Env;
  caller = {
    projectId: 'p',
    sessionId: 'chat',
    userId: 'owner',
    workspaceId: 'w',
    agentSessionId: 'a',
    generation: 'g1',
    identity: JSON.stringify(['codex', null, null]),
    agent: 'codex',
    agentVersion: null,
    taskId: 'task',
  };
  token = {
    projectId: 'p',
    chatSessionId: 'chat',
    userId: 'owner',
    workspaceId: 'w',
    agentSessionId: 'a',
    callbackGeneration: 'g1',
    taskId: 'task',
    createdAt: new Date().toISOString(),
  };
  mocks.chat.mockResolvedValue({
    id: 'chat',
    workspaceId: 'w',
    createdByUserId: 'owner',
    taskId: 'task',
  });
  mocks.acp.mockResolvedValue({
    id: 'a',
    workspaceId: 'w',
    chatSessionId: 'chat',
    status: 'running',
  });
  mocks.transport.mockImplementation(async (_env, _caller, _op, runId) => ({
    runId,
    status: 'running',
    commitSha: null,
    reason: 'running',
  }));
  mocks.deliver.mockResolvedValue({});
  mocks.announce.mockResolvedValue({ notificationScheduled: true });
  app = new Hono<{ Bindings: Env }>();
  app.onError((e, c) =>
    e instanceof AppError
      ? c.json({ error: e.code, message: e.message }, e.statusCode)
      : c.json({ error: 'INTERNAL_ERROR', message: e.message }, 500)
  );
  app.route('/api/workspaces', approvedCommandCallbackRoutes);
  app.route('/api/workspaces', workspacesRoutes);
  app.route('/api/projects', projectsRoutes);
  app.route('/mcp', mcpRoutes);
  revisionId = await proposeRevision(env, caller, defs);
});
afterEach(() => sql.close());
async function approve(id = revisionId) {
  await decideRevision(env, 'p', 'chat', 'owner', {
    action: 'approve',
    revisionId: id,
    secrets: { 'fixture-key': 'synthetic-key' },
    outputReturned: true,
  });
}
async function start(name: string, requestId = crypto.randomUUID()) {
  return (await admitRun(env, caller, name, requestId)).run;
}
async function pass(name: string) {
  const run = await start(name);
  await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA });
  await finishRun(env, run, {
    runId: run.id,
    status: 'passed',
    commitSha: SHA,
    reason: 'completed',
  });
  return loadRun(env, 'p', 'chat', run.id);
}
async function callback(runId: string, op: string, body: unknown, bearer?: string) {
  const jwt = bearer ?? (await signCurrentWorkspaceCallbackToken('w', env));
  return app.request(
    `/api/workspaces/w/approved-commands/${runId}/${op}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    env
  );
}

/** Reports a result as the VM does, then reads the run as the agent does. */
async function finishedRunForAgent(runId: string, result: Record<string, unknown>) {
  expect((await callback(runId, 'finish', { runId, commitSha: SHA, ...result })).status).toBe(200);
  const reply = await handleApprovedCommand(1, { runId }, token, env, 'status');
  const { content } = reply.result as { content: { text: string }[] };
  return JSON.parse(content[0]!.text) as ApprovedCommandRun;
}

const vmResult = JSON.parse(
  readFileSync(
    new URL(
      '../../../../packages/vm-agent/internal/server/testdata/approved_command_result.json',
      import.meta.url
    ),
    'utf8'
  )
) as Record<string, unknown>;

describe('approved commands v1 real D1 grants and attempts', () => {
  // approved_commands_output_test.go holds the VM agent to writing exactly this file.
  it('records every field the VM agent writes, for a run cancelled midway', async () => {
    await approve();
    const run = await start('test');
    await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA });
    await cancelRun(env, run);
    expect(await finishedRunForAgent(run.id, { ...vmResult, runId: run.id })).toMatchObject({
      status: 'cancelled',
      output: 'saw [REDACTED]',
      redacted: true,
      patternRedacted: true,
      truncated: true,
    });
  });
  it('keeps the output when approval ends while the result is being recorded', async () => {
    await approve();
    const run = await start('test');
    await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA });
    let raced = false;
    const racing = {
      ...env,
      DATABASE: {
        ...env.DATABASE,
        batch: async (statements: D1PreparedStatement[]) => {
          if (!raced) {
            raced = true;
            sql.exec('UPDATE approved_command_revisions SET authority_json = NULL');
          }
          return env.DATABASE.batch(statements);
        },
      },
    } as Env;
    await finishRun(racing, run, {
      runId: run.id,
      status: 'passed',
      reason: 'completed',
      commitSha: SHA,
      output: 'uploaded 3 files',
      redacted: true,
    });
    expect(runView(await loadRun(env, 'p', 'chat', run.id))).toMatchObject({
      status: 'interrupted',
      commitSha: null,
      output: 'uploaded 3 files',
      redacted: true,
    });
  });
  it('returns the output of a run whose finish callback never arrived', async () => {
    await approve();
    const run = await start('test');
    await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA });
    mocks.transport.mockResolvedValueOnce({ ...vmResult, runId: run.id, status: 'failed' });
    const reply = await handleApprovedCommand(1, { runId: run.id }, token, env, 'status');
    const { content } = reply.result as { content: { text: string }[] };
    expect(JSON.parse(content[0]!.text)).toMatchObject({
      status: 'failed',
      output: 'saw [REDACTED]',
      redacted: true,
    });
  });
  it('gives the agent run output through status, not with every listed run', async () => {
    await approve();
    const run = await start('test');
    await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA });
    const result = { status: 'failed', reason: 'command_failed', output: 'one failing test' };
    expect((await finishedRunForAgent(run.id, result)).output).toBe('one failing test');
    const reply = await handleApprovedCommand(1, {}, token, env, 'list');
    const { content } = reply.result as { content: { text: string }[] };
    const [listed] = (JSON.parse(content[0]!.text) as { runs: object[] }).runs;
    expect(listed).toMatchObject({ id: run.id, status: 'failed', message: 'command_failed' });
    expect(listed).not.toHaveProperty('output');
    expect(listed).not.toHaveProperty('truncated');
  });
  it('asks again for approvals given while keyed output was discarded', async () => {
    // What the Worker before this one writes, at any time during the update.
    const approvedByOldWorker = () =>
      sql.exec(`UPDATE approved_command_revisions SET authority_json = (
        SELECT json_array(o.removed_at, m.removed_at, NULL) FROM project_members o, project_members m
        WHERE o.project_id = 'p' AND o.user_id = 'owner' AND m.project_id = 'p' AND m.user_id = proposer_user_id)
        WHERE status = 'approved'`);
    const issue = async () => (await commandsView(env, 'p', 'chat', 'owner')).unavailableReason;
    await approve();
    expect(await issue()).toBeNull();
    const running = await start('test');
    approvedByOldWorker();
    expect(await issue()).toContain('review a new revision');
    // The key is not released to a run that was admitted under the old approval.
    await expect(
      authorizeRun(env, running, { agentSessionId: 'a', revisionId, commitSha: SHA })
    ).rejects.toThrow('Command authority changed before launch');
    await expect(start('lint')).rejects.toThrow('need a new approval');

    // Without a key nothing about the output changed. The word itself is not a key.
    const keyless = await proposeRevision(env, caller, [
      { name: 'secretName', argv: ['echo', '"secretName"'], requires: [], timeoutMs: 10000 },
    ]);
    await decideRevision(env, 'p', 'chat', 'owner', {
      action: 'approve',
      revisionId: keyless,
      secrets: {},
    });
    approvedByOldWorker();
    expect(await issue()).toBeNull();
  });
  it('refuses to approve a key from a page that said its output is discarded', async () => {
    const approval = { action: 'approve' as const, revisionId };
    await expect(
      decideRevision(env, 'p', 'chat', 'owner', {
        ...approval,
        secrets: { 'fixture-key': 'synthetic-key' },
      })
    ).rejects.toThrow('Reload this page');
    expect(sql.prepare('SELECT count(*) AS n FROM approved_command_secrets').get()).toEqual({
      n: 0,
    });
    expect((await commandsView(env, 'p', 'chat', 'owner')).pending?.id).toBe(revisionId);
    await approve();
    expect((await commandsView(env, 'p', 'chat', 'owner')).active?.id).toBe(revisionId);
  });
  it('never stores half a character at the start of cut output', async () => {
    await approve();
    const run = await start('test');
    await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA });
    const result = { status: 'failed', reason: 'command_failed', output: '😀'.repeat(8192) + 'x' };
    const stored = await finishedRunForAgent(run.id, result);
    expect(stored.output).toBe('😀'.repeat(4095) + 'x');
    expect(stored.truncated).toBe(true);
  });
  it('requires owner review, serves exact pending metadata and creates only a server revision link', async () => {
    await expect(start('test')).rejects.toThrow('approve');
    const view = await commandsView(env, 'p', 'chat', 'owner');
    expect(view.pending?.id).toBe(revisionId);
    expect(view.active).toBeNull();
    const ask = sql.prepare('SELECT * FROM asks WHERE id=?').get(revisionId) as {
      links_json: string;
      assignee_user_id: string;
      source_session_id: string;
    };
    expect(JSON.parse(ask.links_json)).toEqual([
      { kind: 'command_revision', id: revisionId, label: 'Review commands' },
    ]);
    expect(ask.assignee_user_id).toBe('owner');
    expect(ask.source_session_id).toBe('chat');
    await expect(
      decideRevision(env, 'p', 'chat', 'writer', {
        action: 'approve',
        revisionId,
        secrets: { 'fixture-key': 'x' },
        outputReturned: true,
      })
    ).rejects.toThrow('owner');
    await approve();
    expect((await commandsView(env, 'p', 'chat', 'owner')).active?.id).toBe(revisionId);
    expect(
      sql.prepare('SELECT status,notified_at FROM asks WHERE id=?').get(revisionId)
    ).toMatchObject({ status: 'archived' });
  });
  it('keeps status and cancellation available when the installation disables new commands', async () => {
    await approve();
    const run = await start('test');
    await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA });
    sql.exec("UPDATE platform_settings SET value='false' WHERE key='approvedCommands.enabled'");
    invalidateAdminSettings(env);
    const tools = async (chatSessionId: string) =>
      (await listMcpToolsForToken(env, { ...token, chatSessionId })).map((t) => t.name);
    expect(await tools('chat')).toContain('approved_commands_write');
    expect(await tools('other')).not.toContain('approved_commands_write');
    expect(
      (await handleApprovedCommand(1, { runId: run.id }, token, env, 'cancel')).error
    ).toBeUndefined();
    expect(
      (await handleApprovedCommand(2, { name: 'test', requestId: 'blocked' }, token, env, 'run'))
        .error
    ).toBeDefined();
    expect(
      (
        await callback(run.id, 'finish', {
          runId: run.id,
          status: 'passed',
          commitSha: SHA,
          reason: 'completed',
        })
      ).status
    ).toBe(200);
    expect((await loadRun(env, 'p', 'chat', run.id)).status).toBe('cancelled');
  });

  it('validates strict graphs and configured limits without accepting caller overrides', async () => {
    for (const commands of [
      [{ ...defs[0], env: { KEY: 'x' } }],
      [{ ...defs[0], requires: ['missing'] }],
      [{ ...defs[0], requires: ['test'] }],
      [{ ...defs[0], timeoutMs: 900001 }],
    ])
      await expect(proposeRevision(env, caller, commands)).rejects.toThrow();
    const response = await handleApprovedCommand(
      1,
      { name: 'test', requestId: 'r', argv: ['evil'] },
      token,
      env,
      'run'
    );
    expect(response.error?.code).toBe(-32602);
    expect(mocks.transport).not.toHaveBeenCalled();
  });
  it('admits one winner for concurrent duplicate starts and rejects conflicting reuse', async () => {
    await approve();
    const results = await Promise.all([
      admitRun(env, caller, 'test', 'retry'),
      admitRun(env, caller, 'test', 'retry'),
    ]);
    expect(new Set(results.map((r) => r.run.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    await expect(admitRun(env, caller, 'lint', 'retry')).rejects.toThrow('different');
    await expect(start('lint')).rejects.toThrow('active');
  });
  it('requires all current dependencies and failed reruns supersede passes transitively', async () => {
    await approve();
    await expect(start('build')).rejects.toThrow('test');
    await pass('test');
    await pass('build');
    await expect(start('check')).rejects.toThrow('lint');
    await pass('lint');
    expect((await commandsView(env, 'p', 'chat', 'owner')).eligibility.check?.ok).toBe(true);
    const rerun = await start('test');
    await finishRun(env, rerun, {
      runId: rerun.id,
      status: 'failed',
      commitSha: null,
      reason: 'command_failed',
    });
    await expect(start('check')).rejects.toThrow('test');
    await pass('test');
    await expect(start('check')).rejects.toThrow('build');
  });
  it.each(['failed', 'cancelled', 'timed_out', 'interrupted'] as const)(
    'persists %s as the latest non-passing attempt through the shipped migration',
    async (status) => {
      await approve();
      const run = await start('test');
      await finishRun(env, run, {
        runId: run.id,
        status,
        reason: status === 'failed' ? 'command_failed' : status,
        commitSha: null,
      });
      expect((await loadRun(env, 'p', 'chat', run.id)).status).toBe(status);
      await expect(start('build')).rejects.toThrow('test');
    }
  );
  it('does not award a pass to an unlaunched or dirty checkout claim', async () => {
    await approve();
    const neverLaunched = await start('test');
    await finishRun(env, neverLaunched, {
      runId: neverLaunched.id,
      status: 'passed',
      reason: 'completed',
      commitSha: SHA,
    });
    expect(await loadRun(env, 'p', 'chat', neverLaunched.id)).toMatchObject({
      status: 'failed',
      message: 'denied',
    });
    const dirty = await start('test');
    await authorizeRun(env, dirty, { agentSessionId: 'a', revisionId, commitSha: SHA });
    await finishRun(env, dirty, {
      runId: dirty.id,
      status: 'passed',
      reason: 'dirty',
      commitSha: SHA,
    });
    await expect(start('build')).rejects.toThrow('test');
  });

  it("encrypts revision-only keys and gives the agent a keyed run's redacted output and flags", async () => {
    await approve();
    await pass('test');
    await pass('build');
    await pass('lint');
    const run = await start('check');
    expect(
      await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA })
    ).toEqual({ allowed: true, secret: 'synthetic-key' });
    const key = sql.prepare('SELECT * FROM approved_command_secrets').get();
    expect(JSON.stringify(key)).not.toContain('synthetic-key');
    const result = await finishedRunForAgent(run.id, {
      status: 'passed',
      reason: 'completed',
      output: 'row <[REDACTED]> ok',
      redacted: true,
    });
    expect(result).toMatchObject({
      status: 'passed',
      message: 'completed',
      output: 'row <[REDACTED]> ok',
      redacted: true,
      patternRedacted: false,
      truncated: false,
    });
    const view = await commandsView(env, 'p', 'chat', 'owner');
    expect(view.runs.find((item) => item.id === run.id)).toEqual(result);
    expect(JSON.stringify(view)).not.toContain('synthetic-key');
  });
  it('keeps the output of a keyed run that failed and reports what it cut', async () => {
    await approve();
    await pass('test');
    await pass('build');
    await pass('lint');
    const run = await start('check');
    await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA });
    const { output: limit } = await commandLimits(env);
    const result = await finishedRunForAgent(run.id, {
      status: 'failed',
      reason: 'command_failed',
      output: `start${'.'.repeat(limit)}end`,
      patternRedacted: true,
    });
    expect(result).toMatchObject({
      status: 'failed',
      message: 'command_failed',
      redacted: false,
      patternRedacted: true,
      truncated: true,
    });
    expect(result.output).not.toContain('start');
    expect(result.output?.endsWith('end')).toBe(true);
  });
  it('never releases keys on mismatched SHA, generation, owner, member, or agent authority', async () => {
    await approve();
    await pass('test');
    await pass('build');
    await pass('lint');
    const run = await start('check');
    await expect(
      authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: 'b'.repeat(40) })
    ).rejects.toThrow('checkout');
    for (const [change, restore] of [
      [
        "UPDATE workspaces SET callback_generation='old' WHERE id='w'",
        "UPDATE workspaces SET callback_generation='g1' WHERE id='w'",
      ],
      [
        "UPDATE projects SET user_id='other' WHERE id='p'",
        "UPDATE projects SET user_id='owner' WHERE id='p'",
      ],
      [
        "UPDATE project_members SET status='removed' WHERE project_id='p' AND user_id='owner'",
        "UPDATE project_members SET status='active' WHERE project_id='p' AND user_id='owner'",
      ],
      [
        "UPDATE agent_sessions SET agent_type='opencode' WHERE id='a'",
        "UPDATE agent_sessions SET agent_type='codex' WHERE id='a'",
      ],
    ]) {
      sql.exec(change!);
      await expect(
        authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA })
      ).rejects.toThrow();
      sql.exec(restore!);
    }
    expect(
      (await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA })).secret
    ).toBe('synthetic-key');
  });
  it('fences cancellation and revocation without releasing an unconfirmed stop', async () => {
    await approve();
    const run = await start('test');
    await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA });
    await cancelRun(env, run);
    await expect(start('lint')).rejects.toThrow('active');
    await expect(
      authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA })
    ).rejects.toThrow();
    await finishRun(env, run, {
      runId: run.id,
      status: 'passed',
      commitSha: SHA,
      reason: 'completed',
    });
    expect((await loadRun(env, 'p', 'chat', run.id)).status).toBe('cancelled');
    await finishRun(env, run, {
      runId: run.id,
      status: 'passed',
      commitSha: SHA,
      reason: 'completed',
    });
    expect((await loadRun(env, 'p', 'chat', run.id)).status).toBe('cancelled');
    const next = await start('lint');
    await decideRevision(env, 'p', 'chat', 'owner', { action: 'revoke', revisionId });
    await expect(
      authorizeRun(env, next, { agentSessionId: 'a', revisionId, commitSha: SHA })
    ).rejects.toThrow();
  });
  it('does not revive a grant after offboarding and re-adding the same member', async () => {
    await approve();
    await pass('test');
    sql.exec(
      "UPDATE project_members SET status='removed',removed_at='2027-01-01T00:00:00.000Z' WHERE project_id='p' AND user_id='owner'"
    );
    sql.exec("UPDATE project_members SET status='active' WHERE project_id='p' AND user_id='owner'");
    await expect(start('build')).rejects.toThrow('need a new approval');
    expect((await commandsView(env, 'p', 'chat', 'owner')).unavailableReason).toContain(
      'need a new approval'
    );
    const fresh = await proposeRevision(env, caller, defs);
    await approve(fresh);
    expect((await start('test')).revision_id).toBe(fresh);
  });
  it('uses the real ownership-transfer ledger to fence a transfer away and back', async () => {
    await approve();
    await pass('test');
    sql.exec("UPDATE project_members SET role='admin' WHERE project_id='p' AND user_id='writer'");
    const transfer = async (user: string, toUserId: string) =>
      app.request(
        '/api/projects/p/ownership-transfer',
        {
          method: 'POST',
          headers: { 'x-test-user': user, 'Content-Type': 'application/json' },
          body: JSON.stringify({ toUserId }),
        },
        env
      );
    expect((await transfer('owner', 'writer')).status).toBe(200);
    expect((await transfer('writer', 'owner')).status).toBe(200);
    await expect(start('build')).rejects.toThrow('need a new approval');
    expect(
      sql
        .prepare(
          'SELECT approved_by_user_id,approved_at FROM approved_command_revisions WHERE id=?'
        )
        .get(revisionId)
    ).toMatchObject({ approved_by_user_id: 'owner', approved_at: expect.any(String) });
  });

  it('leaves old approval active during pending/declined edits but fences delayed decisions', async () => {
    await approve();
    const edit = await proposeRevision(env, caller, defs);
    const replacement = await proposeRevision(env, caller, defs);
    await expect(
      decideRevision(env, 'p', 'chat', 'owner', {
        action: 'approve',
        revisionId: edit,
        secrets: { 'fixture-key': 'x' },
        outputReturned: true,
      })
    ).rejects.toThrow('no longer');
    await decideRevision(env, 'p', 'chat', 'owner', { action: 'decline', revisionId: replacement });
    expect((await commandsView(env, 'p', 'chat', 'owner')).active?.id).toBe(revisionId);
    const newGrant = await proposeRevision(env, caller, defs);
    await approve(newGrant);
    expect((await commandsView(env, 'p', 'chat', 'owner')).active?.id).toBe(newGrant);
  });
  it('reuses completed passes after clean wake and interrupts only unresolved generation-bound work', async () => {
    await approve();
    await pass('test');
    sql.exec("UPDATE workspaces SET callback_generation='g2' WHERE id='w'");
    caller.generation = 'g2';
    const build = await start('build');
    expect(build.expected_sha).toBe(SHA);
    await expect(
      authorizeRun(env, build, { agentSessionId: 'a', revisionId, commitSha: 'b'.repeat(40) })
    ).rejects.toThrow();
    sql.exec("UPDATE workspaces SET callback_generation='g3' WHERE id='w'");
    expect((await reconcileRun(env, build)).status).toBe('interrupted');
    expect(
      (await commandsView(env, 'p', 'chat', 'owner')).runs.find((r) => r.name === 'test')?.status
    ).toBe('passed');
  });
  it('retains the chain slot when a runtime is merely stopping or its node reports an error', async () => {
    await approve();
    const run = await start('test');
    mocks.transport.mockRejectedValue(new Error('unreachable'));
    sql.exec("UPDATE nodes SET status='error' WHERE id='n'");
    expect((await reconcileRun(env, run)).released).toBe(0);
    sql.exec("UPDATE workspaces SET status='stopping' WHERE id='w'");
    expect((await reconcileRun(env, run)).released).toBe(0);
    sql.exec("UPDATE workspaces SET status='stopped' WHERE id='w'");
    expect((await reconcileRun(env, run)).status).toBe('cancelled');
  });

  it('releases a skipped dispatch and a confirmed refusal, while a lost reply fences retries', async () => {
    await approve();
    const run = await start('test');
    sql.exec('UPDATE approved_command_runs SET cancel_requested=1');
    await dispatchRun(env, run);
    expect(mocks.transport).not.toHaveBeenCalled();
    expect((await loadRun(env, 'p', 'chat', run.id)).released).toBe(1);
    const refused = await start('test');
    mocks.transport.mockResolvedValueOnce({
      runId: refused.id,
      status: 'failed',
      reason: 'denied',
      commitSha: null,
    });
    await dispatchRun(env, refused);
    expect((await loadRun(env, 'p', 'chat', refused.id)).released).toBe(1);
    const unknown = await start('test');
    mocks.transport.mockRejectedValueOnce(new Error('lost'));
    await dispatchRun(env, unknown);
    await expect(start('lint')).rejects.toThrow();
  });

  it('uses the scoped profile name without changing grant identity', async () => {
    sql.exec(
      "INSERT INTO agent_profiles(id,project_id,user_id,name) VALUES ('profile','p','owner','Astra'); UPDATE agent_sessions SET agent_profile_id='profile'"
    );
    const verified = await verifiedCaller(env, token);
    expect(verified.agent).toBe('Astra');
    expect(verified.identity).toContain('profile');
    sql.exec("UPDATE agent_profiles SET project_id='other-p'");
    expect((await verifiedCaller(env, token)).agent).toBe('codex');
  });

  it('rotates a reserved value and invalidates prior passes', async () => {
    await approve();
    for (const name of ['test', 'lint', 'build']) await pass(name);
    revisionId = await proposeRevision(env, caller, defs);
    await decideRevision(env, 'p', 'chat', 'owner', {
      action: 'approve',
      revisionId,
      secrets: { 'fixture-key': 'synthetic-replacement' },
      outputReturned: true,
    });
    await expect(start('check')).rejects.toThrow();
    for (const name of ['test', 'lint', 'build']) await pass(name);
    const keyed = await start('check');
    expect(
      (await authorizeRun(env, keyed, { agentSessionId: 'a', revisionId, commitSha: SHA })).secret
    ).toBe('synthetic-replacement');
  });

  it('reconciles an accepted lost reply without dispatching the command again', async () => {
    await approve();
    mocks.transport.mockRejectedValueOnce(new Error('lost reply'));
    await handleApprovedCommand(1, { name: 'test', requestId: 'lost' }, token, env, 'run');
    const run = sql.prepare('SELECT id FROM approved_command_runs').get() as { id: string };
    await authorizeRun(env, await loadRun(env, 'p', 'chat', run.id), {
      agentSessionId: 'a',
      revisionId,
      commitSha: SHA,
    });
    mocks.transport.mockResolvedValueOnce({
      runId: run.id,
      status: 'passed',
      commitSha: SHA,
      reason: 'completed',
    });
    const replay = await handleApprovedCommand(
      2,
      { name: 'test', requestId: 'lost' },
      token,
      env,
      'run'
    );
    expect(replay.error).toBeUndefined();
    expect(mocks.transport).toHaveBeenCalledTimes(1);
    await handleApprovedCommand(3, { runId: run.id }, token, env, 'status');
    expect(mocks.transport).toHaveBeenCalledTimes(2);
    expect((await loadRun(env, 'p', 'chat', run.id)).status).toBe('passed');
  });
  it('keeps status available on an older VM but reserves new runs only on a compatible agent', async () => {
    await approve();
    const prior = await pass('lint');
    env.VM_AGENT_REQUIRED_VERSION = 'new-version';
    sql.exec("UPDATE nodes SET agent_version='old-version'");
    const invoke = () =>
      handleApprovedCommand(1, { name: 'test', requestId: 'retry-after-wake' }, token, env, 'run');
    expect((await invoke()).error?.message).toContain('VM agent');
    expect((await commandsView(env, 'p', 'chat', 'owner')).unavailableReason).toContain('VM agent');
    expect(
      (await handleApprovedCommand(2, { runId: prior.id }, token, env, 'status')).error
    ).toBeUndefined();
    expect(mocks.transport).not.toHaveBeenCalled();
    sql.exec("UPDATE nodes SET agent_version='new-version'");
    expect((await invoke()).error).toBeUndefined();
    expect(mocks.transport).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing task before creating a reservation that the VM cannot accept', async () => {
    await approve();
    const response = await handleApprovedCommand(
      1,
      { name: 'test', requestId: 'missing-task' },
      { ...token, taskId: '' },
      env,
      'run'
    );
    expect(response.error?.message).toContain('task');
    expect(mocks.transport).not.toHaveBeenCalled();
    expect((await commandsView(env, 'p', 'chat', 'owner')).runs).toHaveLength(0);
  });

  it('refuses launch after the chat has moved to another task', async () => {
    await approve();
    const run = await start('test');
    mocks.chat.mockResolvedValueOnce({
      id: 'chat',
      workspaceId: 'w',
      createdByUserId: 'owner',
      taskId: 'other',
    });
    await expect(
      authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA })
    ).rejects.toThrow('identity');
  });
  it('rejects unsupported runtimes and mismatched verified chat/agent identities', async () => {
    expect(await verifiedCaller(env, token)).toMatchObject(caller);
    sql.exec("UPDATE workspaces SET callback_generation=NULL WHERE id='w'");
    await expect(verifiedCaller(env, { ...token, callbackGeneration: null })).rejects.toThrow(
      'restart'
    );
    sql.exec("UPDATE workspaces SET callback_generation='g1' WHERE id='w'");
    sql.exec("UPDATE nodes SET runtime='cf-container' WHERE id='n'");
    await expect(verifiedCaller(env, token)).rejects.toThrow('unavailable');
    sql.exec("UPDATE nodes SET runtime='vm' WHERE id='n'");
    mocks.acp.mockResolvedValueOnce({
      workspaceId: 'w',
      chatSessionId: 'other-chat',
      status: 'running',
    });
    await expect(verifiedCaller(env, token)).rejects.toThrow('identity');
  });
  it('lists and dispatches real grouped MCP methods with override rejection', () => {
    expect(LISTED_MCP_TOOLS.map((t) => t.name)).toEqual(
      expect.arrayContaining(['approved_commands_read', 'approved_commands_write'])
    );
    expect(
      resolveGroupedToolCall(1, 'approved_commands_write', {
        method: 'run',
        name: 'test',
        requestId: 'r',
      })
    ).toMatchObject({
      toolName: 'approved_commands_run',
      toolArgs: { name: 'test', requestId: 'r' },
    });
    expect(
      resolveGroupedToolCall(1, 'approved_commands_write', {
        method: 'run',
        name: 'test',
        requestId: 'r',
        env: { KEY: 'x' },
      })
    ).toHaveProperty('error');
  });
  it('isolates malformed display rows while evidence reads remain fail closed', async () => {
    await approve();
    const run = await pass('test');
    expect(safeHistory([run, { id: 'bad' }, run])).toHaveLength(2);
    expect(safeHistory([{ id: 'bad' }])).toEqual([]);
    sql.exec("UPDATE approved_command_runs SET prerequisite_ids='invalid' WHERE name='test'");
    await expect(start('build')).rejects.toThrow();
  });
  it('moves an undeliverable notice behind the next chat outcome', async () => {
    await approve();
    const first = await pass('test');
    const second = await pass('lint');
    sql.exec(
      "INSERT INTO platform_settings(key,value,updated_at) VALUES ('approvedCommands.reconcileBatch','1',CURRENT_TIMESTAMP)"
    );
    invalidateAdminSettings(env);
    sql
      .prepare('UPDATE approved_command_runs SET notified_at=NULL,finished_at=? WHERE id=?')
      .run(new Date(Date.now() - 10000).toISOString(), first.id);
    sql.prepare('UPDATE approved_command_runs SET notified_at=NULL WHERE id=?').run(second.id);
    mocks.deliver.mockClear().mockRejectedValueOnce(new Error('unreachable'));
    for (let i = 0; i < 2; i++) {
      const work: Promise<unknown>[] = [];
      await scheduleCommandMaintenance(env, (p) => work.push(p));
      await Promise.all(work);
    }
    expect(mocks.deliver.mock.calls.map((args) => args[2].deliveryId.split(':')[2])).toEqual([
      first.id,
      second.id,
    ]);
  });
  it('reconciles out of band from cron with no implicit restart', async () => {
    await approve();
    const run = await start('test');
    const pending: Promise<unknown>[] = [];
    await scheduleCommandMaintenance(env, (p) => pending.push(p));
    await Promise.all(pending);
    expect(mocks.transport).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'status',
      run.id
    );
  });
});

describe('concurrency barriers and real transport', () => {
  it('refuses generic inbox acknowledgement and keeps the revision pending', async () => {
    sql.prepare('UPDATE asks SET failure_count=0,blocking=0 WHERE id=?').run(revisionId);
    const ctx: OperationContext = {
      env,
      ports: createOperationPorts(env),
      requestId: 'review',
      actor: { userId: 'owner', via: 'web', scopes: new Set(['sam.read', 'sam.write']) },
    };
    await expect(
      answerInboxItem(ctx, { projectId: 'p', ref: `ask:${revisionId}` })
    ).rejects.toThrow('Generic acknowledgement');
    expect((await commandsView(env, 'p', 'chat', 'owner')).active).toBeNull();
    expect((await commandsView(env, 'p', 'chat', 'owner')).pending?.id).toBe(revisionId);
    expect(sql.prepare('SELECT status FROM asks WHERE id=?').get(revisionId)).toEqual({
      status: 'open',
    });
  });
  it('blocks secret release when revocation wins at the final write', async () => {
    await approve();
    await pass('test');
    await pass('build');
    await pass('lint');
    const run = await start('check');
    let release!: () => void;
    let reached!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const ready = new Promise<void>((r) => (reached = r));
    const database = env.DATABASE;
    const gated = {
      ...env,
      DATABASE: {
        ...database,
        prepare: (query: string) => {
          const stmt = database.prepare(query);
          if (!query.includes('SET authorized_at')) return stmt;
          return {
            ...stmt,
            bind: (...args: unknown[]) => {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                run: async () => {
                  reached();
                  await blocked;
                  return bound.run();
                },
              };
            },
          };
        },
      },
    } as Env;
    const launch = authorizeRun(gated, run, { agentSessionId: 'a', revisionId, commitSha: SHA });
    await ready;
    await decideRevision(env, 'p', 'chat', 'owner', { action: 'revoke', revisionId });
    release();
    await expect(launch).rejects.toThrow('authority changed');
    expect((await loadRun(env, 'p', 'chat', run.id)).authorized_at).toBeNull();
  });
  it.each(['passed', 'failed'] as const)(
    'fences a late %s completion when cancellation wins during its final batch',
    async (outcome) => {
      await approve();
      const run = await start('test');
      await authorizeRun(env, run, { agentSessionId: 'a', revisionId, commitSha: SHA });
      let release!: () => void;
      let reached!: () => void;
      let held = false;
      const blocked = new Promise<void>((r) => (release = r));
      const ready = new Promise<void>((r) => (reached = r));
      const gated = {
        ...env,
        DATABASE: {
          ...env.DATABASE,
          batch: async (stmts: D1PreparedStatement[]) => {
            if (!held) {
              held = true;
              reached();
              await blocked;
            }
            return env.DATABASE.batch(stmts);
          },
        },
      } as Env;
      const finish = finishRun(gated, run, {
        runId: run.id,
        status: outcome,
        commitSha: SHA,
        reason: 'completed',
      });
      await ready;
      await cancelRun(env, run);
      release();
      await finish;
      expect((await loadRun(env, 'p', 'chat', run.id)).status).toBe('cancelled');
    }
  );
  it('quarantines repeated inconclusive probes and a manual confirmed status recovers it', async () => {
    await approve();
    const run = await start('test');
    mocks.transport.mockRejectedValue(new Error('unreachable'));
    sql.exec(
      "INSERT INTO platform_settings(key,value,updated_at) VALUES ('approvedCommands.reconcileMaxAttempts','2',CURRENT_TIMESTAMP)"
    );
    invalidateAdminSettings(env);
    for (let tick = 0; tick < 2; tick++) {
      sql.prepare('UPDATE approved_command_runs SET next_check_at=0 WHERE id=?').run(run.id);
      const pending: Promise<unknown>[] = [];
      await scheduleCommandMaintenance(env, (p) => pending.push(p));
      await Promise.all(pending);
    }
    expect(
      sql.prepare('SELECT next_check_at FROM approved_command_runs WHERE id=?').get(run.id)
    ).toEqual({ next_check_at: null });
    const pending: Promise<unknown>[] = [];
    await scheduleCommandMaintenance(env, (p) => pending.push(p));
    await Promise.all(pending);
    expect(mocks.transport).toHaveBeenCalledTimes(2);
    expect((await loadRun(env, 'p', 'chat', run.id)).released).toBe(0);
    mocks.transport.mockResolvedValue({
      runId: run.id,
      status: 'interrupted',
      commitSha: null,
      reason: 'interrupted',
    });
    expect((await reconcileRun(env, run)).status).toBe('interrupted');
    expect((await start('test')).id).not.toBe(run.id);
  });
  it('runs real MCP authentication, grouped dispatch, management transport and independent VM callbacks', async () => {
    await approve();
    const entries = new Map<string, unknown>([['mcp:test-token', token]]);
    env.KV = {
      get: async (key: string) => entries.get(key) ?? null,
      put: async (key: string, value: string) => {
        entries.set(key, JSON.parse(value));
      },
      delete: async (key: string) => {
        entries.delete(key);
      },
    } as unknown as KVNamespace;
    const transport = await vi.importActual<typeof import('../../src/routes/mcp/workspace-tools')>(
      '../../src/routes/mcp/workspace-tools'
    );
    mocks.transport.mockImplementation(transport.proxyApprovedCommandOnVm);
    mocks.fetchNode.mockImplementation(async (_node, _env, _url, opts: RequestInit) => {
      const body = JSON.parse(String(opts.body));
      return Response.json({
        runId: body.runId,
        status: 'running',
        commitSha: null,
        reason: 'running',
      });
    });
    const response = await app.request(
      '/mcp',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'approved_commands_write',
            arguments: { method: 'run', name: 'test', requestId: 'network-run' },
          },
        }),
      },
      env
    );
    const rpc = (await response.json()) as {
      error?: unknown;
      result: { content: { text: string }[] };
    };
    expect(rpc.error).toBeUndefined();
    const result = JSON.parse(rpc.result.content[0]!.text) as { id: string };
    expect(result.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(mocks.fetchNode).toHaveBeenCalledTimes(1);
    const args = mocks.fetchNode.mock.calls[0]!;
    expect(args[2]).toBe('https://n.vm.example.test:8443/workspaces/w/mcp/approved-commands');
    expect(args[3]).toMatchObject({
      method: 'POST',
      headers: { 'X-SAM-Node-Id': 'n', 'X-SAM-Workspace-Id': 'w' },
    });
    expect(args[5]).toEqual({ noWakeContainer: true, recoverContainerOnTimeout: false });
    expect(
      (await callback(result.id, 'authorize', { agentSessionId: 'a', revisionId, commitSha: SHA }))
        .status
    ).toBe(200);
    expect(
      (
        await callback(result.id, 'finish', {
          runId: result.id,
          status: 'passed',
          commitSha: SHA,
          reason: 'completed',
        })
      ).status
    ).toBe(200);
    expect((await commandsView(env, 'p', 'chat', 'owner')).runs[0]?.status).toBe('passed');
    sql.exec("UPDATE workspaces SET status='stopped' WHERE id='w'");
    const denied = await app.request(
      '/mcp',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'approved_commands_read', arguments: { method: 'list' } },
        }),
      },
      env
    );
    expect(denied.status).toBe(401);
  });
});

describe('combined app callback JWT and browser routing', () => {
  it.each(['stopped', 'sleeping', 'deleted', 'stopping', 'error'])(
    'refuses workspace %s with the formerly valid callback token',
    async (status) => {
      await approve();
      const run = await start('test');
      const jwt = await signCurrentWorkspaceCallbackToken('w', env);
      expect(
        (
          await callback(
            run.id,
            'authorize',
            { agentSessionId: 'a', revisionId, commitSha: SHA },
            jwt
          )
        ).status
      ).toBe(200);
      sql.prepare('UPDATE workspaces SET status = ? WHERE id = ?').run(status, 'w');
      expect(
        (
          await callback(
            run.id,
            'authorize',
            { agentSessionId: 'a', revisionId, commitSha: SHA },
            jwt
          )
        ).status
      ).toBe(410);
    }
  );

  it('accepts live workspace JWT authorize/finish without a browser session', async () => {
    await approve();
    const run = await start('test');
    expect(
      (await callback(run.id, 'authorize', { agentSessionId: 'a', revisionId, commitSha: SHA }))
        .status
    ).toBe(200);
    expect(
      (
        await callback(run.id, 'finish', {
          runId: run.id,
          status: 'passed',
          commitSha: SHA,
          reason: 'completed',
        })
      ).status
    ).toBe(200);
    expect((await loadRun(env, 'p', 'chat', run.id)).status).toBe('passed');
  });
  it('rejects node tokens, wrong workspace tokens, stale generations and stopped resources', async () => {
    await approve();
    const run = await start('test');
    const body = { agentSessionId: 'a', revisionId, commitSha: SHA };
    expect(
      (await callback(run.id, 'authorize', body, await signCurrentNodeCallbackToken('n', env)))
        .status
    ).toBe(403);
    sql.exec(
      "INSERT INTO workspaces(id,node_id,user_id,project_id,status,callback_generation) VALUES ('other-w','n','other','other-p','running','other-generation')"
    );
    expect(
      (
        await callback(
          run.id,
          'authorize',
          body,
          await signCurrentWorkspaceCallbackToken('other-w', env)
        )
      ).status
    ).toBe(403);
    const old = await signCurrentWorkspaceCallbackToken('w', env);
    sql.exec("UPDATE workspaces SET callback_generation='g2' WHERE id='w'");
    expect((await callback(run.id, 'authorize', body, old)).status).toBe(401);
    sql.exec("UPDATE workspaces SET callback_generation='g1', status='stopped' WHERE id='w'");
    expect((await callback(run.id, 'authorize', body, old)).status).toBe(410);
  });
  it('GET and owner POST return the same view contract, reject cross-chat and never echo secrets', async () => {
    const url = '/api/projects/p/sessions/chat/approved-commands';
    const get = await app.request(url, { headers: { 'x-test-user': 'owner' } }, env);
    expect(get.status).toBe(200);
    expect(await get.json()).toHaveProperty('pending.id', revisionId);
    const post = await app.request(
      url,
      {
        method: 'POST',
        headers: {
          'x-test-user': 'owner',
          Origin: 'https://app.example.test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'approve',
          revisionId,
          secrets: { 'fixture-key': 'synthetic-key' },
          outputReturned: true,
        }),
      },
      env
    );
    expect(post.status).toBe(200);
    const data = await post.json();
    expect(data).toHaveProperty('active.id', revisionId);
    expect(JSON.stringify(data)).not.toContain('synthetic-key');
    const denied = await app.request(
      url,
      {
        method: 'POST',
        headers: {
          'x-test-user': 'writer',
          Origin: 'https://app.example.test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'revoke', revisionId }),
      },
      env
    );
    expect(denied.status).toBe(403);
    await expect(loadRun(env, 'other-p', 'chat', 'nonexistent')).rejects.toThrow();
  });
});
