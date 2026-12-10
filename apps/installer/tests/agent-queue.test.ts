// The deploy queue (src/service/agent-queue.ts) through the real agent API, coordinator and
// builder, with real workload identity tokens: turn order, grace, holds, early release, expiry,
// bounds, and deploys refused without the turn.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { installed, issuerFixture, json } from './agent-world';
import { commit, flat, later, target, world } from './service-world';

afterEach(() => vi.restoreAllMocks());

const MINUTE = 60000;
/** Moves the clock the service, the tokens and the test all read. */
function clock() {
  const base = Date.now();
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => base);
  return {
    base,
    at(minutes: number) {
      spy.mockImplementation(() => base + minutes * MINUTE);
    },
    iso: (minutes: number) => new Date(base + minutes * MINUTE).toISOString(),
  };
}

type View = {
  holder: { taskId?: string; you: boolean; expiresAt: string } | null;
  queue: {
    position: number;
    taskId?: string;
    status: string;
    turnStarts: string;
    turnEnds: string;
  }[];
  you: { holds: boolean; mayDeploy: boolean; position: number | null; turnEnds?: string };
};

/** An installation in staging mode (any commit, any order) with two agents, A and B. */
async function queued(env: Record<string, string> = {}) {
  const w = await installed();
  Object.assign(w.env, env);
  await w.request('/staging-mode', { mode: 'on' });
  const as = (task: string) => ({
    token: () => w.idp.sign({ task_id: task }),
    async reserve(body: Record<string, unknown> = {}) {
      const response = await w.call('queue/reserve', { token: await this.token(), body });
      return { status: response.status, body: await json(response) };
    },
    async view(): Promise<View> {
      return (await json(await w.call('queue', { token: await this.token() }))).queue as View;
    },
    async release() {
      return json(await w.call('queue/release', { token: await this.token(), body: {} }));
    },
    async deploy(sha = commit, extra: Record<string, unknown> = {}) {
      const response = await w.call('deploy', {
        token: await this.token(),
        body: { commit: sha, ...extra },
      });
      return { status: response.status, body: await json(response) };
    },
  });
  const finishJob = async () => {
    w.deploy.report({ state: 'completed' });
    await w.deploy.builder.alarm();
    await w.page();
    w.deploy.report({ state: 'running' });
  };
  return { ...w, a: as('TA'), b: as('TB'), c: as('TC'), finishJob };
}

