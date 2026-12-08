import { resolveDurableExecutionConfig } from '@simple-agent-manager/project-data/internal/do/durable-execution-config';
import { claimDuePromptDeliveries } from '@simple-agent-manager/project-data/internal/do/prompt-delivery';
import { runPromptDeliveryClaim } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-runner';
import { env, runInDurableObject } from 'cloudflare:test';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { VmAgentContainer } from '../../src/durable-objects/vm-agent-container';
import {
  loadLiveAgentResumeAuthority,
  persistLiveAgentResumed,
} from '../../src/durable-objects/vm-agent-container-agent-resume';
import type { Env } from '../../src/env';
import { handleAppError } from '../../src/middleware/app-error-handler';
import { registerChatPromptRoute } from '../../src/routes/chat-prompt-route';
import { registerChatSessionControlRoutes } from '../../src/routes/chat-session-controls';
import { persistAgentCredentialAttribution } from '../../src/routes/workspaces/agent-credential-attribution';
import { agentSessionSuspendResumeRoutes } from '../../src/routes/workspaces/agent-session-suspend-resume';
import { agentSessionRoutes } from '../../src/routes/workspaces/agent-sessions';
import * as projectData from '../../src/services/project-data';
import { DefaultVmPromptDeliveryAdapter } from '../../src/services/vm-prompt-delivery-adapter';
import {
  acceptedPromptResponse,
  versionedPromptCapabilities,
} from '../helpers/vm-prompt-delivery-fixtures';
import { projectStub } from './helpers/agent-message-channels';
import { agent, bindings, callLiveResume, seed } from './helpers/deliberate-agent-resume';

const refusals = [
  ['workspace stopped', "UPDATE workspaces SET status='stopped' WHERE id=?", 'workspaceId'],
  ['workspace sleeping', "UPDATE workspaces SET status='sleeping' WHERE id=?", 'workspaceId'],
  [
    'deletion proven',
    "UPDATE workspaces SET runtime_deletion_confirmed_at='2026-12-08T01:00:00Z' WHERE id=?",
    'workspaceId',
  ],
  [
    'workspace generation',
    "UPDATE workspaces SET callback_generation='successor' WHERE id=?",
    'workspaceId',
  ],
  [
    'chat rebound',
    "UPDATE workspaces SET chat_session_id=chat_session_id || '-successor' WHERE id=?",
    'workspaceId',
  ],
  ['project detached', 'UPDATE workspaces SET project_id=NULL WHERE id=?', 'workspaceId'],
  ['node detached', 'UPDATE workspaces SET node_id=NULL WHERE id=?', 'workspaceId'],
  ['node stopped', "UPDATE nodes SET status='stopped' WHERE id=?", 'nodeId'],
  ['node generation', "UPDATE nodes SET callback_generation='successor' WHERE id=?", 'nodeId'],
  [
    'incarnation replaced',
    "UPDATE nodes SET runtime_incarnation_id='successor' WHERE id=?",
    'nodeId',
  ],
  ['runtime changed', "UPDATE nodes SET runtime='vm' WHERE id=?", 'nodeId'],
  [
    'sleep claimed',
    "UPDATE session_snapshots SET sleep_claim_id='owner' WHERE workspace_id=?",
    'workspaceId',
  ],
  [
    'snapshot asleep',
    "UPDATE session_snapshots SET sleeping_at='2026-12-08T01:00:00Z' WHERE workspace_id=?",
    'workspaceId',
  ],
  [
    'sleep preparing',
    "UPDATE session_snapshots SET sleep_status='preparing' WHERE workspace_id=?",
    'workspaceId',
  ],
  [
    'sleep stopping',
    "UPDATE session_snapshots SET sleep_status='stopping' WHERE workspace_id=?",
    'workspaceId',
  ],
  [
    'snapshot waking',
    "UPDATE session_snapshots SET recovery_status='waking' WHERE workspace_id=?",
    'workspaceId',
  ],
] as const;

