import { env } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { describe, expect, it } from 'vitest';

import * as schema from '../../src/db/schema';
import {
  liveAgentResumeCommitFence,
  loadLiveAgentResumeAuthority,
} from '../../src/durable-objects/vm-agent-container-agent-resume';
import { persistRuntimeRecovered } from '../../src/durable-objects/vm-agent-container-recovery';
import { startSamAwareAgentSession } from '../../src/services/agent-session-bootstrap';
import { queueInstantStartupFailureSleep } from '../../src/services/instant-startup-preservation';
import { agent, bindings, callLiveResume, seed } from './helpers/deliberate-agent-resume';
import { seedTask } from './helpers/seed-d1';

type Fixture = Awaited<ReturnType<typeof seed>>;

// Exercise the real bootstrap catch writer; the phase boundary only supplies
// the failure. An error mirror alone cannot prove the physical host died.
async function bootstrapErrorFixture(mirror: 'running' | 'recovery' = 'running') {
  const fixture = await seed();
  const { target } = fixture;
  await expect(
    startSamAwareAgentSession(drizzle(env.DATABASE, { schema }), bindings, {
      ...target,
      label: null,
      agentType: 'codex',
      visibleInitialPrompt: 'Existing conversation',
      promptKind: 'conversation',
      existingMcpToken: 'test-existing-token',
      actor: { type: 'user', id: target.userId, reasonPrefix: 'test' },
      runPhase: async (name, fn) => {
        const result = await fn();
        if (name === 'create_agent_session_row') throw new Error('bootstrap completion failed');
        return result;
      },
    })
  ).rejects.toThrow('bootstrap completion failed');
  expect(await agent(target)).toMatchObject({
    status: 'error',
    error_message: 'bootstrap completion failed',
  });
  await env.DATABASE.batch([
    env.DATABASE.prepare('UPDATE nodes SET status=? WHERE id=?').bind(mirror, target.nodeId),
    env.DATABASE.prepare('UPDATE workspaces SET status=? WHERE id=?').bind(
      mirror,
      target.workspaceId
    ),
  ]);
  return fixture;
}

function readyResponse(fixture: Fixture, hostStatus = 'ready') {
  return Response.json({
    sessions: [
      {
        id: fixture.target.agentSessionId,
        workspaceId: fixture.target.workspaceId,
        status: 'running',
        hostStatus,
      },
    ],
  });
}

async function rows(fixture: Fixture) {
  return Promise.all([
    env.DATABASE.prepare('SELECT * FROM nodes WHERE id=?').bind(fixture.target.nodeId).first(),
    env.DATABASE.prepare('SELECT * FROM workspaces WHERE id=?')
      .bind(fixture.target.workspaceId)
      .first(),
    agent(fixture.target),
  ]);
}

const races = [
  [
    'newer Stop',
    "UPDATE agent_sessions SET status='stopped',stopped_at='2099-01-01T00:00:00Z' WHERE id=?",
    'agentSessionId',
  ],
  [
    'sleep owner',
    "UPDATE session_snapshots SET sleep_claim_id='new-owner' WHERE workspace_id=?",
    'workspaceId',
  ],
  [
    'callback generation',
    "UPDATE workspaces SET callback_generation='new-generation' WHERE id=?",
    'workspaceId',
  ],
] as const;

