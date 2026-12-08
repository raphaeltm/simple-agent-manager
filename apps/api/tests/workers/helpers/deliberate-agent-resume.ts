import { env } from 'cloudflare:test';
import { Hono } from 'hono';
import { expect, vi } from 'vitest';

import { VmAgentContainer } from '../../../src/durable-objects/vm-agent-container';
import type {
  RuntimeRecoveryContext,
  RuntimeRecoveryTarget,
} from '../../../src/durable-objects/vm-agent-container-recovery';
import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import { seedInstallation, seedNode, seedProject, seedUser, seedWorkspace } from './seed-d1';
export const bindings = env as unknown as Env;

export function ownerRouteApp(userId: string, sessionId = 'test-auth') {
  const app = new Hono<{ Bindings: Env }>();
  app.onError(handleAppError);
  app.use('*', async (c, next) => {
    c.set('auth', {
      user: {
        id: userId,
        email: 'owner@example.test',
        name: 'Owner',
        avatarUrl: null,
        role: 'user',
        status: 'active',
      },
      session: {
        id: sessionId,
        token: 'test-token',
        expiresAt: new Date(Date.now() + 3600000),
        agentSignIn: false,
        hardExpiresAt: null,
      },
    });
    c.set('signupApprovalRequired', false);
    await next();
  });
  return app;
}

export async function seed(status: 'stopped' | 'suspended' = 'stopped') {
  const p = `deliberate-${crypto.randomUUID()}`;
  const target: RuntimeRecoveryTarget = {
    userId: `${p}-u`,
    projectId: `${p}-p`,
    nodeId: `${p}-n`,
    workspaceId: `${p}-w`,
    chatSessionId: `${p}-c`,
    agentSessionId: `${p}-a`,
    runtimeIncarnationId: `${p}-i`,
  };
  const context: RuntimeRecoveryContext = {
    ...target,
    agentType: 'codex',
    runtimeContract: null,
    workspaceCallbackGeneration: `${p}-wg`,
    nodeCallbackGeneration: `${p}-ng`,
  };
  await seedUser(target.userId);
  await seedInstallation(`${p}-installation`, target.userId);
  await seedProject(target.projectId, target.userId, `${p}-installation`);
  await seedNode(target.nodeId, target.userId, { status: 'running' });
  await env.DATABASE.prepare(
    "UPDATE nodes SET runtime='cf-container', runtime_incarnation_id=?, callback_generation=? WHERE id=?"
  )
    .bind(target.runtimeIncarnationId, context.nodeCallbackGeneration, target.nodeId)
    .run();
  await seedWorkspace(target.workspaceId, target.nodeId, target.userId, {
    projectId: target.projectId,
    chatSessionId: target.chatSessionId,
    status: 'running',
  });
  await env.DATABASE.prepare('UPDATE workspaces SET callback_generation=? WHERE id=?')
    .bind(context.workspaceCallbackGeneration, target.workspaceId)
    .run();
  await env.DATABASE.prepare(
    `INSERT INTO agent_sessions (id,workspace_id,user_id,status,agent_type,stopped_at,suspended_at,error_message,created_at,updated_at)
    VALUES (?,?,?,?,'codex',?,?,'old error','2026-12-01T00:00:00Z','2026-12-08T00:00:00Z')`
  )
    .bind(
      target.agentSessionId,
      target.workspaceId,
      target.userId,
      status,
      status === 'stopped' ? '2026-12-08T00:00:00Z' : null,
      status === 'suspended' ? '2026-12-08T00:00:00Z' : null
    )
    .run();
  await env.DATABASE.prepare(
    `INSERT INTO session_snapshots (id,project_id,workspace_id,node_id,user_id,chat_session_id,runtime,status,degradation,manifest_r2_key,expires_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,'cf-container','available','none','manifest','2099-01-01T00:00:00Z','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')`
  )
    .bind(
      `${p}-snapshot`,
      target.projectId,
      target.workspaceId,
      target.nodeId,
      target.userId,
      target.chatSessionId
    )
    .run();
  return { target, context };
}
export const agent = (t: RuntimeRecoveryTarget) =>
  env.DATABASE.prepare('SELECT * FROM agent_sessions WHERE id=?').bind(t.agentSessionId).first();
