import { afterEach, describe, expect, it, vi } from 'vitest';

import { digest } from '../src/security';
import { service } from './service-under-test';
import { releaseAt, supportedProtocol, supportedSourceFetch } from './source-policy-fixture';

const Coordinator = service.MaintenanceCoordinator as unknown as new (
  state: unknown,
  env: Record<string, unknown>
) => { fetch(request: Request): Promise<Response>; alarm(): Promise<void> };
const target = 'https://owner.example.workers.dev',
  installer = 'https://install.example.com';
const original = 'a'.repeat(40),
  updated = 'b'.repeat(40);
async function fixture() {
  const values = new Map<string, unknown>();
  const storage = {
    async get(key: string) {
      return structuredClone(values.get(key));
    },
    async put(key: string, value: unknown) {
      values.set(key, structuredClone(value));
    },
    async delete(key: string) {
      return values.delete(key);
    },
    async transaction<T>(action: (s: typeof storage) => Promise<T>): Promise<T> {
      return action(storage);
    },
  };
  let job: Record<string, unknown> = { status: 'idle' };
  let dropStartResponse = false;
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  const builderFetch = vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    const body =
      request.method === 'POST' ? ((await request.json()) as Record<string, unknown>) : undefined;
    calls.push({ path, body });
    if (path === '/status' || path === '/job') return Response.json(job);
    if (path === '/result')
      return Response.json({
        appUrl: 'https://app.sam.example.com',
        setupToken: 'private-setup-token-for-owner',
      });
    if (path === '/start')
      job = { status: 'running', jobId: body!.jobId, sourceCommit: body!.sourceCommit };
    if (path === '/start' && dropStartResponse) {
      dropStartResponse = false;
      return Response.json({ error: 'lost response after acceptance' }, { status: 503 });
    }
    return Response.json({ ok: true });
  });
  const env: Record<string, unknown> = {
    INSTALLER_ORIGIN: installer,
    OWNER_KEY_HASH: await digest('claim-key'),
    CLAIM_EXPIRES: String(Date.now() + 60000),
    CF_ACCOUNT_ID: 'c'.repeat(32),
    BUILDER_CONTROL_SECRET: 'builder-control',
    // Retries without waiting: retry timing has its own tests (github-read.test.ts).
    GITHUB_READ_BACKOFF_MS: '0',
    INSTALLATION_CONFIG: JSON.stringify({
      accountId: 'c'.repeat(32),
      zoneId: 'd'.repeat(32),
      zoneName: 'example.com',
      baseDomain: 'sam.example.com',
      ownerEmail: 'owner@example.com',
      sourceCommit: original,
    }),
    BUILDER: { idFromName: () => 'installation', get: () => ({ fetch: builderFetch }) },
  };
  const service = new Coordinator({ storage }, env);
  const claim = await service.fetch(
    new Request(target + '/claim', {
      method: 'POST',
      headers: { Origin: installer },
      body: new URLSearchParams({ key: 'claim-key' }),
    })
  );
  const cookie = claim.headers.get('Set-Cookie')!.split(';')[0]!;
  const claimHtml = await claim.text();
  const recovery = /<code>([a-f0-9]{64})<\/code>/.exec(claimHtml)![1]!;
  const request = (
    path: string,
    body?: Record<string, string>,
    authenticated = true,
    origin = target
  ) =>
    service.fetch(
      new Request(target + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          ...(authenticated ? { Cookie: cookie } : {}),
          ...(body ? { Origin: origin } : {}),
        },
        body: body ? new URLSearchParams(body) : undefined,
      })
    );
  /**
   * What the owner sees once the alarm has run: the coordinator alarm reconciles the job (the
   * real trigger since page views stopped doing it), then every section of the dashboard.
   */
  const view = async () => {
    await service.alarm();
    const parts = await Promise.all(
      ['overview', 'source', 'agents', 'settings'].map((name) =>
        service.fetch(
          new Request(target + '/sections/' + name, {
            headers: { Cookie: cookie, 'X-SAM-Section': '1' },
          })
        )
      )
    );
    const html = (await Promise.all(parts.map((part) => part.text()))).join('');
    return new Response(html, { status: Math.max(...parts.map((part) => part.status)) });
  };
  return {
    view,
    values,
    claimHtml,
    recovery,
    env,
    calls,
    request,
    loseNextStartResponse() {
      dropStartResponse = true;
    },
    setJob(value: Record<string, unknown>) {
      job = value;
    },
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
describe('authenticated maintenance deployment jobs', () => {
  it('requires owner authentication, same-origin mutation and explicit install approval', async () => {
    const f = await fixture();
    expect((await f.request('/deploy', { confirmed: 'yes' }, false)).status).toBe(401);
    expect(
      (await f.request('/deploy', { confirmed: 'yes' }, true, 'https://attacker.example')).status
    ).toBe(403);
    expect((await f.request('/deploy', {})).status).toBe(409);
    expect(f.calls.some((call) => call.path === '/start')).toBe(false);
    expect((await f.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    expect((await f.request('/deploy', { confirmed: 'yes' })).status).toBe(409);
  });
  it('pins owner identity from the durable manifest rather than changed environment config', async () => {
    const f = await fixture();
    await f.view();
    const config = JSON.parse(f.env.INSTALLATION_CONFIG as string);
    f.env.INSTALLATION_CONFIG = JSON.stringify({ ...config, ownerEmail: 'other@example.com' });
    await f.request('/deploy', { confirmed: 'yes' });
    expect(f.calls.find((call) => call.path === '/start')!.body!.ownerEmail).toBe(
      'owner@example.com'
    );
  });
  it('keeps setup credentials private and only reveals them after completion', async () => {
    const f = await fixture();
    expect((await f.request('/setup', {}, false)).status).toBe(401);
    expect((await f.request('/setup', {})).status).toBe(409);
    await f.request('/deploy', { confirmed: 'yes' });
    const initialJobId = f.calls.find((call) => call.path === '/start')!.body!.jobId;
    f.setJob({ status: 'completed', sourceCommit: original, jobId: initialJobId });
    const page = await f.view();
    const ready = await page.text();
    expect(ready).not.toContain('private-setup-token-for-owner');
    expect(ready).toContain('SAM is live');
    const setup = await f.request('/setup', {});
    const handoff = await setup.text();
    expect(handoff).toContain('private-setup-token-for-owner');
    // The instruction leads straight into the token and the button that carries it.
    expect(handoff).toMatch(
      /Open your instance and enter this setup token\.<\/p><div class="recovery-row"><span id="setup-token-value"><code>private-setup-token-for-owner<\/code>/
    );
    expect(handoff).toContain('/setup#token=private-setup-token-for-owner"');
    expect(setup.headers.get('Cache-Control')).toBe('no-store');
  });
  it('requires a nonexpired one-use update approval for the exact selected release', async () => {
    const f = await fixture();
    await f.request('/deploy', { confirmed: 'yes' });
    const initialJobId = f.calls.find((call) => call.path === '/start')!.body!.jobId;
    f.setJob({ status: 'completed', sourceCommit: original, jobId: initialJobId });
    await f.view();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const release = releaseAt(url, updated);
        if (release) return release;
        return supportedSourceFetch(input, init);
      })
    );
    const preview = await f.request('/update-preview', {});
    const approval = /name="approval" value="([a-f0-9]{64})"/.exec(await preview.text())![1]!;
    expect((await f.request('/update', { approval: 'wrong' })).status).toBe(409);
    expect((await f.request('/update', { approval })).status).toBe(303);
    const start = f.calls.filter((call) => call.path === '/start').at(-1)!.body!;
    expect(start.sourceCommit).toBe(updated);
    expect(start.previousSourceCommit).toBe(original);
    expect(start.ownerEmail).toBe('owner@example.com');
    f.setJob({ status: 'completed', sourceCommit: updated, jobId: start.jobId });
    expect((await f.request('/update', { approval })).status).toBe(409);
  });
  it('does not resume an old builder job after a newer approved request was durably recorded', async () => {
    const f = await fixture();
    await f.view();
    const manifest = f.values.get('installation') as Record<string, unknown>;
    manifest.requestedJobId = 'f'.repeat(32);
    (manifest.config as Record<string, unknown>).sourceCommit = updated;
    f.values.set('installation', manifest);
    f.setJob({ status: 'failed', sourceCommit: original, jobId: 'e'.repeat(32) });
    expect((await f.request('/resume', {})).status).toBe(409);
    expect(f.calls.some((call) => call.path === '/resume')).toBe(false);
  });
  it('does not promote unrelated completed builder output into the installation manifest', async () => {
    const f = await fixture();
    await f.view();
    const manifest = f.values.get('installation') as Record<string, unknown>;
    manifest.requestedJobId = 'f'.repeat(32);
    f.values.set('installation', manifest);
    f.setJob({ status: 'completed', sourceCommit: updated, jobId: 'e'.repeat(32) });
    await f.view();
    expect(
      (f.values.get('installation') as Record<string, unknown>).lastSuccessfulCommit
    ).toBeUndefined();
  });
});