describe('live Instant agent resume authority with real D1', () => {
  it.each(['stopped', 'suspended'] as const)(
    'resumes its own %s agent once without rotating credentials',
    async (status) => {
      const { target, context } = await seed(status);
      const authority = await loadLiveAgentResumeAuthority(bindings, target, context);
      expect(authority).toMatchObject({
        status,
        stopped_at: status === 'stopped' ? '2026-12-08T00:00:00Z' : null,
        suspended_at: status === 'suspended' ? '2026-12-08T00:00:00Z' : null,
      });
      expect(await persistLiveAgentResumed(bindings, target, context, authority!)).toBe(true);
      expect(await agent(target)).toMatchObject({
        status: 'running',
        stopped_at: null,
        suspended_at: null,
        error_message: null,
      });
      expect(
        await env.DATABASE.prepare('SELECT callback_generation FROM workspaces WHERE id=?')
          .bind(target.workspaceId)
          .first()
      ).toEqual({ callback_generation: context.workspaceCallbackGeneration });
      expect(await persistLiveAgentResumed(bindings, target, context, authority!)).toBe(false);
    }
  );
  for (const phase of ['before effect', 'final CAS'] as const) {
    it.each(refusals)(`${phase} refuses %s`, async (_name, sql, key) => {
      const { target, context } = await seed();
      const authority = await loadLiveAgentResumeAuthority(bindings, target, context);
      expect(authority).not.toBeNull();
      await env.DATABASE.prepare(sql).bind(target[key]).run();
      const before = await agent(target);
      if (phase === 'before effect')
        expect(await loadLiveAgentResumeAuthority(bindings, target, context)).toBeNull();
      else expect(await persistLiveAgentResumed(bindings, target, context, authority!)).toBe(false);
      expect(await agent(target)).toEqual(before);
    });
  }
  it.each(['status', 'stopped_at', 'suspended_at'] as const)(
    'final CAS refuses changed agent %s',
    async (column) => {
      const { target, context } = await seed();
      const authority = await loadLiveAgentResumeAuthority(bindings, target, context);
      expect(authority).not.toBeNull();
      await env.DATABASE.prepare(`UPDATE agent_sessions SET ${column}=? WHERE id=?`)
        .bind(column === 'status' ? 'suspended' : '2026-12-08T00:00:01Z', target.agentSessionId)
        .run();
      const before = await agent(target);
      expect(await persistLiveAgentResumed(bindings, target, context, authority!)).toBe(false);
      expect(await agent(target)).toEqual(before);
    }
  );
  it.each(['nodes', 'workspaces'] as const)(
    'refuses reassigned %s ownership before effect and at final CAS',
    async (table) => {
      const a = await seed();
      const b = await seed();
      const authority = await loadLiveAgentResumeAuthority(bindings, a.target, a.context);
      expect(authority).not.toBeNull();
      await env.DATABASE.prepare(`UPDATE ${table} SET user_id=? WHERE id=?`)
        .bind(b.target.userId, table === 'nodes' ? a.target.nodeId : a.target.workspaceId)
        .run();
      const before = await agent(a.target);
      expect(await loadLiveAgentResumeAuthority(bindings, a.target, a.context)).toBeNull();
      expect(await persistLiveAgentResumed(bindings, a.target, a.context, authority!)).toBe(false);
      expect(await agent(a.target)).toEqual(before);
      const owner = await loadLiveAgentResumeAuthority(bindings, b.target, b.context);
      expect(owner).not.toBeNull();
      expect(await persistLiveAgentResumed(bindings, b.target, b.context, owner!)).toBe(true);
    }
  );

  it('refuses another user agent and preserves its owner control', async () => {
    const a = await seed(),
      b = await seed();
    const forged = { ...a.target, agentSessionId: b.target.agentSessionId };
    const before = await agent(b.target);
    expect(await loadLiveAgentResumeAuthority(bindings, forged, a.context)).toBeNull();
    const authority = await loadLiveAgentResumeAuthority(bindings, b.target, b.context);
    expect(authority).not.toBeNull();
    expect(await persistLiveAgentResumed(bindings, forged, a.context, authority!)).toBe(false);
    expect(await agent(b.target)).toEqual(before);
    expect(await persistLiveAgentResumed(bindings, b.target, b.context, authority!)).toBe(true);
  });
});

