/**
 * Restart VM agent is refused whenever the restart could leave the server unable to report
 * (`operations-actions/restart-vm-agent.ts`). Targets, the node row and the admin setting live
 * on a real SQL engine and go through the real settings resolver; only the node-agent transport
 * is replaced, answering like the Go handler (`vm-agent/internal/server/self_restart.go`).
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ nodeAgentRequest: vi.fn() }));

vi.mock('../../../src/services/node-agent', async () => ({
  ...(await vi.importActual<typeof import('../../../src/services/node-agent')>(
    '../../../src/services/node-agent'
  )),
  nodeAgentRequest: transport.nodeAgentRequest,
}));

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { __resetAdminSettingsCacheForTest } from '../../../src/services/admin-settings-resolution';
import {
  getNodeAgentBackgroundRequestTimeoutMs,
  getNodeAgentRequestTimeoutMs,
  NodeAgentHttpError,
} from '../../../src/services/node-agent';
import type { OperationsAccessContext } from '../../../src/services/operations-access';
import { executeAction } from '../../../src/services/operations-actions/executors';
import { resolveActionTarget } from '../../../src/services/operations-actions/targets';
import { createAllSchemaTables, createMemoryKv, createSqliteD1 } from '../../helpers/sqlite-d1';

const GRANT: OperationsAccessContext = {
  mode: 'read_ask',
  projectId: 'proj-ops',
  taskId: 'task-ops',
  userId: 'operator',
};
const CREDENTIAL_PROBE = 'eyJhbGciOiJSUzI1NiJ9.restart-test-credential';

let db: Database.Database;
let env: Env;

function insert(table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`
  ).run(...Object.values(row));
}

beforeEach(() => {
  __resetAdminSettingsCacheForTest();
  db = new Database(':memory:');
  createAllSchemaTables(db, schema);
  for (const id of ['operator', 'owner']) {
    insert('users', { id, email: `${id}@x.test`, name: id, role: 'user', status: 'active' });
  }
  insert('nodes', {
    id: 'node-1',
    user_id: 'owner',
    name: 'n',
    status: 'running',
    runtime: 'vm',
    health_status: 'healthy',
    provider_instance_id: 'srv-1',
  });
  insert('nodes', {
    id: 'node-gen',
    user_id: 'owner',
    name: 'g',
    status: 'running',
    runtime: 'vm',
    health_status: 'healthy',
    callback_generation: 'gen-7',
  });
  insert('nodes', {
    id: 'node-container',
    user_id: 'owner',
    name: 'c',
    status: 'running',
    runtime: 'cf-container',
    health_status: 'healthy',
  });
  env = { DATABASE: createSqliteD1(db), KV: createMemoryKv() } as unknown as Env;
});

afterEach(() => {
  db.close();
  vi.clearAllMocks();
});

async function run(targetId: string) {
  const target = await resolveActionTarget(env, GRANT, 'restart_vm_agent', targetId);
  expect(target, `target ${targetId}`).not.toBeNull();
  return executeAction(env, GRANT, 'restart_vm_agent', target!);
}

type AgentAnswer = { systemInfo?: unknown; restart?: () => unknown };

/** Answers like a deployed agent: system-info, then the restart handler. */
function agentAnswers({ systemInfo, restart }: AgentAnswer) {
  transport.nodeAgentRequest.mockImplementation(async (_id, _env, path: string, options) => {
    if (path === '/system-info') {
      if (systemInfo instanceof Error) throw systemInfo;
      return systemInfo;
    }
    if (path === '/admin/restart-agent') {
      await options.beforeExternalMutation?.();
      return restart ? restart() : { accepted: true, restartInMs: 1000 };
    }
    throw new Error(`unexpected path ${path}`);
  });
}

const CAPABLE = {
  callbackCredential: { issuedAt: 1, expiresAt: 2, persistedIssuedAt: 1, restartCheck: true },
};

function restartCalls() {
  return transport.nodeAgentRequest.mock.calls.filter(
    ([, , path]) => path === '/admin/restart-agent'
  );
}

