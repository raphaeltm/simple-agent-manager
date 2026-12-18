// The owner dashboard (src/service/owner-page.ts) and the alarm that does its live work
// (src/service/job-watch.ts), end to end through the real coordinator and builder code.
import { describe, expect, it } from 'vitest';

import { installed, json } from './agent-world';
import { commit, flat, later, repoName, target, world } from './service-world';

/** A promise and the function that settles it. */
function deferred() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}
/** Milliseconds `work` takes, with its result. */
async function timed<T>(work: () => Promise<T>): Promise<[T, number]> {
  const started = performance.now();
  const value = await work();
  return [value, performance.now() - started];
}
/** A build container whose status server never answers until released (a busy build). */
function hangContainer(w: Awaited<ReturnType<typeof world>>) {
  const gate = deferred();
  w.deploy.container.getTcpPort.mockImplementation(() => ({
    fetch: async () => {
      await gate.promise;
      return Response.json({ state: 'running' });
    },
  }));
  return gate;
}
const section = (w: Awaited<ReturnType<typeof world>>, name: string, headers = {}) =>
  w.coordinator.fetch(
    new Request(target + '/sections/' + name, {
      headers: { Cookie: w.cookie, 'X-SAM-Section': '1', ...headers },
    })
  );

describe('the owner dashboard', () => {
  it('answers at once while the build container is busy and a slow mutation holds the queue', async () => {
    const slowArtifacts = { on: false, gate: deferred() };
    const w = await world({
      fetch: async (url) => {
        if (slowArtifacts.on && url.includes('/artifacts/')) await slowArtifacts.gate.promise;
        return undefined;
      },
    });
    expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    w.deploy.report({
      state: 'running',
      checkpoint: {
        schemaVersion: 1,
        fingerprint: 'e'.repeat(64),
        completed: ['preflight'],
        status: 'running',
        activePhase: 'build',
      },
    });
    await w.deploy.builder.alarm();
    // The builder's alarm is stuck observing a container that does not answer, and the owner's
    // "Sync now" is stuck on Artifacts: both queues are busy.
    const container = hangContainer(w);
    const observing = w.deploy.builder.alarm();
    slowArtifacts.on = true;
    const syncing = w.request('/sync', { go: '1' });
    try {
      const [shell, shellMs] = await timed(() => w.request('/'));
      expect(shell.status).toBe(200);
      expect(await shell.text()).toContain('data-section="overview"');
      const [overview, overviewMs] = await timed(() => section(w, 'overview'));
      const html = flat(await overview.text());
      expect(html).toMatch(/Step \d+ of 13: Building SAM/);
      expect(shellMs).toBeLessThan(500);
      expect(overviewMs).toBeLessThan(500);
      // Liveness: the mutation is really still waiting, not finished early.
      expect(await Promise.race([syncing.then(() => 'done'), Promise.resolve('waiting')])).toBe(
        'waiting'
      );
    } finally {
      container.release();
      slowArtifacts.gate.release();
      await Promise.all([observing, syncing]);
    }
  });

  it('reads stored state only: a view changes nothing but the alarm', async () => {
    const w = await world();
    await w.page();
    const before = JSON.stringify(
      [...w.coordinatorMemory.values].filter(([key]) => key !== 'repoAlarmAt')
    );
    const builderCalls = w.builderCalls.length;
    for (const name of ['overview', 'source', 'agents', 'settings'])
      expect((await section(w, name)).status).toBe(200);
    expect((await w.request('/')).status).toBe(200);
    expect(
      JSON.stringify([...w.coordinatorMemory.values].filter(([key]) => key !== 'repoAlarmAt'))
    ).toBe(before);
    // The one builder read is the stored job, never a live status that probes the container.
    expect(w.builderCalls.slice(builderCalls)).toEqual(['installation /job']);
  });

  it('serves each section as a fragment to the script, and as a whole page without it', async () => {
    const w = await world();
    const fragment = await section(w, 'agents');
    expect(fragment.status).toBe(200);
    const text = await fragment.text();
    expect(text.startsWith('<div class="svc-section"')).toBe(true);
    expect(text).not.toContain('<html');
    const full = await w.coordinator.fetch(
      new Request(target + '/sections/agents', { headers: { Cookie: w.cookie } })
    );
    const page = await full.text();
    expect(page).toContain('<html');
    expect(page).toMatch(
      /id="svc-agents" data-section="agents" data-src="\/sections\/agents" data-loaded="1"/
    );
    expect(page).toContain('Agent access');
    expect((await section(w, 'secrets')).status).toBe(404);
    const post = await w.request('/sections/agents', { x: '1' });
    expect(post.status).toBe(405);
  });

  it('keeps sections owner-only: no cookie, a stale cookie, or an agent token get nothing', async () => {
    const w = await installed();
    const anonymous = await w.coordinator.fetch(
      new Request(target + '/sections/agents', { headers: { 'X-SAM-Section': '1' } })
    );
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).not.toContain('Agent access');
    const bearer = await w.coordinator.fetch(
      new Request(target + '/sections/overview', {
        headers: { Authorization: 'Bearer ' + (await w.idp.sign()), 'X-SAM-Section': '1' },
      })
    );
    expect(bearer.status).toBe(401);
    // Control: the owner's cookie reads it.
    expect(flat(await (await section(w, 'agents')).text())).toContain('Agent access');
  });

  it('serves the builder’s stored job only to the coordinator', async () => {
    const w = await world();
    const ask = (authorization?: string) =>
      w.deploy.builder.fetch(
        new Request('https://builder/job', {
          headers: authorization ? { Authorization: authorization } : {},
        })
      );
    expect((await ask()).status).toBe(403);
    expect((await ask('Bearer wrong')).status).toBe(403);
    expect((await ask('Bearer builder-control')).status).toBe(200);
  });

  it('pins scripts by hash and lets the page fetch only its own origin', async () => {
    const w = await world();
    for (const response of [await w.request('/'), await section(w, 'overview')]) {
      const csp = response.headers.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toMatch(/script-src( 'sha256-[A-Za-z0-9+/=]+')+$/);
      expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }
  });

  it('escapes what the account and agents wrote, and bounds long lists', async () => {
    const w = await world();
    const hostile = '<img src=x onerror=alert(1)>';
    const now = Date.now();
    w.coordinatorMemory.values.set(
      'agentAudit',
      Array.from({ length: 240 }, (_, i) => ({
        at: now - i * 1000,
        action: 'deploy',
        result: 'refused',
        status: 409,
        reason: hostile,
        issuer: 'https://api.example.com/oidc',
        projectId: hostile,
        userId: 'U' + i,
      }))
    );
    w.coordinatorMemory.values.set('agentQueue', {
      holder: {
        key: 'k',
        projectId: 'P',
        userId: 'U',
        label: hostile,
        acquiredAt: now,
        expiresAt: now + 60000,
      },
      freeSince: 0,
      promisedUntil: 0,
      queue: Array.from({ length: 30 }, (_, i) => ({
        key: 'k' + i,
        projectId: 'P',
        userId: 'U',
        label: hostile + i,
        reservedAt: now,
        expiresAt: now + 60000,
      })),
    });
    const html = await (await section(w, 'agents')).text();
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    // Eight calls in view, forty-two folded away; five waiting in view, twenty-five folded.
    expect(flat(html)).toContain('Show 42 older');
    expect(flat(html)).toContain('Show 25 more waiting');
    expect(html.match(/<li class="svc-call/g)).toHaveLength(50);
  });
});

describe('the coordinator alarm', () => {
  it('records a finished job and keeps watching only while it is unsettled, with nobody viewing the page', async () => {
    const w = await world();
    expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    // The deploy armed the job watch: due within JOB_WATCH_SECONDS (30 s by default).
    expect(w.coordinatorMemory.alarm()).toBeLessThanOrEqual(Date.now() + 30000);
    w.deploy.report({ state: 'completed' });
    await w.deploy.builder.alarm();
    const manifest = () =>
      w.coordinatorMemory.values.get('installation') as {
        lastSuccessfulCommit?: string;
        serviceUpdate?: { status: string };
      };
    expect(manifest().lastSuccessfulCommit).toBeUndefined();
    await w.coordinator.alarm();
    expect(manifest().lastSuccessfulCommit).toBe(commit);
    expect(manifest().serviceUpdate?.status).toBe('unavailable');
    // Settled: the alarm returns to the internal repo's own schedule, minutes or more away.
    expect(w.coordinatorMemory.alarm()).toBeGreaterThan(Date.now() + 50000);
  });

  it('backs off a job check that keeps failing, and returns to its interval once it succeeds', async () => {
    // No Artifacts: the internal repo routine schedules nothing that would mask the job's delay.
    const w = await world({ permission: 'no-product' });
    expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    w.coordinatorMemory.values.set('repoAlarmAt', Date.now() + 10 * 3600000);
    const builder = w.env.BUILDER;
    w.env.BUILDER = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () => Response.json({ error: 'BUILDER_UNAVAILABLE' }, { status: 503 }),
      }),
    };
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      const before = Date.now();
      await w.rawAlarm();
      delays.push(w.coordinatorMemory.alarm()! - before);
    }
    // 30 s doubled per consecutive failure: about 60, 120 and 240 seconds.
    expect(delays[0]).toBeGreaterThan(55000);
    expect(delays[1]).toBeGreaterThan(delays[0]! * 1.8);
    expect(delays[2]).toBeGreaterThan(delays[1]! * 1.8);
    expect(w.coordinatorMemory.values.get('jobWatchFailures')).toBe(3);
    // Control: once the builder answers, the next check is back at the watch interval.
    w.env.BUILDER = builder;
    const before = Date.now();
    await w.rawAlarm();
    expect(w.coordinatorMemory.alarm()! - before).toBeLessThanOrEqual(31000);
    expect(w.coordinatorMemory.values.has('jobWatchFailures')).toBe(false);
  });

  it('runs the internal repo routine only when it is due, not on every job check', async () => {
    let artifactRequests = 0;
    const w = await world({
      fetch: (url) => {
        if (url.includes('/artifacts/')) artifactRequests++;
        return undefined;
      },
    });
    w.makeReady();
    await w.page();
    expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    w.coordinatorMemory.values.set('repoAlarmAt', Date.now() + 3600000);
    const before = artifactRequests;
    const raw = w.rawAlarm;
    for (let i = 0; i < 5; i++) await raw();
    // Job checks while the repo routine is not due: the record is fresh, so no Artifacts call.
    expect(artifactRequests).toBe(before);
    expect(w.sync.starts).toHaveLength(0);
    // Control: once due, the routine checks the repo.
    await w.coordinator.alarm();
    expect(artifactRequests).toBeGreaterThan(before);
  });

  it('follows an owner-started sync to its end with nobody viewing the page', async () => {
    const w = await world();
    w.makeReady();
    await w.page();
    w.sync.report({
      state: 'completed',
      result: { before: commit, after: later, upToDate: false, pushes: 1 },
    });
    // A ready repo's routine is a day away; the owner's Sync now must not wait for it.
    w.coordinatorMemory.values.set('repoAlarmAt', Date.now() + 24 * 3600000);
    await w.coordinatorMemory.storage.setAlarm(Date.now() + 24 * 3600000);
    await w.request('/sync', { go: '1' });
    expect(w.repo()).toMatchObject({ sync: { status: 'running', trigger: 'owner' } });
    expect(w.coordinatorMemory.values.get('repoAlarmAt')).toBeLessThanOrEqual(Date.now() + 120000);
    expect(w.coordinatorMemory.alarm()).toBeLessThanOrEqual(Date.now() + 120000);
    await w.sync.builder.alarm();
    await w.coordinator.alarm();
    expect(w.repo()).toMatchObject({ sync: { status: 'completed' }, lastSyncedCommit: later });
  });

  it('keeps a repo routine that a light refresh brought forward', async () => {
    const w = await world();
    // An unavailable repo, rechecked in six hours, that Cloudflare now reports empty.
    w.artifacts.state.repos.set(repoName, { commits: new Set(), files: new Map() });
    w.coordinatorMemory.values.set('internalRepo', {
      name: repoName,
      status: 'unavailable',
      reason: 'Cloudflare answered HTTP 413',
      checkedAt: 0,
    });
    w.coordinatorMemory.values.set('repoAlarmAt', Date.now() + 6 * 3600000);
    await w.rawAlarm();
    expect(w.repo()).toMatchObject({ status: 'filling' });
    // The fill starts within a minute: the alarm's tail must not restore the six hours.
    expect(w.coordinatorMemory.alarm()).toBeLessThanOrEqual(Date.now() + 60000);
  });

  it('answers agent job status from stored state while the container is busy', async () => {
    const w = await installed();
    const token = await w.idp.sign();
    const { jobId } = await json(await w.call('deploy', { token, body: { commit: later } }));
    const container = hangContainer(w);
    try {
      const [status, ms] = await timed(async () =>
        json(await w.call(`jobs/${String(jobId)}`, { token }))
      );
      expect(status).toMatchObject({ jobId, status: 'running' });
      expect(ms).toBeLessThan(500);
    } finally {
      container.release();
    }
  });
});