describe('live runtime reconciles bootstrap error mirrors without restarting the agent', () => {
  it('retains canonical startup preservation before and after the error observation', async () => {
    const fixture = await bootstrapErrorFixture();
    const { target } = fixture;
    const observed = await loadLiveAgentResumeAuthority(bindings, target, fixture.context);
    expect(observed).toMatchObject({ status: 'error' });
    const taskId = `${target.agentSessionId}-task`;
    await seedTask(taskId, target.projectId, target.userId, {
      status: 'failed',
      workspaceId: target.workspaceId,
      chatSessionId: target.chatSessionId,
    });
    await env.DATABASE.prepare(
      'UPDATE session_snapshots SET agent_session_id=? WHERE workspace_id=?'
    )
      .bind(target.agentSessionId, target.workspaceId)
      .run();
    const workspace = await drizzle(env.DATABASE, { schema })
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, target.workspaceId))
      .get();
    expect(workspace).toBeDefined();
    expect(
      await queueInstantStartupFailureSleep(
        bindings,
        {
          id: taskId,
          projectId: target.projectId,
          chatSessionId: target.chatSessionId,
        },
        workspace!,
        target.agentSessionId
      )
    ).toBe(true);
    const before = await rows(fixture);
    const { result, requests } = await callLiveResume(fixture, undefined, true, async () =>
      readyResponse(fixture)
    );
    expect(result.ok).toBe(false);
    expect(requests.map((request) => request.method)).toEqual(['GET']);
    expect(
      await persistRuntimeRecovered(
        bindings,
        target,
        'none',
        liveAgentResumeCommitFence(target, fixture.context, observed!)
      )
    ).toBe(false);
    expect(await rows(fixture)).toEqual(before);
  });

  it.each(['idle', 'starting'])(
    'does not clear the bootstrap error for an unusable %s host',
    async (hostStatus) => {
      const fixture = await bootstrapErrorFixture();
      const before = await rows(fixture);
      const { result, requests } = await callLiveResume(fixture, undefined, true, async () =>
        readyResponse(fixture, hostStatus)
      );
      expect(result.ok).toBe(false);
      expect(requests.map((request) => request.method)).toEqual(['GET']);
      expect(await rows(fixture)).toEqual(before);
    }
  );

  it('accepts a usable prompting host without posting another prompt', async () => {
    const fixture = await bootstrapErrorFixture();
    const { result, requests } = await callLiveResume(fixture, undefined, true, async () =>
      readyResponse(fixture, 'prompting')
    );
    expect(result).toMatchObject({ ok: true, status: 'running' });
    expect(requests.map((request) => request.method)).toEqual(['GET']);
    expect(await agent(fixture.target)).toMatchObject({ status: 'running', error_message: null });
  });
  it.each(['running', 'recovery'] as const)(
    'heals an error agent with %s runtime mirrors after a ready GET',
    async (mirror) => {
      const fixture = await bootstrapErrorFixture(mirror);
      const { result, requests } = await callLiveResume(fixture, undefined, true, async () =>
        readyResponse(fixture)
      );
      expect(result).toMatchObject({ ok: true, status: 'running' });
      expect(requests.map((request) => request.method)).toEqual(['GET']);
      const [node, workspace, session] = await rows(fixture);
      expect(node).toMatchObject({
        status: 'running',
        runtime_incarnation_id: fixture.target.runtimeIncarnationId,
      });
      expect(workspace).toMatchObject({
        status: 'running',
        callback_generation: fixture.context.workspaceCallbackGeneration,
      });
      expect(session).toMatchObject({
        status: 'running',
        error_message: null,
        stopped_at: null,
        suspended_at: null,
      });
    }
  );

  it('does not turn an error mirror into authority to POST an inactive-agent restore', async () => {
    const fixture = await bootstrapErrorFixture();
    const before = await rows(fixture);
    const { result, requests } = await callLiveResume(fixture);
    expect(result.ok).toBe(false);
    expect(requests.map((request) => request.method)).toEqual(['GET']);
    expect(await rows(fixture)).toEqual(before);
  });

  it.each(races)(
    'does not heal over %s during the physical ready probe',
    async (_name, sql, key) => {
      const fixture = await bootstrapErrorFixture('recovery');
      let afterRace: unknown;
      const { result, requests } = await callLiveResume(fixture, undefined, true, async () => {
        await env.DATABASE.prepare(sql).bind(fixture.target[key]).run();
        afterRace = await rows(fixture);
        return readyResponse(fixture);
      });
      expect(result.ok).toBe(false);
      expect(requests.map((request) => request.method)).toEqual(['GET']);
      expect(await rows(fixture)).toEqual(afterRace);
    }
  );

  it.each(races)('fences all three canonical writes after a final %s', async (_name, sql, key) => {
    const fixture = await bootstrapErrorFixture('recovery');
    const observed = await loadLiveAgentResumeAuthority(bindings, fixture.target, fixture.context);
    expect(observed).toMatchObject({ status: 'error' });
    await env.DATABASE.prepare(sql).bind(fixture.target[key]).run();
    const before = await rows(fixture);
    expect(
      await persistRuntimeRecovered(
        bindings,
        fixture.target,
        'none',
        liveAgentResumeCommitFence(fixture.target, fixture.context, observed!)
      )
    ).toBe(false);
    expect(await rows(fixture)).toEqual(before);
  });
});