function restartBody(): unknown {
  const [, , , options] = restartCalls()[0] ?? [];
  return JSON.parse(options.body);
}

function agentRefusal(reason: string) {
  return () => {
    throw new NodeAgentHttpError(
      409,
      JSON.stringify({ error: `refused: ${CREDENTIAL_PROBE}`, reason })
    );
  };
}

describe('restart_vm_agent goes ahead only after the server confirms its saved credential', () => {
  it('sends the check with the default margin and the generation the node row holds (null)', async () => {
    agentAnswers({ systemInfo: CAPABLE });
    const result = await run('node-1');
    expect(result).toMatchObject({ status: 'accepted', detail: { alreadyRequested: false } });
    expect(restartBody()).toEqual({
      savedCallbackCredential: { minValidSeconds: 3600, callbackGeneration: null },
    });
    const [, , , options] = restartCalls()[0];
    expect(options).toMatchObject({ method: 'POST', userId: 'operator' });
    expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(options).not.toHaveProperty('workspaceId');
  });

  it('compares against the generation stored on the row, not a fixed value', async () => {
    agentAnswers({ systemInfo: CAPABLE });
    expect(await run('node-gen')).toMatchObject({ status: 'accepted' });
    expect(restartBody()).toMatchObject({
      savedCallbackCredential: { callbackGeneration: 'gen-7' },
    });
  });

  it('reads the margin from the admin setting through the real resolver', async () => {
    insert('platform_settings', {
      key: 'operations.restartCredentialMinValidMinutes',
      value: '90',
      updated_at: '2026-12-27T00:00:00.000Z',
    });
    agentAnswers({ systemInfo: CAPABLE });
    expect(await run('node-1')).toMatchObject({ status: 'accepted' });
    expect(restartBody()).toMatchObject({ savedCallbackCredential: { minValidSeconds: 5400 } });
  });

  it('reports a restart the agent had already accepted', async () => {
    agentAnswers({
      systemInfo: CAPABLE,
      restart: () => ({ accepted: true, alreadyRequested: true }),
    });
    expect(await run('node-1')).toMatchObject({
      status: 'accepted',
      detail: { alreadyRequested: true },
    });
  });
});

