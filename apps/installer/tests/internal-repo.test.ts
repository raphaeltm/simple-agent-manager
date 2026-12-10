// The installation's internal Artifacts repo, end to end through the real coordinator and
// builder Durable Object code: creation, the GitHub fallback, sync jobs and builds that
// clone from the internal repo. Only Cloudflare's API and the containers are stand-ins.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { digest } from '../src/security';
import { fakeArtifacts } from './internal-repo-fixture';
import { service } from './service-under-test';
import { supportedProtocol, supportedSourceFetch } from './source-policy-fixture';

const Coordinator = service.MaintenanceCoordinator as unknown as new (
  state: unknown,
  env: Record<string, unknown>
) => { fetch(request: Request): Promise<Response>; alarm(): Promise<void> };
const Builder = service.InstallationBuilder as unknown as new (
  ctx: unknown,
  env: Record<string, unknown>
) => { fetch(request: Request): Promise<Response>; alarm(): Promise<void> };

const target = 'https://owner.example.workers.dev',
  installer = 'https://install.example.com',
  account = 'c'.repeat(32),
  serviceName = 'sam-maintenance-0123456789abcdef',
  repoName = serviceName + '-source',
  commit = 'a'.repeat(40),
  later = 'b'.repeat(40),
  remote = `https://${account}.artifacts.cloudflare.net/git/default/${repoName}.git`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function memoryStorage() {
  const values = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string, value: unknown) => {
      values.set(key, structuredClone(value));
    },
    delete: async (key: string) => values.delete(key),
    transaction: async <T>(action: (s: typeof storage) => Promise<T>) => action(storage),
    getAlarm: async () => alarm,
    setAlarm: async (time: number) => {
      alarm = time;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  };
  return { values, storage, alarm: () => alarm };
}

/** One builder Durable Object instance with its own storage and container. */
function builderInstance(env: Record<string, unknown>) {
  const memory = memoryStorage();
  let info: { labels: Record<string, string> } | null = null;
  let nonce = '';
  let progress: Record<string, unknown> = { state: 'running' };
  const starts: { env: Record<string, string>; entrypoint: string[]; labels: unknown }[] = [];
  const container = {
    start: vi.fn(
      (start: {
        env: Record<string, string>;
        entrypoint: string[];
        labels: Record<string, string>;
      }) => {
        nonce = start.env.SAM_JOB_NONCE ?? '';
        info = { labels: start.labels };
        starts.push(start);
      }
    ),
    destroy: vi.fn(async () => {
      info = null;
    }),
    inspect: vi.fn(async () => info),
    getTcpPort: vi.fn(() => ({
      fetch: async (_url: string, init?: RequestInit) =>
        new Headers(init?.headers).get('Authorization') === 'Bearer ' + nonce
          ? Response.json(progress)
          : new Response(null, { status: 403 }),
    })),
  };
  const builder = new Builder({ storage: memory.storage, container }, env);
  return {
    builder,
    memory,
    container,
    starts,
    report(value: Record<string, unknown>) {
      progress = value;
    },
  };
}

async function world(options: { permission?: 'ok' | 'forbidden' | 'no-product' } = {}) {
  const artifacts = fakeArtifacts(account);
  artifacts.state.mode = options.permission ?? 'ok';
  const githubReads: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (artifacts.handles(url)) return artifacts.handle(url, init);
      if (url.includes('/releases/latest')) return Response.json({ tag_name: 'v2026.12.11' });
      if (url.includes('/commits/v2026.12.11')) return Response.json({ sha: later });
      githubReads.push((init?.method ?? 'GET') + ' ' + url);
      return supportedSourceFetch(input, init);
    })
  );
  const r2 = {
    put: vi.fn(async () => {}),
    get: vi.fn(async () => null),
    delete: vi.fn(async () => {}),
  };
  const env: Record<string, unknown> = {
    INSTALLER_ORIGIN: installer,
    OWNER_KEY_HASH: await digest('claim-key'),
    CLAIM_EXPIRES: String(Date.now() + 60000),
    INSTALLATION_ID: serviceName,
    CF_ACCOUNT_ID: account,
    SAM_ARTIFACTS_BUCKET: 'sam-build-test',
    BUILDER_CONTROL_SECRET: 'builder-control',
    CF_API_TOKEN: 'private-deployment-token',
    CF_RUNTIME_API_TOKEN: 'private-runtime-token',
    R2_ACCESS_KEY_ID: 'private-r2-id',
    R2_SECRET_ACCESS_KEY: 'private-r2-secret',
    PULUMI_CONFIG_PASSPHRASE: 'private-passphrase',
    BUILDER_ARTIFACTS: r2,
    INSTALLATION_CONFIG: JSON.stringify({
      accountId: account,
      zoneId: 'd'.repeat(32),
      zoneName: 'example.com',
      baseDomain: 'sam.example.com',
      ownerEmail: 'owner@example.com',
      sourceCommit: commit,
      workersDev: { action: 'preserve', subdomain: 'account' },
    }),
  };
  const deploy = builderInstance(env);
  const sync = builderInstance(env);
  const builderCalls: string[] = [];
  env.BUILDER = {
    idFromName: (name: string) => name,
    get: (id: string) => ({
      fetch: (request: Request) => {
        builderCalls.push(id + ' ' + new URL(request.url).pathname);
        return (id === 'source-sync' ? sync : deploy).builder.fetch(request);
      },
    }),
  };
  const coordinatorMemory = memoryStorage();
  const coordinator = new Coordinator({ storage: coordinatorMemory.storage }, env);
  const claim = await coordinator.fetch(
    new Request(target + '/claim', {
      method: 'POST',
      headers: { Origin: installer },
      body: new URLSearchParams({ key: 'claim-key' }),
    })
  );
  const cookie = claim.headers.get('Set-Cookie')!.split(';')[0]!;
  const request = (path: string, body?: Record<string, string>) =>
    coordinator.fetch(
      new Request(target + path, {
        method: body ? 'POST' : 'GET',
        headers: { Cookie: cookie, ...(body ? { Origin: target } : {}) },
        body: body ? new URLSearchParams(body) : undefined,
      })
    );
  const page = async (path = '/', body?: Record<string, string>) => {
    const response = await request(path, body);
    return body ? (await request('/')).text() : response.text();
  };
  return {
    artifacts,
    githubReads,
    env,
    deploy,
    sync,
    r2,
    coordinator,
    coordinatorMemory,
    builderCalls,
    request,
    page,
    repo: () => coordinatorMemory.values.get('internalRepo') as Record<string, unknown> | undefined,
    makeReady(commits = [commit]) {
      artifacts.ready(repoName, commits, JSON.stringify(supportedProtocol));
    },
  };
}
const flat = (html: string) =>
  html
    .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');

