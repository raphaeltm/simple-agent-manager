import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import {
  liveAgentResumeCommitFence,
  loadLiveAgentResumeAuthority,
} from '../../src/durable-objects/vm-agent-container-agent-resume';
import {
  persistRuntimeRecovered,
  persistRuntimeRecovering,
  type RuntimeRecoveryTarget,
} from '../../src/durable-objects/vm-agent-container-recovery';
import { agent, bindings, callLiveResume, seed } from './helpers/deliberate-agent-resume';
describe('live physical runtime heals stale recovery mirrors', () => {
  async function recoveringFixture() {
    const fixture = await seed();
    const recovering = await persistRuntimeRecovering(bindings, fixture.target);
    expect(recovering).not.toBeNull();
    fixture.target = recovering!;
    fixture.context.runtimeIncarnationId = recovering!.runtimeIncarnationId;
    fixture.context.workspaceCallbackGeneration = recovering!.runtimeIncarnationId;
    fixture.context.nodeCallbackGeneration = recovering!.runtimeIncarnationId;
    expect(await statuses(fixture.target)).toEqual({
      node: 'recovery',
      workspace: 'recovery',
      agent: 'recovery',
    });
    return fixture;
  }
  async function statuses(target: RuntimeRecoveryTarget) {
    const rows = await Promise.all([
      env.DATABASE.prepare('SELECT status FROM nodes WHERE id=?')
        .bind(target.nodeId)
        .first<{ status: string }>(),
      env.DATABASE.prepare('SELECT status FROM workspaces WHERE id=?')
        .bind(target.workspaceId)
        .first<{ status: string }>(),
      env.DATABASE.prepare('SELECT status FROM agent_sessions WHERE id=?')
        .bind(target.agentSessionId)
        .first<{ status: string }>(),
    ]);
    return { node: rows[0]?.status, workspace: rows[1]?.status, agent: rows[2]?.status };
  }
  function readyResponse(target: RuntimeRecoveryTarget) {
    return Response.json({
      sessions: [
        {
          id: target.agentSessionId,
          workspaceId: target.workspaceId,
          status: 'running',
          hostStatus: 'ready',
        },
      ],
    });
  }
  it('heals node workspace and agent recovery labels after a same-runtime ready GET without POST', async () => {
    const fixture = await recoveringFixture();
    const { result, requests } = await callLiveResume(fixture, undefined, true, async () =>
      readyResponse(fixture.target)
    );
    expect(result).toMatchObject({ ok: true, status: 'running' });
    expect(requests.map((request) => request.method)).toEqual(['GET']);
    expect(await statuses(fixture.target)).toEqual({
      node: 'running',
      workspace: 'running',
      agent: 'running',
    });
  });
  const races = [
    [
      'newer Stop',
      "UPDATE agent_sessions SET status='stopped',stopped_at='2099-01-01T00:00:00Z' WHERE id=?",
      'agentSessionId',
    ],
    [
      'sleep claim',
      "UPDATE session_snapshots SET sleep_claim_id='new-sleep-owner' WHERE workspace_id=?",
      'workspaceId',
    ],
    [
      'callback generation',
      "UPDATE workspaces SET callback_generation='new-generation' WHERE id=?",
      'workspaceId',
    ],
    [
      'chat rebind',
      "UPDATE workspaces SET chat_session_id=chat_session_id || '-successor' WHERE id=?",
      'workspaceId',
    ],
  ] as const;
  it.each(races)(
    'does not heal over %s arriving during the live probe',
    async (_name, sql, key) => {
      const fixture = await recoveringFixture();
      let afterRace: unknown;
      const { result, requests } = await callLiveResume(fixture, undefined, true, async () => {
        const response = readyResponse(fixture.target);
        await env.DATABASE.prepare(sql).bind(fixture.target[key]).run();
        afterRace = await statuses(fixture.target);
        return response;
      });
      expect(result.ok).toBe(false);
      expect(requests.map((request) => request.method)).toEqual(['GET']);
      expect(await statuses(fixture.target)).toEqual(afterRace);
      expect(
        await env.DATABASE.prepare('SELECT status FROM nodes WHERE id=?')
          .bind(fixture.target.nodeId)
          .first()
      ).toEqual({ status: 'recovery' });
      expect(
        await env.DATABASE.prepare('SELECT status FROM workspaces WHERE id=?')
          .bind(fixture.target.workspaceId)
          .first()
      ).toEqual({ status: 'recovery' });
    }
  );
  it.each(races)(
    'guards all three reconciliation writes after a final %s',
    async (_name, sql, key) => {
      const fixture = await recoveringFixture();
      const observed = await loadLiveAgentResumeAuthority(
        bindings,
        fixture.target,
        fixture.context
      );
      expect(observed).not.toBeNull();
      await env.DATABASE.prepare(sql).bind(fixture.target[key]).run();
      const rows = () =>
        Promise.all([
          env.DATABASE.prepare('SELECT * FROM nodes WHERE id=?')
            .bind(fixture.target.nodeId)
            .first(),
          env.DATABASE.prepare('SELECT * FROM workspaces WHERE id=?')
            .bind(fixture.target.workspaceId)
            .first(),
          agent(fixture.target),
        ]);
      const before = await rows();
      expect(
        await persistRuntimeRecovered(
          bindings,
          fixture.target,
          'none',
          liveAgentResumeCommitFence(fixture.target, fixture.context, observed!)
        )
      ).toBe(false);
      expect(await rows()).toEqual(before);
    }
  );
  it('refuses inactive-agent resume effects while node and workspace remain in recovery', async () => {
    const fixture = await recoveringFixture();
    await env.DATABASE.prepare(
      "UPDATE agent_sessions SET status='stopped',stopped_at='2026-12-08T00:00:00Z' WHERE id=?"
    )
      .bind(fixture.target.agentSessionId)
      .run();
    const before = await statuses(fixture.target);
    const { result, requests } = await callLiveResume(fixture);
    expect(result.ok).toBe(false);
    expect(requests.map((request) => request.method)).toEqual(['GET']);
    expect(await statuses(fixture.target)).toEqual(before);
  });
});
