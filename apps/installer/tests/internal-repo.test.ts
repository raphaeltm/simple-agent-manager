// The installation's internal Artifacts repo, end to end through the real coordinator and
// builder Durable Object code: creation, the GitHub fallback, sync jobs and builds that
// clone from the internal repo. Only Cloudflare's API and the containers are stand-ins.
import { describe, expect, it, vi } from 'vitest';

import { account, commit, flat, later, remote, repoName, target, world } from './service-world';

describe('the internal repo', () => {
  it('is created once, empty, and filled by the sync job, with its progress on the page', async () => {
    const w = await world();
    let html = flat(await w.page());
    expect(html).toContain('Filling internal repo.');
    expect(html).toContain('Builds use GitHub until it is full.');
    expect(w.artifacts.state.creates).toEqual([{ name: repoName, default_branch: 'main' }]);
    // The first visit arms the alarm, which starts the fill: a sync job of the empty repo.
    expect(w.coordinatorMemory.alarm()).toBeLessThanOrEqual(Date.now() + 60000);
    await w.coordinator.alarm();
    expect(w.sync.starts).toHaveLength(1);
    expect(w.repo()).toMatchObject({ status: 'filling', sync: { trigger: 'fill' } });
    // Forced re-checks (the owner's button, the alarm) see the repo: no second create.
    await w.page('/sync', { go: '1' });
    await w.coordinator.alarm();
    expect(w.artifacts.state.creates).toHaveLength(1);
    expect(w.sync.starts).toHaveLength(1);
    // The container reports its progress in GitHub main's first-parent commits.
    w.sync.report({
      state: 'running',
      result: { upstream: later, after: commit, pushes: 3, done: 1200, total: 3752 },
    });
    await w.sync.builder.alarm();
    html = flat(await w.page());
    expect(html).toContain('Filling internal repo: 1,200 of 3,752 commits.');
    expect(html).toContain('A fill is running.');
    // A repo whose branch has commits but whose fill has not finished is still filling.
    w.makeReady();
    await w.page('/sync', { go: '1' });
    expect(w.repo()).toMatchObject({ status: 'filling' });
    w.sync.report({
      state: 'completed',
      result: { upstream: later, after: later, pushes: 11, done: 3752, total: 3752 },
    });
    await w.sync.builder.alarm();
    html = flat(await w.page());
    expect(html).toContain(`Builds use ${repoName}, this installation’s own copy of GitHub main.`);
    expect(html).not.toContain('Filling');
    expect(w.repo()).toMatchObject({ status: 'ready', lastSyncedCommit: later });
    expect(w.repo()).not.toHaveProperty('fill');
    // The service's own Cloudflare answers never reach the page or storage as tokens.
    expect(JSON.stringify([...w.coordinatorMemory.values])).not.toContain(
      'create-token-never-kept'
    );
  });

  it('continues an interrupted fill from where it stopped: soon on its own, or now on Check again', async () => {
    const w = await world();
    await w.page();
    await w.coordinator.alarm();
    w.sync.report({
      state: 'running',
      result: { after: commit, pushes: 4, done: 900, total: 3752 },
    });
    await w.sync.builder.alarm();
    const job = w.sync.memory.values.get('sync') as { deadline: number };
    w.sync.memory.values.set('sync', { ...job, deadline: Date.now() - 1 });
    await w.sync.builder.alarm();
    const html = flat(await w.page());
    expect(html).toContain('Filling internal repo: 900 of 3,752 commits.');
    expect(html).toMatch(
      /The last attempt \(.+ UTC\) stopped: the sync job reached its time limit\. It continues from where it stopped around .+ UTC, or now with Check again\./
    );
    expect(html).toContain('Check again');
    // Retried after the configured delay (10 minutes by default), not the daily interval.
    const record = w.repo() as { nextSyncAt: number };
    expect(record.nextSyncAt).toBeGreaterThan(Date.now() + 9 * 60000);
    expect(record.nextSyncAt).toBeLessThan(Date.now() + 11 * 60000);
    await w.coordinator.alarm();
    expect(w.sync.starts).toHaveLength(1);
    // "Check again" continues it now.
    await w.page('/sync', { go: '1' });
    expect(w.sync.starts).toHaveLength(2);
    expect(w.repo()).toMatchObject({
      status: 'filling',
      sync: { trigger: 'fill', status: 'running' },
    });
  });

  it('waits an hour before retrying a fill attempt that moved nothing', async () => {
    const w = await world();
    await w.page();
    await w.coordinator.alarm();
    w.sync.report({ state: 'failed', failure: { reason: 'push-rejected' }, result: { pushes: 0 } });
    await w.sync.builder.alarm();
    expect(flat(await w.page())).toContain('stopped: the internal repo refused a push.');
    const record = w.repo() as { nextSyncAt: number };
    expect(record.nextSyncAt).toBeGreaterThan(Date.now() + 50 * 60000);
  });

  it('says what failed and what happens next when Cloudflare refuses to create the repo, and creates it on Check again', async () => {
    const w = await world();
    w.artifacts.state.createRefusal = { status: 413, code: 10402 };
    expect(flat(await w.page())).toContain(
      'Internal repo unavailable: Cloudflare refused to create it: HTTP 413, error 10402. Builds use GitHub meanwhile. This service checks again every 6 hours, or now with Check again.'
    );
    w.artifacts.state.createRefusal = null;
    await w.page('/sync', { go: '1' });
    expect(w.artifacts.state.creates).toHaveLength(2);
    expect(w.sync.starts).toHaveLength(1);
    expect(w.repo()).toMatchObject({ status: 'filling', sync: { trigger: 'fill' } });
  });

  for (const legacy of [
    { status: 'unavailable', reason: 'Cloudflare answered HTTP 413' },
    { status: 'importing', importStartedAt: 1 },
    { status: 'failed', reason: 'the import from GitHub did not finish' },
  ])
    it(`recovers on its own from a first import that ended ${legacy.status} (${legacy.reason ?? 'in progress'})`, async () => {
      // A service whose Cloudflare import was refused before it updated itself to this code.
      const w = await world();
      w.coordinatorMemory.values.set('internalRepo', {
        name: repoName,
        checkedAt: Date.now(),
        ...legacy,
      });
      await w.coordinator.alarm();
      expect(w.artifacts.state.creates).toEqual([{ name: repoName, default_branch: 'main' }]);
      expect(w.sync.starts).toHaveLength(1);
      expect(w.repo()).toMatchObject({ status: 'filling', sync: { trigger: 'fill' } });
      expect(w.repo()).not.toHaveProperty('importStartedAt');
      expect(flat(await w.page())).toContain('Filling internal repo.');
    });

  it('fills a repo left by an unfinished import, once it has updated itself to this code', async () => {
    const w = await world();
    // The repo exists (an import was accepted once) but its branch has no commit.
    w.artifacts.state.repos.set(repoName, { commits: new Set(), files: new Map() });
    w.coordinatorMemory.values.set('internalRepo', {
      name: repoName,
      status: 'failed',
      reason: 'the import from GitHub did not finish',
      checkedAt: Date.now(),
    });
    await w.coordinator.alarm();
    expect(w.artifacts.state.creates).toHaveLength(0);
    expect(w.sync.starts).toHaveLength(1);
    expect(w.repo()).toMatchObject({ status: 'filling', sync: { trigger: 'fill' } });
    expect(w.repo()).not.toHaveProperty('reason');
  });

  /** A ready repo synced once at `commit`, then a sync job whose report says it refills. */
  async function refilling(before: string) {
    const w = await world();
    w.makeReady();
    await w.page('/sync', { go: '1' });
    w.sync.report({ state: 'completed', result: { before: commit, after: commit, pushes: 0 } });
    await w.sync.builder.alarm();
    // The fake container would otherwise still report the first job as completed.
    w.sync.report({ state: 'running' });
    await w.page('/sync', { go: '1' });
    w.sync.report({
      state: 'running',
      result: {
        before,
        upstream: later,
        after: later,
        pushes: 2,
        refilled: true,
        done: 40,
        total: 3000,
      },
    });
    await w.sync.builder.alarm();
    return w;
  }

  it('shows a refill when GitHub main’s history was rewritten, and clears it once the refill completes', async () => {
    // The internal main is still the commit last synced: GitHub's history moved away from it.
    const w = await refilling(commit);
    let html = flat(await w.page());
    expect(html).toContain(
      'GitHub main’s history was rewritten; refilling. Refilled so far: 40 of 3,000 commits.'
    );
    // Cut short by its deadline after progress, it continues soon, not at the next daily sync.
    const job = w.sync.memory.values.get('sync') as { deadline: number };
    w.sync.memory.values.set('sync', { ...job, deadline: Date.now() - 1 });
    await w.sync.builder.alarm();
    html = flat(await w.page());
    expect(html).toContain('It continues from where it stopped around');
    expect((w.repo() as { nextSyncAt: number }).nextSyncAt).toBeLessThan(Date.now() + 11 * 60000);
    w.sync.report({ state: 'running' });
    await w.page('/sync', { go: '1' });
    w.sync.report({
      state: 'completed',
      result: { before: later, upstream: later, after: later, pushes: 5, done: 3000, total: 3000 },
    });
    await w.sync.builder.alarm();
    html = flat(await w.page());
    expect(html).not.toContain('refilling');
    expect(w.repo()).not.toHaveProperty('refilling');
    expect(w.repo()).not.toHaveProperty('mainRepairedAt');
    expect(w.repo()).toMatchObject({ status: 'ready', lastSyncedCommit: later });
  });

  it('says so when the internal main, not GitHub, was replaced, and records the repair', async () => {
    const w = await refilling('e'.repeat(40));
    expect(flat(await w.page())).toContain(
      'The internal main was replaced with history GitHub main does not share; refilling.'
    );
    w.sync.report({
      state: 'completed',
      result: { before: 'e'.repeat(40), after: later, pushes: 9, done: 3000, total: 3000 },
    });
    await w.sync.builder.alarm();
    expect(flat(await w.page())).toContain('moved a rewritten main back onto GitHub main');
  });

  it('keeps a fill’s own schedule: a build check does not restart it early', async () => {
    const w = await world();
    await w.page();
    // Installed from GitHub while the repo is new; its fill then stops after some progress.
    expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    w.deploy.report({ state: 'completed' });
    await w.deploy.builder.alarm();
    await w.coordinator.alarm();
    expect(w.sync.starts).toHaveLength(1);
    w.sync.report({
      state: 'failed',
      failure: { reason: 'push-rejected' },
      result: { after: commit, pushes: 1, done: 10, total: 3752 },
    });
    await w.sync.builder.alarm();
    await w.page();
    // The partly filled repo holds the first commit; an update check sees the newer release
    // missing from it, which would start a sync of a ready repo, but leaves the fill alone.
    w.makeReady();
    const preview = await w.request('/update-preview', { go: '1' });
    expect(preview.status).toBe(200);
    expect(flat(await preview.text())).toContain('Review your update');
    expect(w.sync.starts).toHaveLength(1);
    // The owner's Check again still continues it at once.
    w.sync.report({ state: 'running' });
    await w.page('/sync', { go: '1' });
    expect(w.sync.starts).toHaveLength(2);
  });

  it('does not count a timed-out attempt that pushed nothing as progress', async () => {
    const w = await world();
    await w.page();
    await w.coordinator.alarm();
    const job = w.sync.memory.values.get('sync') as { deadline: number };
    w.sync.memory.values.set('sync', { ...job, deadline: Date.now() - 1 });
    await w.sync.builder.alarm();
    await w.page();
    expect((w.repo() as { nextSyncAt: number }).nextSyncAt).toBeGreaterThan(
      Date.now() + 50 * 60000
    );
  });

  it('counts batches carried ahead of an oversized commit as progress', async () => {
    const w = await world();
    await w.page();
    await w.coordinator.alarm();
    w.sync.report({ state: 'running', result: { pushes: 0, carried: 2, done: 0, total: 3752 } });
    await w.sync.builder.alarm();
    const job = w.sync.memory.values.get('sync') as { deadline: number };
    w.sync.memory.values.set('sync', { ...job, deadline: Date.now() - 1 });
    await w.sync.builder.alarm();
    await w.page();
    expect((w.repo() as { nextSyncAt: number }).nextSyncAt).toBeLessThan(Date.now() + 11 * 60000);
  });

  it('keeps a fill’s short retry when it ends while the repo is briefly unavailable', async () => {
    const w = await world();
    await w.page();
    await w.coordinator.alarm();
    w.sync.report({
      state: 'running',
      result: { after: commit, pushes: 1, done: 10, total: 3752 },
    });
    await w.sync.builder.alarm();
    w.makeReady();
    w.artifacts.state.mode = 'forbidden';
    await w.page('/sync', { go: '1' });
    expect(w.repo()).toMatchObject({ status: 'unavailable' });
    // The job stops by its deadline while the repo is unavailable.
    const job = w.sync.memory.values.get('sync') as { deadline: number };
    w.sync.memory.values.set('sync', { ...job, deadline: Date.now() - 1 });
    await w.sync.builder.alarm();
    await w.page();
    expect((w.repo() as { nextSyncAt: number }).nextSyncAt).toBeLessThan(Date.now() + 11 * 60000);
  });

  it('does not let a job of a deleted repo mark its empty replacement ready', async () => {
    const w = await world();
    await w.page();
    await w.coordinator.alarm();
    expect(w.sync.starts).toHaveLength(1);
    // The owner deletes the repo; the old job then reports completion.
    w.artifacts.state.repos.delete(repoName);
    w.sync.report({
      state: 'completed',
      result: { after: commit, pushes: 5, done: 10, total: 10 },
    });
    await w.sync.builder.alarm();
    // The builder keeps that completed job; the next job's container is still running.
    w.sync.report({ state: 'running' });
    await w.page('/sync', { go: '1' });
    expect(w.artifacts.state.creates).toHaveLength(2);
    expect(w.repo()).toMatchObject({ status: 'filling' });
    expect(w.repo()).not.toHaveProperty('lastSyncedCommit');
    // Liveness: a new fill job started for the new repo.
    expect(w.sync.starts).toHaveLength(2);
  });

  it('stays filling across a transient refusal in the middle of a fill', async () => {
    const w = await world();
    await w.page();
    await w.coordinator.alarm();
    w.sync.report({
      state: 'running',
      result: { after: commit, pushes: 1, done: 10, total: 3752 },
    });
    await w.sync.builder.alarm();
    w.makeReady();
    w.artifacts.state.mode = 'forbidden';
    await w.page('/sync', { go: '1' });
    expect(w.repo()).toMatchObject({ status: 'unavailable' });
    w.artifacts.state.mode = 'ok';
    await w.page('/sync', { go: '1' });
    expect(w.repo()).toMatchObject({ status: 'filling', fill: { done: 10 } });
  });

  it('starts the fill within a minute when a page view finds an old record’s repo empty', async () => {
    const w = await world();
    w.artifacts.state.repos.set(repoName, { commits: new Set(), files: new Map() });
    w.coordinatorMemory.values.set('internalRepo', {
      name: repoName,
      status: 'unavailable',
      reason: 'Cloudflare answered HTTP 413',
      checkedAt: 0,
    });
    await w.coordinatorMemory.storage.setAlarm(Date.now() + 6 * 3600000);
    await w.page();
    expect(w.repo()).toMatchObject({ status: 'filling' });
    expect(w.coordinatorMemory.alarm()).toBeLessThanOrEqual(Date.now() + 60000);
  });

  for (const [permission, reason] of [
    ['forbidden', "this service's Cloudflare token lacks the Artifacts permission"],
    ['no-product', 'this Cloudflare account does not offer Artifacts'],
  ] as const)
    it(`falls back to GitHub, and says why, when ${permission === 'forbidden' ? 'the token lacks the permission' : 'the account lacks Artifacts'}`, async () => {
      const w = await world({ permission });
      expect(flat(await w.page())).toContain(
        `Internal repo unavailable: ${reason}. Builds use GitHub meanwhile.`
      );
      expect(w.artifacts.state.creates).toHaveLength(0);
      // The install proceeds, from GitHub.
      expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
      expect(w.deploy.starts).toHaveLength(1);
      const started = w.deploy.starts[0]!.env;
      expect(started.SAM_SOURCE_COMMIT).toBe(commit);
      expect(started).not.toHaveProperty('SAM_SOURCE_REMOTE');
      expect(started).not.toHaveProperty('SAM_SOURCE_TOKEN');
      expect(
        w.githubReads.some((url) => url.endsWith('/scripts/deploy/installer-protocol.json'))
      ).toBe(true);
      expect(w.deploy.memory.values.get('job')).toMatchObject({ sourceOrigin: 'github' });
    });

  it('builds clone the approved commit from the internal repo with a short-lived read token kept out of logs', async () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    const w = await world();
    w.makeReady();
    expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    expect(w.deploy.starts).toHaveLength(1);
    const start = w.deploy.starts[0]!;
    const token = w.artifacts.state.tokens[0]!;
    expect(token).toMatchObject({ repo: repoName, scope: 'read', ttl: 1800, revoked: false });
    expect(start.env.SAM_SOURCE_REMOTE).toBe(remote);
    expect(start.env.SAM_SOURCE_TOKEN).toBe(token.plaintext);
    // The source policy read the protocol at that commit in the internal repo, not GitHub.
    expect(w.artifacts.state.fileReads).toContain('scripts/deploy/installer-protocol.json');
    // GitHub is asked only whether it knows the commit (a first build has no forward check).
    expect(w.githubReads.filter((read) => read.includes('raw.githubusercontent.com'))).toEqual([
      `HEAD https://raw.githubusercontent.com/raphaeltm/simple-agent-manager/${commit}/scripts/deploy/installer-protocol.json`,
    ]);
    // The token is only in the container's environment: not its command line, labels,
    // stored job records, public status, the private bucket's job state or any log.
    const status = await (
      await w.deploy.builder.fetch(
        new Request('https://builder/status', {
          headers: { Authorization: 'Bearer builder-control' },
        })
      )
    ).text();
    const elsewhere = JSON.stringify([
      start.entrypoint,
      start.labels,
      [...w.deploy.memory.values],
      [...w.coordinatorMemory.values],
      status,
      w.r2.put.mock.calls as unknown[],
      logs.map((spy) => spy.mock.calls),
      await w.page(),
    ]);
    expect(elsewhere).not.toContain(token.plaintext);
    expect(elsewhere).not.toContain('99999999');
    // Once the container reports prepared source, the token is revoked.
    w.deploy.report({
      state: 'running',
      checkpoint: {
        schemaVersion: 1,
        fingerprint: 'e'.repeat(64),
        completed: [],
        status: 'running',
        activePhase: 'preflight',
      },
    });
    await w.deploy.builder.alarm();
    expect(token.revoked).toBe(true);
    expect(w.deploy.memory.values.get('job')).not.toHaveProperty('sourceTokenId');
    // A completed build says where its source came from.
    w.deploy.report({ state: 'completed' });
    await w.deploy.builder.alarm();
    expect(flat(await w.page())).toContain('The last build cloned it from the internal repo.');
  });

  it('builds a commit the internal repo does not hold yet from GitHub, and starts a sync', async () => {
    const w = await world();
    w.makeReady();
    expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    w.deploy.report({ state: 'completed' });
    await w.deploy.builder.alarm();
    await w.page();
    await w.coordinator.alarm();
    w.sync.report({
      state: 'completed',
      result: { before: commit, after: commit, pushes: 0, upToDate: true },
    });
    await w.sync.builder.alarm();
    const syncsBefore = w.sync.starts.length;
    // The latest release (`later`) is not in the internal repo: it verifies from GitHub,
    // and the lagging repo gets a sync.
    const preview = await w.request('/update-preview', { go: '1' });
    expect(preview.status).toBe(200);
    expect(flat(await preview.text())).toContain('Review your update');
    expect(w.sync.starts).toHaveLength(syncsBefore + 1);
    // The builder takes the same commit from GitHub rather than refusing it.
    const started = await w.deploy.builder.fetch(
      new Request('https://builder/start', {
        method: 'POST',
        headers: { Authorization: 'Bearer builder-control' },
        body: JSON.stringify({
          jobId: 'f'.repeat(32),
          sourceCommit: later,
          environment: 'production',
          accountId: account,
          zoneId: 'd'.repeat(32),
          zoneName: 'example.com',
          baseDomain: 'sam.example.com',
          prefix: 's123abc',
          ownerEmail: 'owner@example.com',
          workersDev: { action: 'preserve', subdomain: 'account' },
          previousSourceCommit: commit,
        }),
      })
    );
    expect(started.status).toBe(202);
    const env = w.deploy.starts.at(-1)!.env;
    expect(env.SAM_SOURCE_COMMIT).toBe(later);
    expect(env).not.toHaveProperty('SAM_SOURCE_TOKEN');
    expect(w.deploy.memory.values.get('job')).toMatchObject({ sourceOrigin: 'github' });
  });
});

