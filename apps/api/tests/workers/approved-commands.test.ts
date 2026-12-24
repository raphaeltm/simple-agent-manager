import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { mcpRoutes } from '../../src/routes/mcp';
import { projectsRoutes } from '../../src/routes/projects';
import { workspacesRoutes } from '../../src/routes/workspaces';
import { approvedCommandCallbackRoutes } from '../../src/routes/workspaces/approved-command-callback';
import { updateAdminSettings } from '../../src/services/admin-settings';
import { signCurrentWorkspaceCallbackToken } from '../../src/services/jwt';
import { storeMcpToken } from '../../src/services/mcp-token';
import { seed, testEnv } from './helpers/inbox-harness';

const SHA = 'a'.repeat(40);
function routes() {
  const app = new Hono<{ Bindings: Env }>();
  app.onError(handleAppError);
  app.route('/api/workspaces', approvedCommandCallbackRoutes);
  app.route('/api/workspaces', workspacesRoutes);
  app.route('/api/projects', projectsRoutes);
  app.route('/mcp', mcpRoutes);
  return app;
}
afterEach(() => vi.unstubAllGlobals());

/** Real workerd D1 with shipped migrations + KV + ProjectData; only the VM network is fake. */
describe('approved commands on Workers bindings', () => {
  it('uses the real MCP auth, owner browser review, atomic D1 reservation and callback paths', async () => {
    const s = await seed();
    const env: Env = {
      ...testEnv,
      DURABLE_PROMPT_DELIVERY_ENABLED: 'false',
    };
    await env.DATABASE.prepare('UPDATE workspaces SET callback_generation = ? WHERE id = ?')
      .bind('command-generation', s.workspaceId)
      .run();
    await env.DATABASE.prepare('UPDATE tasks SET workspace_id = ? WHERE id = ?')
      .bind(s.workspaceId, s.taskId)
      .run();
    await storeMcpToken(env.KV, s.token, {
      taskId: s.taskId,
      projectId: s.projectId,
      userId: s.ownerId,
      workspaceId: s.workspaceId,
      agentSessionId: s.agentSessionId,
      chatSessionId: s.chatSessionId,
      callbackGeneration: 'command-generation',
      createdAt: new Date().toISOString(),
    });
    await s.project.createAcpSession({
      id: s.agentSessionId,
      chatSessionId: s.chatSessionId,
      agentType: 'codex',
      initialPrompt: null,
    });
    const nodeId = await env.DATABASE.prepare('SELECT node_id FROM workspaces WHERE id = ?')
      .bind(s.workspaceId)
      .first<string>('node_id');
    await s.project.transitionAcpSession(s.agentSessionId, 'assigned', {
      actorType: 'system',
      workspaceId: s.workspaceId,
      nodeId: nodeId ?? undefined,
    });
    await s.project.transitionAcpSession(s.agentSessionId, 'running', { actorType: 'system' });
    const app = routes();
    const vm = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { runId?: string };
      return Response.json({
        runId: body.runId,
        status: 'running',
        commitSha: null,
        reason: 'running',
      });
    });
    vi.stubGlobal('fetch', vm);
    const call = async (method: string, args: Record<string, unknown>) => {
      const response = await app.request(
        '/mcp',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: crypto.randomUUID(),
            method: 'tools/call',
            params: {
              name: method === 'list' ? 'approved_commands_read' : 'approved_commands_write',
              arguments: { method, ...args },
            },
          }),
        },
        env
      );
      expect(response.status).toBe(200);
      return response.json<{ error?: unknown; result?: { content: { text: string }[] } }>();
    };
    const disabled = await call('propose', { commands: [] });
    expect(disabled.error).toMatchObject({
      message: 'Approved commands are disabled on this installation',
    });
    await updateAdminSettings(env, {
      actorUserId: s.ownerId,
      changes: [{ name: 'approvedCommands.enabled', value: true }],
    });
    expect((await call('run', { name: 'test', requestId: 'unapproved' })).error).toBeDefined();
    const proposed = await call('propose', {
      commands: [{ name: 'test', argv: ['true'], requires: [], timeoutMs: 10000 }],
    });
    expect(proposed.error).toBeUndefined();
    const view = JSON.parse(proposed.result?.content[0]?.text ?? '{}') as {
      pending: { id: string };
    };
    const revisionId = view.pending.id;
    const path = `/api/projects/${s.projectId}/sessions/${s.chatSessionId}/approved-commands`;
    const decision = await app.request(
      path,
      {
        method: 'POST',
        headers: {
          Cookie: s.ownerCookie,
          'Content-Type': 'application/json',
          Origin: `https://app.${env.BASE_DOMAIN}`,
        },
        body: JSON.stringify({ action: 'approve', revisionId, secrets: {} }),
      },
      env
    );
    expect(decision.status).toBe(200);
    expect(await decision.json()).toHaveProperty('active.id', revisionId);
    const [first, retry] = await Promise.all([
      call('run', { name: 'test', requestId: 'same' }),
      call('run', { name: 'test', requestId: 'same' }),
    ]);
    expect(first.error).toBeUndefined();
    expect(retry.error).toBeUndefined();
    const a = JSON.parse(first.result?.content[0]?.text ?? '{}') as { id: string };
    const b = JSON.parse(retry.result?.content[0]?.text ?? '{}') as { id: string };
    expect(a.id).toBe(b.id);
    expect(a.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(vm).toHaveBeenCalledTimes(1);
    const bearer = await signCurrentWorkspaceCallbackToken(s.workspaceId, env);
    const callback = async (op: string, body: unknown) =>
      app.request(
        `/api/workspaces/${s.workspaceId}/approved-commands/${a.id}/${op}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        env
      );
    expect(
      (
        await callback('authorize', {
          agentSessionId: s.agentSessionId,
          revisionId,
          commitSha: SHA,
        })
      ).status
    ).toBe(200);
    expect(
      (
        await callback('finish', {
          runId: a.id,
          status: 'passed',
          commitSha: SHA,
          reason: 'completed',
          output: 'read <[REDACTED]>',
          redacted: true,
        })
      ).status
    ).toBe(200);
    const final = await app.request(path, { headers: { Cookie: s.ownerCookie } }, env);
    expect(await final.json()).toMatchObject({
      runs: [
        {
          status: 'passed',
          output: 'read <[REDACTED]>',
          redacted: true,
          patternRedacted: false,
          truncated: false,
        },
      ],
    });
    await env.DATABASE.prepare("UPDATE workspaces SET status = 'stopped' WHERE id = ?")
      .bind(s.workspaceId)
      .run();
    expect(
      (
        await callback('authorize', {
          agentSessionId: s.agentSessionId,
          revisionId,
          commitSha: SHA,
        })
      ).status
    ).toBe(410);
  });
});