it('reconciles a lost start response against the exact durably approved job without launching another job', async () => {
  const f = await fixture();
  f.loseNextStartResponse();
  expect((await f.request('/deploy', { confirmed: 'yes' })).status).toBe(500);
  const manifest = f.values.get('installation') as {
    requestedJob: { id: string; config: { sourceCommit: string }; accepted: boolean };
  };
  const approvedId = manifest.requestedJob.id;
  expect(manifest.requestedJob.config.sourceCommit).toBe(original);
  expect((await f.view()).status).toBe(200);
  expect(f.calls.filter((call) => call.path === '/start')).toHaveLength(1);
  const recovered = f.values.get('installation') as typeof manifest;
  expect(recovered.requestedJob.id).toBe(approvedId);
  expect(recovered.requestedJob.accepted).toBe(true);
});

it('shows real installation controls after claiming or recovering a configured service', async () => {
  const f = await fixture();
  expect(f.claimHtml).not.toContain('version updates are not connected yet');
  expect(f.claimHtml).toContain('href="/">Continue to installation controls');
  const recovered = await f.request('/recover', { recovery: f.recovery }, false);
  expect(recovered.status).toBe(200);
  const html = await recovered.text();
  expect(html).not.toContain('version updates are not connected yet');
  expect(html).toContain('href="/">Continue to installation controls');
});

