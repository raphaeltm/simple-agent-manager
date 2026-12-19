import { env } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { describe, expect, it } from 'vitest';

import * as schema from '../../src/db/schema';
import {
  liveAgentResumeCommitFence,
  loadLiveAgentResumeAuthority,
  persistLiveAgentResumed,
} from '../../src/durable-objects/vm-agent-container-agent-resume';
import { persistRuntimeRecovered } from '../../src/durable-objects/vm-agent-container-recovery';
import { STARTUP_SLEEP_STOP_KEY } from '../../src/durable-objects/vm-agent-container-startup-sleep';
import { queueInstantStartupFailureSleep } from '../../src/services/instant-startup-preservation';
import { startupFailureSleepOwnershipSql } from '../../src/services/instant-startup-sleep-ownership';
import {
  agent,
  bindings,
  callLiveResume,
  liveResumeContainer,
  seed,
} from './helpers/deliberate-agent-resume';
import { seedAgentSession, seedTask } from './helpers/seed-d1';

type Fixture = Awaited<ReturnType<typeof seed>>;
const phases = ['scheduled', 'preparing', 'stopping', 'failed', 'quarantined'] as const;
type Phase = (typeof phases)[number];

// Mint the grant through the same writer as the authenticated startup callback.
// Its failed harness is a sibling: the resumed agent's stopped state cannot
// invalidate another harness's whole-workspace preservation authority.
async function preserveStartup(fixture: Fixture, phase: Phase) {
  const { target } = fixture;
  const failedAgent = `${target.agentSessionId}-failed`;
  const taskId = `${target.agentSessionId}-task`;
  await seedAgentSession(failedAgent, target.workspaceId, target.userId, { status: 'error' });
  await seedTask(taskId, target.projectId, target.userId, {
    status: 'failed',
    workspaceId: target.workspaceId,
    chatSessionId: target.chatSessionId,
  });
  await env.DATABASE.prepare('UPDATE session_snapshots SET agent_session_id=? WHERE workspace_id=?')
    .bind(failedAgent, target.workspaceId)
    .run();
  const db = drizzle(env.DATABASE, { schema });
  const workspace = await db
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
      failedAgent
    )
  ).toBe(true);
  if (phase !== 'scheduled') {
    // Cover each persisted disposition of the canonical grant. These fixtures
    // deliberately leave node/workspace running, before physical sleep commits.
    await env.DATABASE.prepare(
      `UPDATE session_snapshots SET sleep_status=?, sleep_claim_id=NULL,
      sleep_after=?, sleep_fallback_json=? WHERE workspace_id=?`
    )
      .bind(
        phase === 'quarantined' ? 'terminal_failed' : phase,
        phase === 'quarantined' ? null : '2099-01-01T00:00:00Z',
        phase === 'quarantined'
          ? JSON.stringify({
              version: 1,
              outcome: 'blocked',
              blockedReason: 'retry_ceiling',
              trigger: 'attempt_budget',
              decidedAt: '2026-12-08T00:00:00Z',
              episodeStartedAt: null,
              failedAttempts: 3,
              lastError: 'held fence unavailable',
              recoveryPoint: null,
            })
          : null,
        target.workspaceId
      )
      .run();
  }
  expect(
    await env.DATABASE.prepare(
      `SELECT ${startupFailureSleepOwnershipSql('w')} AS owned FROM workspaces w WHERE w.id=?`
    )
      .bind(target.workspaceId)
      .first('owned')
  ).toBe(1);
}

async function rows(f: Fixture) {
  return Promise.all([
    env.DATABASE.prepare('SELECT * FROM nodes WHERE id=?').bind(f.target.nodeId).first(),
    env.DATABASE.prepare('SELECT * FROM workspaces WHERE id=?').bind(f.target.workspaceId).first(),
    agent(f.target),
  ]);
}

function ready(f: Fixture) {
  return Response.json({
    sessions: [
      {
        id: f.target.agentSessionId,
        workspaceId: f.target.workspaceId,
        status: 'running',
        hostStatus: 'ready',
      },
    ],
  });
}