describe('syncing the internal repo', () => {
  async function readyWorld() {
    const w = await world();
    w.makeReady();
    await w.page('/sync', { go: '1' });
    return w;
  }

  it('runs one container job with a write token for the internal repo only, then records the commit and revokes it', async () => {
    const w = await readyWorld();
    expect(w.sync.starts).toHaveLength(1);
    const start = w.sync.starts[0]!;
    const token = w.artifacts.state.tokens.find((t) => t.scope === 'write')!;
    expect(token).toMatchObject({ repo: repoName, ttl: 1020, revoked: false });
    expect(start.env).toMatchObject({
      SAM_SYNC_REMOTE: remote,
      SAM_SYNC_TOKEN: token.plaintext,
      SAM_SYNC_UPSTREAM: 'https://github.com/raphaeltm/simple-agent-manager.git',
      SAM_SYNC_BRANCH: 'main',
      SAM_SYNC_MAX_PUSH_BYTES: String(48 * 1024 * 1024),
      SAM_SYNC_MAX_PUSH_OBJECTS: '40000',
    });
    expect(
      JSON.stringify([start.entrypoint, start.labels, [...w.sync.memory.values]])
    ).not.toContain(token.plaintext);
    // The deployment builder never ran it: sync has its own instance.
    expect(w.deploy.starts).toHaveLength(0);
    expect(flat(await w.page())).toContain('A sync is running.');
    w.sync.report({
      state: 'completed',
      result: { before: commit, upstream: later, after: later, pushes: 2 },
    });
    await w.sync.builder.alarm();
    const html = flat(await w.page());
    expect(html).toMatch(/Last synced \d{4}-\d\d-\d\d \d\d:\d\d UTC at bbbbbbbbbbbb\./);
    expect(html).toContain('Sync now');
    expect(token.revoked).toBe(true);
    expect(w.repo()).toMatchObject({ lastSyncedCommit: later });
  });

  for (const [failure, sentence] of [
    ['commit-too-large', 'one file in GitHub main’s history is larger than a single push allows'],
    ['push-rejected', 'the internal repo refused a push'],
  ] as const)
    it(`shows a ${failure} sync failure on the service page`, async () => {
      const w = await readyWorld();
      w.sync.report({ state: 'failed', failure: { reason: failure }, result: { before: commit } });
      await w.sync.builder.alarm();
      const html = flat(await w.page());
      expect(html).toContain(sentence);
      expect(html).toContain('Not synced yet.');
      expect(w.artifacts.state.tokens.every((t) => t.revoked)).toBe(true);
    });

  it('records a partial sync that reached its deadline as progress', async () => {
    const w = await readyWorld();
    w.sync.report({ state: 'running', result: { before: commit, after: later, pushes: 1 } });
    await w.sync.builder.alarm();
    const job = w.sync.memory.values.get('sync') as { deadline: number };
    w.sync.memory.values.set('sync', { ...job, deadline: Date.now() - 1 });
    await w.sync.builder.alarm();
    const html = flat(await w.page());
    expect(html).toContain(
      'failed: the sync job reached its time limit. The next sync continues from where it stopped.'
    );
    expect(w.repo()).toMatchObject({ lastSyncedCommit: later });
  });

  it('never runs beside a deployment: a sync waits for a build, and a build stops a sync', async () => {
    const w = await world();
    w.makeReady();
    await w.page();
    expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    await w.page('/sync', { go: '1' });
    expect(w.sync.starts).toHaveLength(0);
    // The deployment finishes; a sync runs; then a retry of a build stops that sync first.
    w.deploy.report({ state: 'failed', failure: { step: 'bootstrap', code: 1 } });
    await w.deploy.builder.alarm();
    await w.page('/sync', { go: '1' });
    expect(w.sync.starts).toHaveLength(1);
    w.builderCalls.length = 0;
    await w.request('/resume', { go: '1' });
    const cancel = w.builderCalls.indexOf('source-sync /sync/cancel');
    const resume = w.builderCalls.indexOf('installation /resume');
    expect(cancel).toBeGreaterThanOrEqual(0);
    expect(resume).toBeGreaterThan(cancel);
    expect(w.sync.container.destroy).toHaveBeenCalled();
    expect(flat(await w.page())).toContain('the sync was stopped for a deployment');
  });

  it('schedules itself: the owner’s first visit arms the alarm, and a due alarm starts a sync', async () => {
    const w = await world();
    // Anonymous and unauthenticated requests never arm it.
    await w.coordinator.fetch(new Request(target + '/'));
    expect(w.coordinatorMemory.alarm()).toBeNull();
    await w.request('/');
    expect(w.coordinatorMemory.alarm()).toBeTypeOf('number');
    w.makeReady();
    await w.coordinator.alarm();
    expect(w.sync.starts).toHaveLength(1);
    const record = w.repo() as { nextSyncAt: number };
    expect(record.nextSyncAt).toBeGreaterThan(Date.now() + 23 * 3600000);
    // Not due again until the interval has passed.
    w.sync.report({
      state: 'completed',
      result: { before: commit, after: commit, pushes: 0, upToDate: true },
    });
    await w.sync.builder.alarm();
    await w.coordinator.alarm();
    expect(w.sync.starts).toHaveLength(1);
    expect(w.coordinatorMemory.alarm()).toBeGreaterThan(Date.now());
  });

  it('keeps a token it could not revoke and revokes it on a later check', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = await readyWorld();
    const token = w.artifacts.state.tokens.find((t) => t.scope === 'write')!;
    w.artifacts.state.failRevokes = 1;
    w.sync.report({ state: 'completed', result: { before: commit, after: commit, pushes: 0 } });
    await w.sync.builder.alarm();
    expect(token.revoked).toBe(false);
    expect(w.sync.memory.values.get('sync')).toMatchObject({
      status: 'completed',
      tokenId: token.id,
    });
    expect(w.sync.memory.alarm()).toBeTypeOf('number');
    // The failure is logged by token ID only.
    expect(JSON.stringify(errors.mock.calls)).toContain(token.id);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(token.plaintext);
    await w.sync.builder.alarm();
    expect(token.revoked).toBe(true);
    expect(w.sync.memory.values.get('sync')).not.toHaveProperty('tokenId');
    expect(w.sync.memory.alarm()).toBeNull();
  });

  it('retries stopping a sync container whose destroy failed', async () => {
    const w = await readyWorld();
    w.sync.container.destroy.mockRejectedValueOnce(new Error('transient'));
    w.sync.report({ state: 'completed', result: { before: commit, after: commit, pushes: 0 } });
    await w.sync.builder.alarm();
    expect(w.sync.memory.values.get('sync')).toMatchObject({ status: 'completed', stopping: true });
    expect(w.sync.memory.alarm()).toBeTypeOf('number');
    await w.sync.builder.alarm();
    expect(w.sync.memory.values.get('sync')).not.toHaveProperty('stopping');
    expect(w.artifacts.state.tokens.every((t) => t.revoked)).toBe(true);
    expect(await w.sync.container.inspect()).toBeNull();
  });

  it('backs off for an hour when a scheduled sync cannot reach the builder', async () => {
    const w = await world();
    w.makeReady();
    await w.request('/');
    const builder = w.env.BUILDER as {
      get: (id: string) => { fetch: (r: Request) => Promise<Response> };
    };
    const real = builder.get;
    builder.get = () => ({
      fetch: async () => {
        throw new Error('unreachable');
      },
    });
    await w.coordinator.alarm();
    builder.get = real;
    const record = w.repo() as { nextSyncAt: number };
    expect(record.nextSyncAt).toBeGreaterThan(Date.now() + 50 * 60000);
    expect(record.nextSyncAt).toBeLessThan(Date.now() + 70 * 60000);
    expect(w.coordinatorMemory.alarm()).toBeGreaterThan(Date.now() + 50 * 60000);
    expect(w.sync.starts).toHaveLength(0);
  });
});