it('recognizes completion before processing another stale first-install submission', async () => {
  const f = await fixture();
  await f.request('/deploy', { confirmed: 'yes' });
  const start = f.calls.find((call) => call.path === '/start')!.body!;
  f.setJob({ status: 'completed', sourceCommit: original, jobId: start.jobId });
  expect((await f.request('/deploy', { confirmed: 'yes' })).status).toBe(409);
  expect(f.calls.filter((call) => call.path === '/start')).toHaveLength(1);
});

it('does not send cancellation to a completed approved job', async () => {
  const f = await fixture();
  await f.request('/deploy', { confirmed: 'yes' });
  const start = f.calls.find((call) => call.path === '/start')!.body!;
  f.setJob({ status: 'completed', sourceCommit: original, jobId: start.jobId });
  await f.request('/cancel', {});
  expect(f.calls.filter((call) => call.path === '/cancel')).toHaveLength(0);
});

it('cancels a crash-persisted approval before starting compute and resumes exactly that approved job', async () => {
  const f = await fixture();
  await f.view();
  const manifest = f.values.get('installation') as Record<string, unknown>;
  const id = 'f'.repeat(32);
  const config = {
    ...(manifest.config as Record<string, unknown>),
    prefix: 's123456',
    environment: 'production',
    jobId: id,
  };
  manifest.requestedJobId = id;
  manifest.requestedJob = { id, config, accepted: false };
  f.values.set('installation', manifest);
  expect((await f.request('/cancel', {})).status).toBe(303);
  expect(f.calls.filter((call) => call.path === '/start')).toHaveLength(0);
  expect(f.calls.filter((call) => call.path === '/cancel')).toHaveLength(0);
  const cancelled = f.values.get('installation') as {
    requestedJob: { cancelledBeforeStart?: boolean; config: unknown };
  };
  expect(cancelled.requestedJob.cancelledBeforeStart).toBe(true);
  expect(cancelled.requestedJob.config).toEqual(config);
  const panel = await f.view();
  expect(await panel.text()).toContain('Build cancelled');
  expect(f.calls.filter((call) => call.path === '/start')).toHaveLength(0);
  expect((await f.request('/resume', {})).status).toBe(303);
  const starts = f.calls.filter((call) => call.path === '/start');
  expect(starts).toHaveLength(1);
  expect(starts[0]!.body).toEqual(config);
  expect(
    (f.values.get('installation') as typeof cancelled).requestedJob.cancelledBeforeStart
  ).toBeUndefined();
});

it('cancels a matching accepted job despite losing its start response without launching another job', async () => {
  const f = await fixture();
  f.loseNextStartResponse();
  expect((await f.request('/deploy', { confirmed: 'yes' })).status).toBe(500);
  const saved = f.values.get('installation') as {
    requestedJob: { accepted: boolean; cancelledBeforeStart?: boolean };
  };
  expect(saved.requestedJob.accepted).toBe(false);
  expect((await f.request('/cancel', {})).status).toBe(303);
  expect(f.calls.filter((call) => call.path === '/start')).toHaveLength(1);
  expect(f.calls.filter((call) => call.path === '/cancel')).toHaveLength(1);
  const reconciled = f.values.get('installation') as typeof saved;
  expect(reconciled.requestedJob.accepted).toBe(true);
  expect(reconciled.requestedJob.cancelledBeforeStart).toBeUndefined();
});