// Invoke the production method without the platform Container constructor, since
// workerd's test pool does not supply a container service. D1 and lifecycle locking
// remain real; only TCP responses and persisted DO storage are supplied here.
export async function callLiveResume(
  fixture: Awaited<ReturnType<typeof seed>>,
  beforeReply?: (remote: { activeAttemptId: string | null }) => Promise<void>,
  accepted = true,
  probe?: () => Promise<Response>
) {
  const { target } = fixture;
  const requests: Request[] = [];
  const remote = { activeAttemptId: null as string | null };
  const fetch = vi.fn(async (_url: string, request: Request) => {
    requests.push(request);
    expect(request.headers.get('Authorization')).toMatch(/^Bearer /);
    expect(request.headers.get('X-SAM-Workspace-Id')).toBe(target.workspaceId);
    if (request.method === 'GET' && probe) return probe();
    if (request.method === 'GET')
      return Response.json({
        sessions: [
          { id: target.agentSessionId, workspaceId: target.workspaceId, status: 'stopped' },
        ],
      });
    const body = (await request.json()) as { restoreAgent?: boolean; resumeAttemptId: string };
    if (new URL(request.url).pathname.endsWith('/stop')) {
      const stopped = remote.activeAttemptId === body.resumeAttemptId;
      if (stopped) remote.activeAttemptId = null;
      return Response.json({ stopped });
    }
    expect(new URL(request.url).pathname).toBe(
      `/workspaces/${target.workspaceId}/agent-sessions/${target.agentSessionId}/resume`
    );
    expect(body).toEqual({ restoreAgent: true, resumeAttemptId: expect.any(String) });
    if (accepted) remote.activeAttemptId = body.resumeAttemptId;
    await beforeReply?.(remote);
    return accepted
      ? Response.json({
          id: target.agentSessionId,
          workspaceId: target.workspaceId,
          status: 'running',
        })
      : Response.json({ error: 'restore failed' }, { status: 409 });
  });
  const { fake, values, resume } = liveResumeContainer(target, fetch);
  const result = await resume();
  expect(fake.beginUnexpectedRecovery).not.toHaveBeenCalled();
  expect(fake.ensureAwake).not.toHaveBeenCalled();
  expect(values.get('lifecycleStatus')).toBe('running');
  return { result, requests, remote };
}

export function liveResumeContainer(
  target: RuntimeRecoveryTarget,
  fetch: (url: string, request: Request) => Promise<Response>
) {
  const values = new Map<string, unknown>([
    ['lifecycleStatus', 'running'],
    [
      'launchConfig',
      {
        nodeId: target.nodeId,
        workspaceId: target.workspaceId,
        projectId: target.projectId,
        vmAgentPort: 8080,
      },
    ],
  ]);
  // The private lock is called with the same promise-chain field as production.
  const prototype = VmAgentContainer.prototype as unknown as {
    withLifecycleLock(this: unknown, fn: () => Promise<unknown>): Promise<unknown>;
    resumeRuntime(this: unknown, id: string): Promise<{ ok: boolean; status: string }>;
  };
  const fake = {
    env: bindings,
    lifecycleChain: Promise.resolve(),
    ctx: {
      storage: { get: (key: string) => Promise.resolve(values.get(key)) },
      container: { running: true, getTcpPort: () => ({ fetch }) },
    },
    withLifecycleLock: prototype.withLifecycleLock,
    beginUnexpectedRecovery: vi.fn(() =>
      Promise.reject(new Error('deliberate Stop entered crash recovery'))
    ),
    ensureAwake: vi.fn(() => Promise.reject(new Error('deliberate Stop restarted the container'))),
  };
  return { fake, values, resume: () => prototype.resumeRuntime.call(fake, target.agentSessionId) };
}