describe('real VmAgentContainer resume with a live physical container', () => {
  it('resumes the exact deliberately stopped agent using existing TCP runtime and real D1', async () => {
    const fixture = await seed();
    const { result, requests } = await callLiveResume(fixture);
    expect(result).toMatchObject({ ok: true, status: 'running' });
    expect(requests.map((r) => r.method)).toEqual(['GET', 'POST']);
    expect(await agent(fixture.target)).toMatchObject({ status: 'running' });
  });
  it('does not publish running after a failed external agent restore', async () => {
    const fixture = await seed();
    const { result, requests } = await callLiveResume(fixture, undefined, false);
    expect(result).toMatchObject({ ok: false, status: 'degraded' });
    expect(requests).toHaveLength(2);
    expect(await agent(fixture.target)).toMatchObject({ status: 'stopped' });
  });
  it('does not overwrite a successor incarnation that wins during the external handshake', async () => {
    const fixture = await seed();
    const { result, requests, remote } = await callLiveResume(fixture, async () => {
      await env.DATABASE.prepare("UPDATE nodes SET runtime_incarnation_id='successor' WHERE id=?")
        .bind(fixture.target.nodeId)
        .run();
    });
    expect(result.ok).toBe(false);
    expect(requests).toHaveLength(3);
    expect(remote.activeAttemptId).toBeNull();
    expect(await agent(fixture.target)).toMatchObject({ status: 'stopped' });
    expect(
      await env.DATABASE.prepare('SELECT runtime_incarnation_id FROM nodes WHERE id=?')
        .bind(fixture.target.nodeId)
        .first()
    ).toEqual({ runtime_incarnation_id: 'successor' });
  });
  it('keeps credential-attribution writes made during the real restore handshake', async () => {
    const fixture = await seed();
    const { target, context } = fixture;
    const { result } = await callLiveResume(fixture, async () => {
      const attributed = await persistAgentCredentialAttribution(
        bindings,
        {
          workspaceId: target.workspaceId,
          userId: target.userId,
          projectId: target.projectId,
          chatSessionId: target.chatSessionId,
          status: 'running',
          nodeId: target.nodeId,
          nodeStatus: 'running',
          callbackGeneration: context.workspaceCallbackGeneration,
        },
        {
          workspaceId: target.workspaceId,
          agentSessionId: target.agentSessionId,
          agentType: 'codex',
          attribution: {
            credentialSource: 'platform',
            credentialScope: 'platform',
            credentialReference: 'platform-test',
          },
        }
      );
      expect(attributed?.credentialGeneration).toBe(1);
    });
    expect(result.ok).toBe(true);
    expect(
      await env.DATABASE.prepare(
        'SELECT status, agent_credential_generation, agent_credential_reference FROM agent_sessions WHERE id=?'
      )
        .bind(target.agentSessionId)
        .first()
    ).toEqual({
      status: 'running',
      agent_credential_generation: 1,
      agent_credential_reference: 'platform-test',
    });
  });
  it('compensates only the acknowledged attempt when a successor host wins', async () => {
    const fixture = await seed();
    const { result, requests, remote } = await callLiveResume(fixture, async (host) => {
      await env.DATABASE.prepare("UPDATE nodes SET runtime_incarnation_id='successor' WHERE id=?")
        .bind(fixture.target.nodeId)
        .run();
      host.activeAttemptId = 'successor-host';
    });
    expect(result.ok).toBe(false);
    expect(requests).toHaveLength(3);
    expect(remote.activeAttemptId).toBe('successor-host');
  });
  it('refuses before TCP resume when a sleep claim already owns the snapshot', async () => {
    const fixture = await seed();
    await env.DATABASE.prepare(
      "UPDATE session_snapshots SET sleep_claim_id='sleep-owner' WHERE workspace_id=?"
    )
      .bind(fixture.target.workspaceId)
      .run();
    const { result, requests } = await callLiveResume(fixture);
    expect(result.ok).toBe(false);
    expect(requests.map((r) => r.method)).toEqual(['GET']);
    expect(await agent(fixture.target)).toMatchObject({ status: 'stopped' });
  });
});