it('never cancels an unrelated active builder while cancelling an unaccepted queued approval', async () => {
  const f = await fixture();
  await f.view();
  const manifest = f.values.get('installation') as Record<string, unknown>;
  const id = 'f'.repeat(32);
  manifest.requestedJob = {
    id,
    config: { ...(manifest.config as Record<string, unknown>), jobId: id },
    accepted: false,
  };
  f.values.set('installation', manifest);
  f.setJob({ status: 'running', sourceCommit: updated, jobId: 'e'.repeat(32) });
  expect((await f.request('/cancel', {})).status).toBe(303);
  expect(f.calls.filter((call) => ['/cancel', '/start'].includes(call.path))).toHaveLength(0);
  await f.view();
  expect(f.calls.filter((call) => ['/cancel', '/start'].includes(call.path))).toHaveLength(0);
});

it.each(['behind', 'diverged', 'manifest', 'protocol', 'capability', 'engine', 'unavailable'])(
  'rejects %s release candidates before approval without changing the installed manifest',
  async (problem) => {
    const f = await fixture();
    await f.request('/deploy', { confirmed: 'yes' });
    const id = f.calls.find((call) => call.path === '/start')!.body!.jobId;
    f.setJob({ status: 'completed', sourceCommit: original, jobId: id });
    await f.view();
    const before = structuredClone(f.values.get('installation'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const release = releaseAt(url, updated);
        if (release) return release;
        if (url.includes('/compare/') && ['behind', 'diverged'].includes(problem))
          return Response.json({ status: problem, ahead_by: 1, behind_by: 1 });
        if (problem === 'unavailable') throw new Error('network unavailable');
        if (problem === 'manifest' && url.endsWith('/installer-protocol.json'))
          return new Response(null, { status: 404 });
        if (url.endsWith('/installer-protocol.json'))
          return Response.json({
            ...supportedProtocol,
            ...(problem === 'protocol'
              ? { protocolVersion: 999 }
              : problem === 'capability'
                ? { capabilities: [] }
                : {}),
          });
        if (problem === 'engine' && url.endsWith('/installer-engine-cli.ts'))
          return new Response(null, { status: 404 });
        return supportedSourceFetch(input, init);
      })
    );
    expect((await f.request('/update-preview', {})).status).toBe(
      problem === 'unavailable' ? 502 : 409
    );
    expect(f.values.get('installation')).toEqual(before);
    expect(f.calls.filter((call) => call.path === '/start')).toHaveLength(1);
  }
);

it('revalidates immutable update source before consuming approval and preserves it on rejection', async () => {
  const f = await fixture();
  await f.request('/deploy', { confirmed: 'yes' });
  const id = f.calls.find((call) => call.path === '/start')!.body!.jobId;
  f.setJob({ status: 'completed', sourceCommit: original, jobId: id });
  await f.view();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const release = releaseAt(url, updated);
      if (release) return release;
      return supportedSourceFetch(input, init);
    })
  );
  const preview = await f.request('/update-preview', {});
  const approval = /name="approval" value="([a-f0-9]{64})"/.exec(await preview.text())![1]!;
  const before = structuredClone(f.values.get('installation'));
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ status: 'diverged', ahead_by: 2, behind_by: 2 }))
  );
  expect((await f.request('/update', { approval })).status).toBe(409);
  expect(f.values.get('installation')).toEqual(before);
  expect(f.calls.filter((call) => call.path === '/start')).toHaveLength(1);
});

it('tells the owner which setup step stopped a failed build', async () => {
  const f = await fixture();
  expect((await f.request('/deploy', { confirmed: 'yes' })).status).toBeLessThan(400);
  const manifest = f.values.get('installation') as { requestedJob: { id: string } };
  f.setJob({
    status: 'failed',
    sourceCommit: original,
    jobId: manifest.requestedJob.id,
    failure: { step: 'source', reason: 'Source storage request failed (HTTP 403)' },
  });
  const html = await (await f.view()).text();
  expect(html).toContain('Installation needs attention');
  expect(html).toContain(
    'Stopped while preparing the approved source: Source storage request failed (HTTP 403).'
  );
  f.setJob({
    status: 'failed',
    sourceCommit: original,
    jobId: manifest.requestedJob.id,
    failure: { step: 'bootstrap', code: 2 },
  });
  expect(await (await f.view()).text()).toContain('Stopped while setting up the build (exit 2).');
});