describe('deploy queue: turns', () => {
  it('gives the turn in reservation order, refuses a deploy out of turn, and hands over on early release', async () => {
    const t = clock();
    const w = await queued();
    expect((await w.a.reserve({ label: 'branch one' })).body).toMatchObject({
      reservation: 'reserved',
      mode: 'staging',
      queue: { you: { position: 1, mayDeploy: true } },
    });
    const b = await w.b.reserve();
    expect(b.body.queue).toMatchObject({
      you: { position: 2, mayDeploy: false, turnEnds: t.iso(20) },
      queue: [
        { position: 1, status: 'turn', label: 'branch one', turnEnds: t.iso(10) },
        { position: 2, status: 'waiting', turnStarts: t.iso(10) },
      ],
    });

    const outOfTurn = await w.b.deploy();
    expect(outOfTurn.status).toBe(409);
    expect(outOfTurn.body).toMatchObject({
      error: 'NOT_YOUR_TURN',
      queue: { you: { position: 2, mayDeploy: false } },
    });
    expect(w.deploy.starts).toHaveLength(1);

    t.at(2);
    const deployed = await w.a.deploy(later, { holdMinutes: 20 });
    expect(deployed.status).toBe(202);
    // Expected deploy time (30) plus the requested live-check hold (20).
    expect(deployed.body.holdExpiresAt).toBe(t.iso(52));
    expect(w.deploy.starts).toHaveLength(2);
    expect(await w.b.view()).toMatchObject({
      holder: { taskId: 'TA', you: false, expiresAt: t.iso(52) },
      you: { position: 1, mayDeploy: false },
    });
    await w.finishJob();
    expect((await w.b.deploy()).body).toMatchObject({ error: 'NOT_YOUR_TURN' });

    t.at(10);
    expect(await w.a.release()).toMatchObject({ released: 'holder' });
    // B's turn lasts until A's announced expiry plus the grace period.
    expect(await w.b.view()).toMatchObject({
      holder: null,
      you: { position: 1, mayDeploy: true, turnEnds: t.iso(62) },
    });
    t.at(61);
    expect((await w.b.deploy()).status).toBe(202);
    expect(w.deploy.starts).toHaveLength(3);
    expect((await w.b.view()).holder).toMatchObject({ taskId: 'TB', you: true });
  });

  it('drops a head that misses its grace period and gives the next one its own', async () => {
    const t = clock();
    const w = await queued();
    await w.a.reserve();
    await w.b.reserve();
    t.at(11);
    expect(await w.b.view()).toMatchObject({
      queue: [{ position: 1, taskId: 'TB', status: 'turn', turnEnds: t.iso(20) }],
      you: { mayDeploy: true },
    });
    const missed = await w.a.deploy();
    expect(missed.body).toMatchObject({
      error: 'NOT_YOUR_TURN',
      queue: { you: { position: null } },
    });
    t.at(21);
    // B missed too: the queue is empty and the slot free again.
    expect(await w.a.view()).toMatchObject({ holder: null, queue: [], you: { mayDeploy: true } });
    expect(w.deploy.starts).toHaveLength(1);
  });

  it('expires a hold, then gives the head its turn', async () => {
    const t = clock();
    const w = await queued();
    // A free slot nobody waits for: a deploy takes it without a reservation.
    expect((await w.a.deploy(later)).status).toBe(202);
    await w.finishJob();
    await w.b.reserve();
    expect(await w.b.view()).toMatchObject({
      you: { mayDeploy: false, position: 1 },
      queue: [{ turnStarts: t.iso(60) }],
    });
    t.at(59);
    expect((await w.b.deploy()).body).toMatchObject({ error: 'NOT_YOUR_TURN' });
    t.at(61);
    expect(await w.b.view()).toMatchObject({ holder: null, you: { mayDeploy: true } });
    expect((await w.a.deploy()).body).toMatchObject({ error: 'NOT_YOUR_TURN' });
    expect((await w.b.deploy()).status).toBe(202);
  });

  it('lets the holder deploy again, renewing its hold', async () => {
    const t = clock();
    const w = await queued();
    await w.a.deploy(later);
    await w.finishJob();
    await w.b.reserve();
    t.at(40);
    const again = await w.a.deploy(commit, { holdMinutes: 5 });
    expect(again.status).toBe(202);
    expect(again.body.holdExpiresAt).toBe(t.iso(75));
  });

  it('a waiter leaving never makes a later one miss the turn it was told', async () => {
    const t = clock();
    const w = await queued();
    await w.a.deploy(later);
    await w.b.reserve();
    const told = (await w.c.reserve()).body.queue as View;
    expect(told.you).toMatchObject({ position: 2, turnEnds: t.iso(80) });
    expect(await w.b.release()).toMatchObject({ released: 'queue' });
    await w.finishJob();
    t.at(75);
    expect(await w.c.view()).toMatchObject({ you: { position: 1, mayDeploy: true } });
    expect((await w.c.deploy()).status).toBe(202);
  });
});