describe('workspace Stop then resume production routes', () => {
  it.each(['workspace', 'project-chat'] as const)(
    'resumes through %s then delivers one versioned follow-up without a viewer',
    async (surface) => {
      const fixture = await seed();
      const { target } = fixture;
      await projectData.createSession(
        bindings,
        target.projectId,
        target.workspaceId,
        'Deliberate Stop',
        null,
        target.userId,
        target.chatSessionId
      );
      await env.DATABASE.prepare(
        "UPDATE agent_sessions SET status='running',stopped_at=NULL,error_message=NULL WHERE id=?"
      )
        .bind(target.agentSessionId)
        .run();
      const stopRequests: Request[] = [];
      const resumeCalls: string[] = [];
      const promptRequests: Array<{ path: string; body: unknown }> = [];
      const stub = {
        proxyHttp: async (request: Request) => {
          const path = new URL(request.url).pathname;
          if (path.endsWith('/agent-capabilities'))
            return Response.json(versionedPromptCapabilities('same-runtime'));
          if (path.endsWith('/prompt')) {
            const body = (await request.json()) as { deliveryId: string };
            promptRequests.push({ path, body });
            return Response.json(
              acceptedPromptResponse(
                target.agentSessionId,
                body.deliveryId,
                'same-runtime',
                Date.now()
              )
            );
          }
          stopRequests.push(request);
          expect(path).toBe(
            `/workspaces/${target.workspaceId}/agent-sessions/${target.agentSessionId}/stop`
          );
          expect(request.method).toBe('POST');
          return Response.json({ status: 'stopped' });
        },
        markActiveWorkEnded: async () => undefined,
        markActiveWorkStarted: async () => undefined,
        resumeRuntime: async (id: string) => {
          resumeCalls.push(id);
          const { result } = await callLiveResume(fixture);
          return result;
        },
      };
      // The fake is the DO RPC boundary; its resume operation invokes the real
      // production prototype with real D1 and only TCP/platform storage supplied.
      const testEnv = {
        ...bindings,
        CF_CONTAINER_ENABLED: 'true',
        DURABLE_PROMPT_DELIVERY_ENABLED: 'true',
        VM_AGENT_CONTAINER: { idFromName: () => target.nodeId, get: () => stub },
      } as unknown as Env;
      const app = new Hono<{ Bindings: Env }>();
      app.onError(handleAppError);
      app.use('*', async (c, next) => {
        c.set('auth', {
          user: {
            id: target.userId,
            email: 'owner@example.test',
            name: 'Owner',
            avatarUrl: null,
            role: 'user',
            status: 'active',
          },
          session: {
            id: 'test-auth',
            token: 'test-token',
            expiresAt: new Date(Date.now() + 3600000),
            agentSignIn: false,
            hardExpiresAt: null,
          },
        });
        c.set('signupApprovalRequired', false);
        await next();
      });
      app.route('/api/workspaces', agentSessionRoutes);
      app.route('/api/workspaces', agentSessionSuspendResumeRoutes);
      const chat = new Hono<{ Bindings: Env }>();
      registerChatSessionControlRoutes(chat);
      registerChatPromptRoute(chat);
      app.route('/api/projects/:projectId/sessions', chat);
      const path = `/api/workspaces/${target.workspaceId}/agent-sessions/${target.agentSessionId}`;
      const stopped = await app.request(`${path}/stop`, { method: 'POST' }, testEnv);
      expect(stopped.status).toBe(200);
      expect(await stopped.json()).toMatchObject({ status: 'stopped' });
      expect(stopRequests).toHaveLength(1);
      expect(await agent(target)).toMatchObject({ status: 'stopped' });
      const resumePath =
        surface === 'workspace'
          ? `${path}/resume`
          : `/api/projects/${target.projectId}/sessions/${target.chatSessionId}/agent-sessions/${target.agentSessionId}/resume`;
      const resumed = await app.request(resumePath, { method: 'POST' }, testEnv);
      expect(resumed.status).toBe(200);
      expect(await resumed.json()).toMatchObject({ id: target.agentSessionId, status: 'running' });
      expect(resumeCalls).toEqual([target.agentSessionId]);
      expect(await agent(target)).toMatchObject({ status: 'running', stopped_at: null });
      const queued = await app.request(
        `/api/projects/${target.projectId}/sessions/${target.chatSessionId}/prompt`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'Continue the same work exactly once.' }),
        },
        testEnv
      );
      expect(queued.status).toBe(202);
      const admission = (await queued.json()) as { deliveryId: string };
      expect(admission.deliveryId).toBeTruthy();
      const config = resolveDurableExecutionConfig(testEnv);
      const dataStub = projectStub(target.projectId);
      const attempt = async () =>
        runInDurableObject(dataStub, async (_instance, state) => {
          const [claim] = claimDuePromptDeliveries(state.storage.sql, config, Date.now() + 1000);
          if (!claim) return null;
          return runPromptDeliveryClaim(
            state.storage.sql,
            testEnv,
            config,
            claim,
            new DefaultVmPromptDeliveryAdapter(testEnv),
            {
              projectId: target.projectId,
              recalculateAlarm: async () => undefined,
              broadcastEvent: () => undefined,
              armIdleCleanup: () => undefined,
              nudgeDeliveries: () => 0,
              scheduleSummarySync: () => undefined,
            }
          );
        });
      await attempt();
      expect(promptRequests).toEqual([
        {
          path: `/workspaces/${target.workspaceId}/agent-sessions/${target.agentSessionId}/prompt`,
          body: expect.objectContaining({
            protocolVersion: 1,
            deliveryId: admission.deliveryId,
            prompt: 'Continue the same work exactly once.',
          }),
        },
      ]);
      await attempt();
      expect(promptRequests).toHaveLength(1);
    }
  );
});