it('shows build progress as ordered stages that refresh themselves', async () => {
  const f = await fixture();
  expect((await f.request('/deploy', { confirmed: 'yes' })).status).toBeLessThan(400);
  const manifest = f.values.get('installation') as { requestedJob: { id: string } };
  f.setJob({
    status: 'running',
    sourceCommit: original,
    jobId: manifest.requestedJob.id,
    startedAt: Date.UTC(2026, 10, 6, 23, 39),
    checkpoint: {
      schemaVersion: 1,
      fingerprint: 'e'.repeat(64),
      completed: ['preflight'],
      status: 'running',
      activePhase: 'codex-source-build',
    },
  });
  const response = await f.view();
  const html = await response.text();
  // Refresh timing lives client-side (in the CSP-hashed script) so an open
  // disclosure or an in-progress edit can suppress it; the server only ever
  // advertises the interval via the section's data attribute, never an HTTP header
  // that would force a full navigation regardless of in-page state.
  expect(response.headers.get('Refresh')).toBeNull();
  expect(html).toContain('<div class="svc-section" data-refresh="15"');
  expect(html).toContain('Step 3 of 13: <strong>Building the agent runtime</strong>');
  expect(html).toContain('Started 23:39 UTC.');
  expect(html).toContain('build-step--done');
  expect(html).toContain('Preparing the approved source');
  expect(html).not.toContain('Refresh progress');
  expect(html).toMatch(/<details class="secondary-actions"><summary>Stop this build<\/summary>/);

  f.setJob({
    status: 'failed',
    sourceCommit: original,
    jobId: manifest.requestedJob.id,
    failure: { step: 'bootstrap', code: 2 },
  });
  const failed = await f.view();
  const failedHtml = await failed.text();
  expect(failed.headers.get('Refresh')).toBeNull();
  // A stopped build refreshes slowly: nothing moves until the owner acts.
  expect(failedHtml).toContain('<div class="svc-section" data-refresh="60" data-attention="1"');
  expect(failedHtml).toContain('build-step--stopped');
});

it('shows the escaped engine output tail for a failed build under technical details', async () => {
  const f = await fixture();
  expect((await f.request('/deploy', { confirmed: 'yes' })).status).toBeLessThan(400);
  const manifest = f.values.get('installation') as { requestedJob: { id: string } };
  f.setJob({
    status: 'failed',
    sourceCommit: original,
    jobId: manifest.requestedJob.id,
    failure: { step: 'bootstrap', code: 1, tail: ['<script>route already exists</script>'] },
  });
  const html = await (await f.view()).text();
  expect(html).toContain('<summary>Technical details</summary>');
  expect(html).toContain('&lt;script&gt;route already exists&lt;/script&gt;');
  expect(html).not.toContain('<script>route already exists');
});

