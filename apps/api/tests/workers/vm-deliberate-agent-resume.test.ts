import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import { persistAgentCredentialAttribution } from '../../src/routes/workspaces/agent-credential-attribution';
import { agentSessionSuspendResumeRoutes } from '../../src/routes/workspaces/agent-session-suspend-resume';
import { agentSessionRoutes } from '../../src/routes/workspaces/agent-sessions';
import { ownerRouteApp } from './helpers/deliberate-agent-resume';
import {
  seedInstallation,
  seedNode,
  seedProject,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';

const bindings = env as unknown as Env;
afterEach(() => vi.restoreAllMocks());

async function vmFixture(worktreePath: string | null = null) {
  const p = `vm-resume-${crypto.randomUUID()}`;
  const target = {
    userId: `${p}-u`,
    otherUserId: `${p}-other`,
    projectId: `${p}-p`,
    nodeId: `${p}-n`,
    workspaceId: `${p}-w`,
    agentSessionId: `${p}-a`,
    chatSessionId: `${p}-c`,
    generation: `${p}-g`,
  };
  await seedUser(target.userId);
  await seedUser(target.otherUserId);
  await seedInstallation(`${p}-installation`, target.userId);
  await seedProject(target.projectId, target.userId, `${p}-installation`);
  await seedNode(target.nodeId, target.userId, { status: 'running' });
  await env.DATABASE.prepare("UPDATE nodes SET runtime='vm' WHERE id=?").bind(target.nodeId).run();
  await seedWorkspace(target.workspaceId, target.nodeId, target.userId, {
    projectId: target.projectId,
    chatSessionId: target.chatSessionId,
    status: 'running',
  });
  await env.DATABASE.prepare('UPDATE workspaces SET callback_generation=? WHERE id=?')
    .bind(target.generation, target.workspaceId)
    .run();
  await env.DATABASE.prepare(
    `INSERT INTO agent_sessions (id,workspace_id,user_id,status,agent_type,created_at,updated_at) VALUES (?,?,?,'running','codex','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')`
  )
    .bind(target.agentSessionId, target.workspaceId, target.userId)
    .run();
  await env.DATABASE.prepare('UPDATE agent_sessions SET worktree_path=? WHERE id=?')
    .bind(worktreePath, target.agentSessionId)
    .run();
  const app = ownerRouteApp(target.userId, 'session');
  app.route('/api/workspaces', agentSessionRoutes);
  app.route('/api/workspaces', agentSessionSuspendResumeRoutes);
  const path = `/api/workspaces/${target.workspaceId}/agent-sessions/${target.agentSessionId}`;
  const remote = {
    running: true,
    requests: [] as Array<{ path: string; body: unknown }>,
    resumeFailure: false,
    onResume: async (): Promise<void> => undefined,
  };
  const passthrough = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const pathname = new URL(request.url).pathname;
    const prefix = `/workspaces/${target.workspaceId}/agent-sessions/${target.agentSessionId}`;
    if (!pathname.startsWith(prefix)) return passthrough(input, init);
    expect(request.headers.get('Authorization')).toMatch(/^Bearer /);
    expect(request.headers.get('X-SAM-Workspace-Id')).toBe(target.workspaceId);
    const text = await request.text();
    const body: unknown = text ? JSON.parse(text) : null;
    remote.requests.push({ path: pathname, body });
    if (pathname.endsWith('/stop')) {
      remote.running = false;
      return Response.json({ status: 'stopped' });
    }
    expect(pathname).toBe(`${prefix}/resume`);
    expect(body).toEqual({ restoreAgent: true, ...(worktreePath ? { worktreePath } : {}) });
    if (remote.resumeFailure)
      return Response.json({ error: 'saved context unavailable' }, { status: 409 });
    remote.running = true;
    await remote.onResume();
    return Response.json({
      id: target.agentSessionId,
      workspaceId: target.workspaceId,
      status: 'running',
    });
  });
  const post = (operation: string) =>
    app.request(`${path}/${operation}`, { method: 'POST' }, bindings);
  const row = () =>
    env.DATABASE.prepare('SELECT * FROM agent_sessions WHERE id=?')
      .bind(target.agentSessionId)
      .first();
  expect((await post('stop')).status).toBe(200);
  expect(await row()).toMatchObject({ status: 'stopped' });
  expect(remote.running).toBe(false);
  return { target, post, row, remote };
}