describe('startup preservation owns admission before an agent resume', () => {
  it.each(phases)(
    'refuses %s ownership before the stopped agent receives a POST',
    async (phase) => {
      const f = await seed();
      await preserveStartup(f, phase);
      const before = await rows(f);
      const { result, requests } = await callLiveResume(f);
      expect(result.ok).toBe(false);
      expect(requests.map((request) => request.method)).toEqual(['GET']);
      expect(await rows(f)).toEqual(before);
    }
  );

  it.each(phases)(
    'refuses a live-ready observation under %s ownership without reconciling mirrors',
    async (phase) => {
      const f = await seed();
      await env.DATABASE.prepare(
        "UPDATE agent_sessions SET status='running', stopped_at=NULL WHERE id=?"
      )
        .bind(f.target.agentSessionId)
        .run();
      await preserveStartup(f, phase);
      const before = await rows(f);
      const { result, requests } = await callLiveResume(f, undefined, true, async () => ready(f));
      expect(result.ok).toBe(false);
      expect(requests.map((request) => request.method)).toEqual(['GET']);
      expect(await rows(f)).toEqual(before);
    }
  );

  it.each(phases)(
    'guards the final agent CAS and all three canonical writes after %s ownership lands',
    async (phase) => {
      const f = await seed();
      const authority = await loadLiveAgentResumeAuthority(bindings, f.target, f.context);
      expect(authority).not.toBeNull();
      await preserveStartup(f, phase);
      const before = await rows(f);
      expect(await persistLiveAgentResumed(bindings, f.target, f.context, authority!)).toBe(false);
      expect(
        await persistRuntimeRecovered(
          bindings,
          f.target,
          'none',
          liveAgentResumeCommitFence(f.target, f.context, authority!)
        )
      ).toBe(false);
      expect(await rows(f)).toEqual(before);
    }
  );

  it('resumes once after the exact preservation intent is released', async () => {
    const f = await seed();
    await preserveStartup(f, 'scheduled');
    await env.DATABASE.prepare(
      'UPDATE session_snapshots SET startup_failure_intent_json=NULL,sleep_status=NULL,sleep_after=NULL WHERE workspace_id=?'
    )
      .bind(f.target.workspaceId)
      .run();
    const { result, requests } = await callLiveResume(f);
    expect(result).toMatchObject({ ok: true, status: 'running' });
    expect(requests.map((request) => request.method)).toEqual(['GET', 'POST']);
  });

  it.each(['scheduled', 'quarantined'] as const)(
    'compensates the acknowledged agent when %s preservation wins during its handshake',
    async (phase) => {
      const f = await seed();
      const { result, requests, remote } = await callLiveResume(f, async () =>
        preserveStartup(f, phase)
      );
      expect(result.ok).toBe(false);
      expect(requests.map((request) => new URL(request.url).pathname.split('/').at(-1))).toEqual([
        'agent-sessions',
        'resume',
        'stop',
      ]);
      expect(remote.activeAttemptId).toBeNull();
      expect(await agent(f.target)).toMatchObject({ status: 'stopped' });
    }
  );

  it.each(['before probe', 'during probe'] as const)(
    'rejects DO-held capture %s and admits after release',
    async (when) => {
      const f = await seed();
      const methods: string[] = [];
      let heldReleased = false;
      const container = liveResumeContainer(f.target, async (_url, request) => {
        methods.push(request.method);
        if (request.method === 'GET') {
          if (when === 'during probe' && !heldReleased)
            container.values.set(STARTUP_SLEEP_STOP_KEY, { sleepClaimId: 'held' });
          return Response.json({
            sessions: [
              { id: f.target.agentSessionId, workspaceId: f.target.workspaceId, status: 'stopped' },
            ],
          });
        }
        return Response.json({
          id: f.target.agentSessionId,
          workspaceId: f.target.workspaceId,
          status: 'running',
        });
      });
      if (when === 'before probe')
        container.values.set(STARTUP_SLEEP_STOP_KEY, { sleepClaimId: 'held' });
      expect((await container.resume()).ok).toBe(false);
      expect(methods).not.toContain('POST');
      expect(await agent(f.target)).toMatchObject({ status: 'stopped' });
      container.values.delete(STARTUP_SLEEP_STOP_KEY);
      heldReleased = true;
      methods.length = 0;
      expect((await container.resume()).ok).toBe(true);
      expect(methods).toEqual(['GET', 'POST']);
    }
  );
});