describe('an installation service that took over an existing deployment', () => {
  const adoption = { prefix: 'sam', environment: 'production', stateBucket: 'sam-pulumi-state' };
  async function adopted() {
    const f = await fixture();
    const config = JSON.parse(f.env.INSTALLATION_CONFIG as string);
    f.env.INSTALLATION_CONFIG = JSON.stringify({ ...config, adoption });
    return f;
  }

  it('starts the takeover with the deployment’s own names, only after an unticked confirmation', async () => {
    const f = await adopted();
    const page = await (await f.view()).text();
    expect(page).toContain('Ready to take over');
    // Friction at the decision point: the takeover box is never pre-checked.
    expect(page).toContain(
      '<input name="confirmed" type="checkbox" value="yes" required> Check and take over'
    );
    expect((await f.request('/deploy', {})).status).toBe(409);
    expect((await f.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    const start = f.calls.find((call) => call.path === '/start')!.body!;
    expect(start).toMatchObject({
      prefix: 'sam',
      environment: 'production',
      adoption: { stateBucket: 'sam-pulumi-state', takeover: true },
    });
    // The plan's naming record is not part of the engine job.
    expect(JSON.stringify(start)).not.toContain('"adoption":{"prefix"');
  });

  it('offers no setup handoff, and its updates are not takeovers and need an adoption-capable release', async () => {
    const f = await adopted();
    await f.request('/deploy', { confirmed: 'yes' });
    const initial = f.calls.find((call) => call.path === '/start')!.body!;
    f.setJob({ status: 'completed', sourceCommit: original, jobId: initial.jobId });
    const ready = await (await f.view()).text();
    expect(ready).toContain('Takeover complete');
    // It confirms only what a takeover keeps, and repeats what it reset.
    expect(ready).toContain('Its data, keys and users are as they were.');
    expect(ready).toContain(
      'except container limits and web app build settings that your old deployment set in GitHub: those are now SAM defaults.'
    );
    expect(ready).not.toContain('settings and users are as they were');
    expect(ready).toContain('href="https://app.sam.example.com"');
    expect(ready).not.toContain('action="/setup"');
    const setup = await f.request('/setup', {});
    expect(setup.status).toBe(409);
    expect(await setup.text()).not.toContain('private-setup-token-for-owner');

    let protocol: Record<string, unknown> = { ...supportedProtocol };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const release = releaseAt(url, updated);
        if (release) return release;
        if (url.endsWith('/scripts/deploy/installer-protocol.json')) return Response.json(protocol);
        return supportedSourceFetch(input, init);
      })
    );
    // A release whose engine predates adoption would ignore it and install a second SAM.
    protocol = {
      ...supportedProtocol,
      capabilities: (supportedProtocol.capabilities as string[]).filter((c) => c !== 'adoption'),
    };
    const refused = await f.request('/update-preview', {});
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('does not support this installer protocol');
    protocol = { ...supportedProtocol };
    const preview = await f.request('/update-preview', {});
    const approval = /name="approval" value="([a-f0-9]{64})"/.exec(await preview.text())![1]!;
    expect((await f.request('/update', { approval })).status).toBe(303);
    const update = f.calls.filter((call) => call.path === '/start').at(-1)!.body!;
    expect(update).toMatchObject({
      sourceCommit: updated,
      previousSourceCommit: original,
      prefix: 'sam',
      adoption: { stateBucket: 'sam-pulumi-state', takeover: false },
    });
  });

  it('control: an ordinary installation keeps its derived names and setup handoff', async () => {
    const f = await fixture();
    await f.request('/deploy', { confirmed: 'yes' });
    const start = f.calls.find((call) => call.path === '/start')!.body!;
    expect(start.prefix).toMatch(/^s[a-f0-9]{6}$/);
    expect(start.environment).toBe('production');
    expect(start.adoption).toBeUndefined();
  });

  it('refuses a malformed takeover record instead of installing over it', async () => {
    const f = await fixture();
    const config = JSON.parse(f.env.INSTALLATION_CONFIG as string);
    f.env.INSTALLATION_CONFIG = JSON.stringify({
      ...config,
      adoption: { ...adoption, prefix: 'Bad Prefix' },
    });
    expect((await f.request('/deploy', { confirmed: 'yes' })).status).toBe(500);
    expect(f.calls.some((call) => call.path === '/start')).toBe(false);
  });
});