describe('overlapping deliberate resumes on one container DO', () => {
  it('restores once and lets the queued caller observe the same ready agent', async () => {
    const { target, context } = await seed();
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
    let remoteStatus: 'stopped' | 'running' = 'stopped';
    let probes = 0;
    const posts: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const restoreEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let secondObserved!: () => void;
    const secondProbe = new Promise<void>((resolve) => {
      secondObserved = resolve;
    });
    const fetch = async (_url: string, request: Request) => {
      expect(request.headers.get('X-SAM-Workspace-Id')).toBe(target.workspaceId);
      if (request.method === 'GET') {
        probes++;
        // Capture at the real remote read. The second caller sees stopped while
        // the first restoration is in flight, then waits for the same mutex.
        const status = remoteStatus;
        if (probes === 2) secondObserved();
        return Response.json({
          sessions: [
            {
              id: target.agentSessionId,
              workspaceId: target.workspaceId,
              status,
              ...(status === 'running' ? { hostStatus: 'ready' } : {}),
            },
          ],
        });
      }
      expect(new URL(request.url).pathname).toBe(
        `/workspaces/${target.workspaceId}/agent-sessions/${target.agentSessionId}/resume`
      );
      expect(await request.json()).toEqual({
        restoreAgent: true,
        resumeAttemptId: expect.any(String),
      });
      posts.push(target.agentSessionId);
      entered();
      await blocked;
      remoteStatus = 'running';
      return Response.json({
        id: target.agentSessionId,
        workspaceId: target.workspaceId,
        status: 'running',
      });
    };
    // Same physical Container boundary and same production promise-chain mutex
    // for both requests; the remote state changes only after the actual POST.
    const prototype = VmAgentContainer.prototype as unknown as {
      withLifecycleLock(this: unknown, operation: () => Promise<unknown>): Promise<unknown>;
      resumeRuntime(this: unknown, id: string): Promise<{ ok: boolean; status: string }>;
    };
    const fake = {
      env: bindings,
      lifecycleChain: Promise.resolve(),
      ctx: {
        storage: { get: async (key: string) => values.get(key) },
        container: { running: true, getTcpPort: () => ({ fetch }) },
      },
      withLifecycleLock: prototype.withLifecycleLock,
      beginUnexpectedRecovery: vi.fn(async () => {
        throw new Error('overlap entered crash recovery');
      }),
      ensureAwake: vi.fn(async () => {
        throw new Error('overlap restarted compute');
      }),
    };
    const first = prototype.resumeRuntime.call(fake, target.agentSessionId);
    await restoreEntered;
    const second = prototype.resumeRuntime.call(fake, target.agentSessionId);
    await Promise.race([secondProbe, new Promise<void>((resolve) => setTimeout(resolve, 100))]);
    release();
    const results = await Promise.all([first, second]);
    expect(results).toEqual([
      { ok: true, status: 'running' },
      { ok: true, status: 'running' },
    ]);
    expect(posts).toEqual([target.agentSessionId]);
    expect(await agent(target)).toMatchObject({
      id: target.agentSessionId,
      workspace_id: target.workspaceId,
      status: 'running',
    });
    expect(
      await env.DATABASE.prepare(
        'SELECT runtime_incarnation_id,callback_generation FROM nodes WHERE id=?'
      )
        .bind(target.nodeId)
        .first()
    ).toEqual({
      runtime_incarnation_id: target.runtimeIncarnationId,
      callback_generation: context.nodeCallbackGeneration,
    });
    expect(
      await env.DATABASE.prepare(
        'SELECT callback_generation,chat_session_id FROM workspaces WHERE id=?'
      )
        .bind(target.workspaceId)
        .first()
    ).toEqual({
      callback_generation: context.workspaceCallbackGeneration,
      chat_session_id: target.chatSessionId,
    });
    expect(fake.beginUnexpectedRecovery).not.toHaveBeenCalled();
    expect(fake.ensureAwake).not.toHaveBeenCalled();
  });
});