describe('deploy queue: bounds and identity', () => {
  it('expires a reservation that is not renewed, and keeps the place of one that is', async () => {
    const t = clock();
    const w = await queued({ AGENT_QUEUE_RESERVATION_MINUTES: '30' });
    await w.a.deploy(later);
    await w.b.reserve();
    await w.c.reserve();
    t.at(20);
    expect((await w.c.reserve()).body).toMatchObject({
      reservation: 'renewed',
      queue: { you: { position: 2 } },
    });
    t.at(31);
    expect((await w.c.view()).you).toMatchObject({ position: 1 });
    expect((await w.b.view()).you).toMatchObject({ position: null });
  });

  it('refuses a reservation past the configured length, with the queue', async () => {
    const w = await queued({ AGENT_QUEUE_MAX_ENTRIES: '2' });
    await w.a.reserve();
    await w.b.reserve();
    const full = await w.c.reserve();
    expect(full.status).toBe(409);
    expect(full.body).toMatchObject({ error: 'QUEUE_FULL', queue: { you: { position: null } } });
    // Liveness: a renewal of an existing place still works at the limit.
    expect((await w.b.reserve()).body).toMatchObject({ reservation: 'renewed' });
  });

  it('keys a place on the verified principal; supplied task IDs and labels only display', async () => {
    const w = await queued();
    const a1 = await w.a.reserve({ taskId: 'other-task', label: 'first' });
    expect(a1.body.queue).toMatchObject({ queue: [{ taskId: 'TA', label: 'first' }] });
    // Same token principal, another label: the same place.
    expect((await w.a.reserve({ label: 'second' })).body).toMatchObject({
      reservation: 'renewed',
      queue: { queue: [{ taskId: 'TA', label: 'second' }] },
    });
    // Tokens without a task are told apart by workspace.
    const noTask = (workspace: string) =>
      w.idp.sign({ task_id: undefined, workspace_id: workspace });
    await w.call('queue/reserve', { token: await noTask('W7'), body: { taskId: 'shown-task' } });
    await w.call('queue/reserve', { token: await noTask('W8'), body: {} });
    const view = (await json(await w.call('queue', { token: await noTask('W7') }))).queue as View;
    expect(view.queue).toHaveLength(3);
    expect(view.queue[1]).toMatchObject({ taskId: 'shown-task', you: true });
    expect(view.queue[2]).toMatchObject({ you: false });
  });

  it.each([
    [{ taskId: 'has space' }],
    [{ label: 'x'.repeat(121) }],
    [{ label: 'line\nbreak' }],
    [{ other: 1 }],
  ])('refuses a reservation body %j', async (body) => {
    const w = await queued();
    const response = await w.a.reserve(body);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: 'INVALID_BODY' });
    expect((await w.a.view()).queue).toHaveLength(0);
  });

  it('refuses an out-of-range hold without taking the slot', async () => {
    const w = await queued();
    for (const holdMinutes of [0, 121, 1.5, '30']) {
      const response = await w.a.deploy(later, { holdMinutes });
      expect(response.body).toMatchObject({ error: 'INVALID_HOLD' });
    }
    expect((await w.a.view()).holder).toBeNull();
    expect(w.deploy.starts).toHaveLength(1);
  });

  it('works on a service with no installation yet, and records every call', async () => {
    const idp = await issuerFixture();
    const w = await world({ fetch: (url) => idp.fetch(url) });
    delete w.env.INSTALLATION_CONFIG;
    await w.request('/agent-trust', {
      trust: JSON.stringify({ issuer: idp.issuer, allowedSources: [{ projectId: 'P1' }] }),
    });
    const call = async (path: string, body?: unknown) =>
      w.coordinator.fetch(
        new Request(target + '/api/agent/' + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer ' + (await idp.sign()) },
          body: body ? JSON.stringify(body) : undefined,
        })
      );
    expect(await json(await call('queue/reserve', { label: 'smoke' }))).toMatchObject({
      reservation: 'reserved',
      mode: 'production',
    });
    expect((await json(await call('queue'))).queue).toMatchObject({ you: { position: 1 } });
    expect(await json(await call('queue/release', {}))).toMatchObject({ released: 'queue' });
    expect(
      (w.coordinatorMemory.values.get('agentAudit') as { action: string }[]).map((e) => e.action)
    ).toEqual(['queue-release', 'queue-status', 'queue-reserve']);
    expect((await call('push-token', {})).status).toBe(409);
  });

  it('shows the holder and the queue on the owner page', async () => {
    const w = await queued();
    await w.a.deploy(later);
    await w.b.reserve({ label: 'waiting branch' });
    const html = flat(await w.page());
    expect(html).toContain('Deploy queue');
    expect(html).toContain('Held by task TA');
    expect(html).toContain('waiting branch');
  });
});