describe('a GitHub that refuses the update check', () => {
  const resetSoon = () => Math.floor(Date.now() / 1000) + 1800;
  const rateLimited = () =>
    new Response('{"message":"API rate limit exceeded"}', {
      status: 403,
      headers: {
        'x-ratelimit-limit': '60',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(resetSoon()),
        'x-ratelimit-resource': 'core',
      },
    });
  async function installedFixture() {
    const f = await fixture();
    await f.request('/deploy', { confirmed: 'yes' });
    const id = f.calls.find((call) => call.path === '/start')!.body!.jobId;
    f.setJob({ status: 'completed', sourceCommit: original, jobId: id });
    await f.view();
    return f;
  }
  function logged() {
    const lines: unknown[][] = [];
    for (const level of ['log', 'warn', 'error'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args));
    return lines;
  }

  it('names a rate-limited release lookup, retries it, logs it, and leaves the installation unchanged', async () => {
    const f = await installedFixture();
    const before = structuredClone(f.values.get('installation'));
    const lines = logged();
    const asked: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        asked.push(String(input));
        return new Response('', { status: 429, headers: { 'retry-after': '0' } });
      })
    );
    const preview = await f.request('/update-preview', {});
    expect(preview.status).toBe(502);
    const html = await preview.text();
    expect(html).toContain('Could not check releases');
    expect(html).toContain(
      'GitHub refused the request (rate limited) while looking up the latest release. Retry in a few minutes.'
    );
    // The release lookup reads github.com over git: a token cannot help it, so none is suggested.
    expect(html).not.toContain('GitHub read token');
    expect(f.values.get('installation')).toEqual(before);
    // Three attempts at git's smart-HTTP endpoint; never the REST releases API.
    expect(asked).toEqual(
      Array(3).fill('https://github.com/raphaeltm/simple-agent-manager.git/git-upload-pack')
    );
    expect(lines.filter(([message]) => message === 'Source read failed')).toHaveLength(3);
    expect(lines.at(-1)?.[1]).toMatchObject({
      check: 'release',
      cause: 'rate-limited',
      status: 429,
      willRetry: false,
    });
  });

  it('names a rate-limited comparison, distinct from an unsupported release', async () => {
    const f = await installedFixture();
    logged();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const release = releaseAt(url, updated);
        if (release) return release;
        if (url.includes('/compare/')) return rateLimited();
        return supportedSourceFetch(input, init);
      })
    );
    const limited = await f.request('/update-preview', {});
    expect(limited.status).toBe(502);
    const html = await limited.text();
    expect(html).toContain('Update unavailable');
    expect(html).toContain(
      'GitHub refused the request (rate limited) while checking that the release is newer than your installed source. Retry in a few minutes.'
    );
    expect(html).toMatch(/GitHub&#39;s limit resets at \d\d:\d\d UTC\./);
    expect(html).not.toContain('does not support this installer protocol');
    // Control: a release that lacks the protocol says so, not "rate limited".
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const release = releaseAt(url, updated);
        if (release) return release;
        if (url.endsWith('/installer-protocol.json'))
          return Response.json({ ...supportedProtocol, protocolVersion: 999 });
        return supportedSourceFetch(input, init);
      })
    );
    const unsupported = await f.request('/update-preview', {});
    expect(unsupported.status).toBe(409);
    const text = await unsupported.text();
    expect(text).toContain('This release does not support this installer protocol.');
    expect(text).not.toContain('rate limited');
  });

  it('names a failing GitHub file read (5xx) after retrying it', async () => {
    const f = await installedFixture();
    logged();
    let raw = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const release = releaseAt(url, updated);
        if (release) return release;
        if (url.endsWith('/installer-protocol.json')) {
          raw++;
          return new Response('', { status: 503 });
        }
        return supportedSourceFetch(input, init);
      })
    );
    const preview = await f.request('/update-preview', {});
    expect(preview.status).toBe(502);
    expect(await preview.text()).toContain(
      'GitHub answered with an error (HTTP 503) while reading the release&#39;s installer files. Retry later. Your installation is unchanged.'
    );
    expect(raw).toBe(3);
  });

  it('sends the owner token with every API read of the check, and never logs or shows it', async () => {
    const f = await installedFixture();
    const token = 'github_pat_' + 'T'.repeat(60);
    f.env.GITHUB_READ_TOKEN = token;
    const lines = logged();
    const authorized: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (
          (init?.headers as Record<string, string> | undefined)?.Authorization ===
          'Bearer ' + token
        )
          authorized.push(new URL(url).hostname);
        const release = releaseAt(url, updated);
        if (release) return release;
        if (
          url.includes('/compare/') &&
          authorized.filter((h) => h === 'api.github.com').length < 2
        )
          return rateLimited();
        return supportedSourceFetch(input, init);
      })
    );
    const preview = await f.request('/update-preview', {});
    const html = await preview.text();
    expect(preview.status).toBe(502);
    // A token is set: the page does not suggest adding one.
    expect(html).not.toContain('A GitHub read token raises the limit');
    expect(authorized).toContain('api.github.com');
    expect(JSON.stringify(lines)).not.toContain('T'.repeat(20));
    expect(html).not.toContain('T'.repeat(20));
    const home = await (await f.view()).text();
    expect(home).toContain('GitHub read token');
    expect(home).toContain(
      '<h2>GitHub read token</h2><span class="svc-chip svc-chip--ok">Set</span>'
    );
    expect(home).not.toContain('T'.repeat(20));
  });
});