describe('live probe cannot revoke a later deliberate Stop', () => {
  it('accepts an unchanged live agent observation without restoring again', async () => {
    const fixture = await seed();
    const { target } = fixture;
    await env.DATABASE.prepare(
      "UPDATE agent_sessions SET status='running',stopped_at=NULL,error_message=NULL WHERE id=?"
    )
      .bind(target.agentSessionId)
      .run();
    const { result, requests } = await callLiveResume(fixture, undefined, true, async () =>
      Response.json({
        sessions: [
          {
            id: target.agentSessionId,
            workspaceId: target.workspaceId,
            status: 'running',
            hostStatus: 'ready',
          },
        ],
      })
    );
    expect(result).toMatchObject({ ok: true, status: 'running' });
    expect(requests.map((request) => request.method)).toEqual(['GET']);
    expect(await agent(target)).toMatchObject({ status: 'running' });
  });

  it('keeps the real Stop route result when a previously live remote probe arrives late', async () => {
    const fixture = await seed();
    const { target } = fixture;
    await env.DATABASE.prepare(
      "UPDATE agent_sessions SET status='running',stopped_at=NULL,error_message=NULL WHERE id=?"
    )
      .bind(target.agentSessionId)
      .run();
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const observed = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const resuming = callLiveResume(fixture, undefined, true, async () => {
      // Capture the remote response first; Stop lands before this old evidence
      // returns to the DO. No restore POST or crash recovery is justified.
      const response = Response.json({
        sessions: [
          {
            id: target.agentSessionId,
            workspaceId: target.workspaceId,
            status: 'running',
            hostStatus: 'ready',
          },
        ],
      });
      entered();
      await barrier;
      return response;
    });
    await observed;
    const stops: Request[] = [];
    const testEnv = {
      ...bindings,
      CF_CONTAINER_ENABLED: 'true',
      VM_AGENT_CONTAINER: {
        idFromName: () => target.nodeId,
        get: () => ({
          proxyHttp: async (request: Request) => {
            stops.push(request);
            return Response.json({ status: 'stopped' });
          },
          markActiveWorkEnded: async () => undefined,
        }),
      },
    } as unknown as Env;
    const app = new Hono<{ Bindings: Env }>();
    app.onError(handleAppError);
    app.use('*', async (c, next) => {
      c.set('auth', {
        user: {
          id: target.userId,
          email: 'owner@example.test',
          name: 'Owner',
          avatarUrl: null,
          role: 'user',
          status: 'active',
        },
        session: {
          id: 'test-auth',
          token: 'test-token',
          expiresAt: new Date(Date.now() + 3600000),
          agentSignIn: false,
          hardExpiresAt: null,
        },
      });
      c.set('signupApprovalRequired', false);
      await next();
    });
    app.route('/api/workspaces', agentSessionRoutes);
    const stopped = await app.request(
      `/api/workspaces/${target.workspaceId}/agent-sessions/${target.agentSessionId}/stop`,
      { method: 'POST' },
      testEnv
    );
    expect(stopped.status).toBe(200);
    expect(stops).toHaveLength(1);
    expect(await agent(target)).toMatchObject({ status: 'stopped' });
    release();
    const { result, requests } = await resuming;
    expect(result.ok).toBe(false);
    expect(requests.map((request) => request.method)).toEqual(['GET']);
    expect(await agent(target)).toMatchObject({ status: 'stopped' });
  });
});