describe('restart_vm_agent refuses when the restart could silence the server', () => {
  it.each([
    ['saved_credential_unavailable', /no saved credential/],
    ['saved_credential_invalid', /not valid for this node/],
    ['saved_credential_generation_mismatch', /earlier generation/],
    ['saved_credential_expiring', /expires within 60 minutes/],
  ])('maps the agent refusal %s to a plain refusal with a next step', async (reason, text) => {
    agentAnswers({ systemInfo: CAPABLE, restart: agentRefusal(reason) });
    const result = await run('node-1');
    expect(result.status).toBe('unsupported');
    expect(result.detail).toEqual({ reason });
    expect(result.message).toMatch(text);
    expect(result.message).toMatch(/repair_node_callbacks/);
    expect(result.message).not.toMatch(/force|override/i);
    // The agent's response body is never echoed into the approval or audit record.
    expect(JSON.stringify(result)).not.toContain(CREDENTIAL_PROBE);
  });

  it.each([
    ['an agent build without the check', { callbackCredential: { issuedAt: 1, expiresAt: 2 } }],
    ['an agent build that reports no credential metadata', { hostname: 'x' }],
    ['a check that is advertised as false', { callbackCredential: { restartCheck: false } }],
    ['a check advertised as a string', { callbackCredential: { restartCheck: 'true' } }],
    ['a malformed answer', 'not json'],
    ['an empty answer', null],
  ])('refuses %s without asking it to restart', async (_name, systemInfo) => {
    agentAnswers({ systemInfo });
    const result = await run('node-1');
    expect(result).toMatchObject({
      status: 'unsupported',
      detail: { reason: 'restart_check_unsupported' },
    });
    expect(result.message).toMatch(/repair_node_callbacks.*replace the server/);
    expect(restartCalls()).toHaveLength(0);
  });

  it.each([
    ['times out', new Error('Request timed out after 5000ms')],
    ['answers with an error status', new NodeAgentHttpError(502, CREDENTIAL_PROBE)],
  ])('refuses when the server %s at the check, without asking it to restart', async (_n, err) => {
    agentAnswers({ systemInfo: err });
    const result = await run('node-1');
    expect(result).toMatchObject({
      status: 'unsupported',
      detail: { reason: 'agent_unreachable' },
    });
    expect(restartCalls()).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain(CREDENTIAL_PROBE);
  });

  it('refuses when the node row changed between the check and the restart', async () => {
    agentAnswers({ systemInfo: CAPABLE });
    transport.nodeAgentRequest.mockImplementationOnce(async () => {
      db.prepare("UPDATE nodes SET callback_generation = 'rotated' WHERE id = 'node-1'").run();
      return CAPABLE;
    });
    const result = await run('node-1');
    expect(result.status).toBe('failed');
    expect(result.message).toMatch(/identity changed/);
  });

  it('keeps the standalone refusal for a 409 that names no credential reason', async () => {
    agentAnswers({
      systemInfo: CAPABLE,
      restart: () => {
        throw new NodeAgentHttpError(
          409,
          '{"error":"agent restart is not supported in standalone mode"}'
        );
      },
    });
    expect(await run('node-1')).toMatchObject({
      status: 'unsupported',
      message: 'The node agent refused a restart (standalone mode)',
    });
  });

  it('does not trust an unknown reason the agent sends', async () => {
    agentAnswers({ systemInfo: CAPABLE, restart: agentRefusal('saved_credential_fine') });
    const result = await run('node-1');
    expect(result.detail).toBeUndefined();
    expect(result.message).toMatch(/standalone/);
  });

  it('reports a rejected check (400) as failed, not as a restart', async () => {
    agentAnswers({
      systemInfo: CAPABLE,
      restart: () => {
        throw new NodeAgentHttpError(400, CREDENTIAL_PROBE);
      },
    });
    const result = await run('node-1');
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result)).not.toContain(CREDENTIAL_PROBE);
  });

  it('reports an unreadable reply or a dropped connection as failed, without quoting it', async () => {
    agentAnswers({
      systemInfo: CAPABLE,
      restart: () => {
        throw new SyntaxError(`Unexpected token in JSON: ${CREDENTIAL_PROBE}`);
      },
    });
    const result = await run('node-1');
    expect(result).toMatchObject({ status: 'failed' });
    expect(result.message).toMatch(/may or may not restart/);
    expect(JSON.stringify(result)).not.toContain(CREDENTIAL_PROBE);
  });

  it('waits for the server as long as an operator-facing request does, not the short background timeout', async () => {
    agentAnswers({ systemInfo: CAPABLE });
    await run('node-1');
    const timeouts = transport.nodeAgentRequest.mock.calls.map(
      ([, , , options]) => options.requestTimeoutMs
    );
    expect(timeouts).toEqual([
      getNodeAgentRequestTimeoutMs(env),
      getNodeAgentRequestTimeoutMs(env),
    ]);
    expect(getNodeAgentRequestTimeoutMs(env)).toBeGreaterThan(
      getNodeAgentBackgroundRequestTimeoutMs(env)
    );
  });

  it('an agent that passed the check but has no restart endpoint (404) is unsupported (rule 54)', async () => {
    agentAnswers({
      systemInfo: CAPABLE,
      restart: () => {
        throw new NodeAgentHttpError(404, 'not found');
      },
    });
    expect(await run('node-1')).toMatchObject({ status: 'unsupported' });
  });

  it('keeps the existing refusal for runtimes with no restartable agent, without calling them', async () => {
    expect(await run('node-container')).toMatchObject({
      status: 'unsupported',
      message: 'Node runtime cf-container has no restartable VM agent',
    });
    expect(transport.nodeAgentRequest).not.toHaveBeenCalled();
  });
});