describe("the owner's GitHub read token", () => {
  const classic = 'ghp_' + 'C'.repeat(36);
  const fineGrained = 'github_pat_' + 'F'.repeat(60);
  async function withCloudflare(scopes: string | null = null) {
    const f = await fixture();
    f.env.CF_API_TOKEN = 'private-deployment-token';
    f.env.INSTALLATION_ID = 'sam-maintenance-test';
    const requests: { url: string; method: string; body?: string; auth?: string }[] = [];
    const lines: unknown[][] = [];
    for (const level of ['log', 'warn', 'error'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        requests.push({
          url,
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? init.body : undefined,
          auth: headers.get('Authorization') ?? undefined,
        });
        if (url === 'https://api.github.com/rate_limit') {
          const auth = headers.get('Authorization');
          if (auth !== 'Bearer ' + classic && auth !== 'Bearer ' + fineGrained)
            return new Response('', { status: 401 });
          return Response.json(
            { resources: {} },
            { headers: scopes === null ? {} : { 'x-oauth-scopes': scopes } }
          );
        }
        if (url.startsWith('https://api.cloudflare.com/'))
          return Response.json({ success: true, result: {} });
        throw new Error('Unexpected request ' + url);
      })
    );
    await f.view();
    return { f, requests, lines };
  }
  const secretsUrl = `https://api.cloudflare.com/client/v4/accounts/${'c'.repeat(32)}/workers/scripts/sam-maintenance-test/secrets`;

  it('offers the control while no token is set', async () => {
    const { f } = await withCloudflare();
    const home = await (await f.view()).text();
    expect(home).toContain(
      '<h2>GitHub read token</h2><span class="svc-chip svc-chip--neutral">Not set</span>'
    );
    expect(home).toContain('action="/github-token"');
    expect(home).toContain('type="password" name="token"');
  });

  it.each([
    ['a fine-grained token', fineGrained, null],
    ['a classic token without scopes', classic, ''],
  ])(
    'checks %s with GitHub, then stores it as the service secret',
    async (_label, token, scopes) => {
      const { f, requests, lines } = await withCloudflare(scopes);
      const saved = await f.request('/github-token', { action: 'set', token });
      expect(saved.status).toBe(303);
      const put = requests.find((request) => request.url === secretsUrl);
      expect(put).toMatchObject({ method: 'PUT', auth: 'Bearer private-deployment-token' });
      expect(JSON.parse(put!.body!)).toEqual({
        name: 'GITHUB_READ_TOKEN',
        text: token,
        type: 'secret_text',
      });
      // Checked with GitHub using the token itself, before it was stored.
      expect(requests[requests.length - 2]).toMatchObject({
        url: 'https://api.github.com/rate_limit',
        auth: 'Bearer ' + token,
      });
      expect(JSON.stringify(lines)).not.toContain(token);
      expect(lines).toContainEqual(['GitHub read token changed by the owner', { action: 'set' }]);
    }
  );

  it.each([
    ['a classic token with scopes', classic, 'repo, workflow', 'This classic token has scopes.'],
    ['a token GitHub rejects', 'ghp_' + 'X'.repeat(36), null, 'GitHub did not accept this token.'],
    ['something that is not a token', 'hunter2', null, 'not a GitHub personal access token'],
  ])('refuses %s and stores nothing', async (_label, token, scopes, message) => {
    const { f, requests, lines } = await withCloudflare(scopes);
    const refused = await f.request('/github-token', { action: 'set', token });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain(message);
    expect(requests.some((request) => request.url.startsWith(secretsUrl))).toBe(false);
    expect(JSON.stringify(lines)).not.toContain(token);
  });

  it('refuses to change the token while a deployment runs (a secret write restarts the service)', async () => {
    const { f, requests } = await withCloudflare();
    f.setJob({ status: 'running', jobId: 'f'.repeat(32), sourceCommit: original });
    for (const body of [{ action: 'set', token: fineGrained }, { action: 'remove' }]) {
      const refused = await f.request('/github-token', body);
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain(
        'A deployment or a sync of the internal repo is running'
      );
    }
    expect(requests.some((request) => request.url.startsWith(secretsUrl))).toBe(false);
    // Control: once it has finished, the same change goes through.
    f.setJob({ status: 'completed', jobId: 'f'.repeat(32), sourceCommit: original });
    expect((await f.request('/github-token', { action: 'remove' })).status).toBe(303);
    expect(requests.some((request) => request.url.startsWith(secretsUrl))).toBe(true);
  });

  it('removes the secret, and only for the signed-in owner from this origin', async () => {
    const { f, requests } = await withCloudflare();
    expect((await f.request('/github-token', { action: 'remove' }, false)).status).toBe(401);
    expect(
      (await f.request('/github-token', { action: 'remove' }, true, 'https://evil.example')).status
    ).toBe(403);
    expect(requests.some((request) => request.url.startsWith(secretsUrl))).toBe(false);
    expect((await f.request('/github-token', { action: 'remove' })).status).toBe(303);
    expect(requests.at(-1)).toMatchObject({
      url: secretsUrl + '/GITHUB_READ_TOKEN',
      method: 'DELETE',
    });
  });
});