it('refuses an internal-repo commit GitHub does not know, while the internal repo mirrors GitHub', async () => {
  const w = await world();
  w.makeReady([commit]);
  const fetchStub = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith('https://raw.githubusercontent.com/') && init?.method === 'HEAD'
        ? new Response(null, { status: 404 })
        : fetchStub(input, init)
    )
  );
  const response = await w.deploy.builder.fetch(
    new Request('https://builder/start', {
      method: 'POST',
      headers: { Authorization: 'Bearer builder-control' },
      body: JSON.stringify({
        jobId: 'f'.repeat(32),
        sourceCommit: commit,
        environment: 'production',
        accountId: account,
        zoneId: 'd'.repeat(32),
        zoneName: 'example.com',
        baseDomain: 'sam.example.com',
        prefix: 's123abc',
        ownerEmail: 'owner@example.com',
        workersDev: { action: 'preserve', subdomain: 'account' },
      }),
    })
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: 'SOURCE_NOT_SUPPORTED',
    reason: 'unsupported-source',
  });
  expect(w.deploy.starts).toHaveLength(0);
});

it('verifies from GitHub when the internal repo cannot be read during verification', async () => {
  const w = await world();
  w.makeReady([commit]);
  const fetchStub = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes('/artifacts/') && String(input).includes('/file?')
        ? new Response('unavailable', { status: 503 })
        : fetchStub(input, init)
    )
  );
  expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
  expect(w.deploy.starts).toHaveLength(1);
  // The protocol was read from GitHub instead; the clone still prefers the internal repo.
  expect(
    w.githubReads.some((read) => read.startsWith('GET https://raw.githubusercontent.com/'))
  ).toBe(true);
  expect(w.deploy.starts[0]!.env.SAM_SOURCE_COMMIT).toBe(commit);
});