describe('the internal repo', () => {
  it('is created once, by importing GitHub main with its full history, and followed while it imports', async () => {
    const w = await world();
    expect(flat(await w.page())).toContain(`Importing GitHub main into ${repoName}`);
    expect(w.artifacts.state.imports).toEqual([
      {
        name: repoName,
        // No depth: builds refuse a shallow clone (internal-repo.ts, importInternalRepo).
        body: { url: 'https://github.com/raphaeltm/simple-agent-manager.git', branch: 'main' },
      },
    ]);
    // A forced re-check (the owner's button, the alarm) sees the import running: no second import.
    await w.page('/sync', { go: '1' });
    await w.coordinator.alarm();
    expect(w.artifacts.state.imports).toHaveLength(1);
    expect(w.repo()).toMatchObject({ name: repoName, status: 'importing' });
    // The import finishes: the next check reports it ready and runs its first sync.
    w.makeReady();
    await w.coordinator.alarm();
    const html = flat(await w.page());
    expect(html).toContain(`Builds use ${repoName}, this installation’s own copy of GitHub main.`);
    expect(html).toContain('A sync is running.');
    expect(w.sync.starts).toHaveLength(1);
    expect(w.artifacts.state.imports).toHaveLength(1);
    // The service's own Cloudflare answers never reach the page or storage as tokens.
    expect(JSON.stringify([...w.coordinatorMemory.values])).not.toContain(
      'import-token-never-kept'
    );
  });

  it('reports an import that never finishes and imports again on request', async () => {
    const w = await world();
    await w.page();
    const record = w.repo()!;
    w.coordinatorMemory.values.set('internalRepo', {
      ...record,
      importStartedAt: Date.now() - 3 * 3600000,
    });
    await w.coordinator.alarm();
    const html = flat(await w.page());
    expect(html).toContain(
      'Internal repo unavailable: the import from GitHub did not finish. Builds use GitHub, as before.'
    );
    expect(html).toContain('Retry import');
    expect(w.artifacts.state.deletes).toEqual([]);
    await w.page('/sync', { go: '1' });
    expect(w.artifacts.state.deletes).toEqual([repoName]);
    expect(w.artifacts.state.imports).toHaveLength(2);
    expect(w.repo()).toMatchObject({ status: 'importing' });
  });

  for (const [permission, reason] of [
    ['forbidden', "this service's Cloudflare token lacks the Artifacts permission"],
    ['no-product', 'this Cloudflare account does not offer Artifacts'],
  ] as const)
    it(`falls back to GitHub, and says why, when ${permission === 'forbidden' ? 'the token lacks the permission' : 'the account lacks Artifacts'}`, async () => {
      const w = await world({ permission });
      expect(flat(await w.page())).toContain(
        `Internal repo unavailable: ${reason}. Builds use GitHub, as before.`
      );
      expect(w.artifacts.state.imports).toHaveLength(0);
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
    [
      'not-fast-forward',
      "the internal repo's main is not an ancestor of GitHub main, so it was left unchanged",
    ],
    [
      'commit-too-large',
      'one commit is larger than a single push allows (64 MiB or 50,000 objects)',
    ],
  ] as const)
    it(`shows a ${failure} sync failure on the service page`, async () => {
      const w = await readyWorld();
      w.sync.report({ state: 'failed', failure: { reason: failure }, result: { before: commit } });
      await w.sync.builder.alarm();
      const html = flat(await w.page());
      expect(html).toContain(sentence);
      expect(html).toContain('Not synced since it was imported.');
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
      'the sync job reached its time limit; the next sync continues from where it stopped'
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