describe('VM Stop and exact agent resume through real routes and D1', () => {
  it.each([null, '/workspaces/project/.worktrees/review-branch'])(
    'restores the canonical worktree %s through the node service payload',
    async (worktreePath) => {
      const f = await vmFixture(worktreePath);
      expect((await f.post('resume')).status).toBe(200);
      expect(f.remote.requests.at(-1)?.body).toEqual({
        restoreAgent: true,
        ...(worktreePath ? { worktreePath } : {}),
      });
      expect(await f.row()).toMatchObject({ status: 'running', worktree_path: worktreePath });
    }
  );
  it('admits credential attribution during acknowledged resume without treating updated_at as a new episode', async () => {
    const f = await vmFixture();
    const stopped = await f.row();
    f.remote.onResume = async () => {
      const t = f.target;
      const result = await persistAgentCredentialAttribution(
        bindings,
        {
          workspaceId: t.workspaceId,
          userId: t.userId,
          projectId: t.projectId,
          chatSessionId: t.chatSessionId,
          status: 'running',
          nodeId: t.nodeId,
          nodeStatus: 'running',
          callbackGeneration: t.generation,
        },
        {
          workspaceId: t.workspaceId,
          agentSessionId: t.agentSessionId,
          agentType: 'codex',
          attribution: {
            credentialSource: 'platform',
            credentialScope: 'platform',
            credentialReference: 'platform-test',
          },
        }
      );
      expect(result?.credentialGeneration).toBe(1);
      const attributed = await f.row();
      expect(attributed?.updated_at).not.toBe(stopped?.updated_at);
      expect(attributed?.stopped_at).toBe(stopped?.stopped_at);
    };
    const response = await f.post('resume');
    expect(response.status).toBe(200);
    expect(await f.row()).toMatchObject({
      status: 'running',
      stopped_at: null,
      suspended_at: null,
      agent_credential_generation: 1,
      agent_credential_reference: 'platform-test',
    });
    expect(f.remote.requests.map((r) => r.path.split('/').pop())).toEqual(['stop', 'resume']);
  });

  const mutations = [
    [
      'new stopped episode',
      "UPDATE agent_sessions SET stopped_at='2099-01-01T00:00:00Z' WHERE id=?",
      'agentSessionId',
    ],
    [
      'new suspended episode',
      "UPDATE agent_sessions SET status='suspended',suspended_at='2099-01-01T00:00:00Z' WHERE id=?",
      'agentSessionId',
    ],
    [
      'credential generation replaced',
      "UPDATE workspaces SET callback_generation='successor' WHERE id=?",
      'workspaceId',
    ],
    [
      'conversation rebound',
      "UPDATE workspaces SET chat_session_id=chat_session_id || '-successor' WHERE id=?",
      'workspaceId',
    ],
    ['project detached', 'UPDATE workspaces SET project_id=NULL WHERE id=?', 'workspaceId'],
    ['workspace sleeping', "UPDATE workspaces SET status='sleeping' WHERE id=?", 'workspaceId'],
    ['node stopped', "UPDATE nodes SET status='stopped' WHERE id=?", 'nodeId'],
    [
      'node credential generation replaced',
      "UPDATE nodes SET callback_generation='successor' WHERE id=?",
      'nodeId',
    ],
    [
      'node incarnation replaced',
      "UPDATE nodes SET runtime_incarnation_id='successor' WHERE id=?",
      'nodeId',
    ],
    [
      'workspace deletion proven',
      "UPDATE workspaces SET runtime_deletion_confirmed_at='2099-01-01T00:00:00Z' WHERE id=?",
      'workspaceId',
    ],
    ['workspace node detached', 'UPDATE workspaces SET node_id=NULL WHERE id=?', 'workspaceId'],
  ] as const;
  it.each(mutations)(
    'refuses %s that lands during remote resume without overwriting it',
    async (_name, sql, key) => {
      const f = await vmFixture();
      let afterMutation: unknown;
      f.remote.onResume = async () => {
        await env.DATABASE.prepare(sql).bind(f.target[key]).run();
        afterMutation = await f.row();
      };
      const response = await f.post('resume');
      expect(response.status).toBe(409);
      expect(await f.row()).toEqual(afterMutation);
      // VM compensation retains the canonical managed host. It must not issue an
      // attempt cleanup that could kill a concurrently adopted conversation.
      expect(f.remote.running).toBe(true);
      expect(f.remote.requests.map((r) => r.path.split('/').pop())).toEqual(['stop', 'resume']);
    }
  );
  it.each(['workspaces', 'nodes'] as const)(
    'refuses changed %s ownership at the final write',
    async (table) => {
      const f = await vmFixture();
      let afterMutation: unknown;
      f.remote.onResume = async () => {
        await env.DATABASE.prepare(`UPDATE ${table} SET user_id=? WHERE id=?`)
          .bind(f.target.otherUserId, table === 'nodes' ? f.target.nodeId : f.target.workspaceId)
          .run();
        afterMutation = await f.row();
      };
      expect((await f.post('resume')).status).toBe(409);
      expect(await f.row()).toEqual(afterMutation);
    }
  );
  it('retains a canonical host after an ambiguous lost CAS and remains controllable by ordinary Stop', async () => {
    const f = await vmFixture();
    f.remote.onResume = async () => {
      await env.DATABASE.prepare(
        "UPDATE agent_sessions SET stopped_at='2099-01-01T00:00:00Z' WHERE id=?"
      )
        .bind(f.target.agentSessionId)
        .run();
    };
    expect((await f.post('resume')).status).toBe(409);
    expect(f.remote.running).toBe(true);
    expect((await f.post('stop')).status).toBe(200);
    expect(f.remote.running).toBe(false);
    expect(f.remote.requests.map((r) => r.path.split('/').pop())).toEqual([
      'stop',
      'resume',
      'stop',
    ]);
  });
  it('keeps stopped D1 state when the external restore fails', async () => {
    const f = await vmFixture();
    const before = await f.row();
    f.remote.resumeFailure = true;
    expect((await f.post('resume')).status).toBeGreaterThanOrEqual(400);
    expect(await f.row()).toEqual(before);
    expect(f.remote.running).toBe(false);
  });
});
