import { afterEach, describe, expect, it, vi } from 'vitest';

import { maintenanceServiceVersion } from '../src/maintenance-service.generated';
import { verifyServiceBundle } from '../src/service/version';

const mocks = vi.hoisted(() => ({
  provision: vi.fn(async () => 'https://smoke.example.workers.dev'),
  cloudflare: vi.fn(async () => ({})),
  artifactsSmoke: vi.fn(async () => 'Artifacts: checked'),
}));
// The Artifacts round trip has its own module; here only its place in the smoke is checked.
vi.mock('../scripts/staging-smoke-artifacts', () => ({ artifactsSmoke: mocks.artifactsSmoke }));
vi.mock('../src/provision', () => ({ provision: mocks.provision }));
vi.mock('../src/cloudflare', () => ({ cloudflare: mocks.cloudflare }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  vi.clearAllMocks();
});
/** Every sleep the script asked for, in milliseconds. */
const sleeps: number[] = [];
function setup(
  statuses: number[],
  later: { claim?: number[]; landing?: number[] } = {},
  healthVersion: string = maintenanceServiceVersion
) {
  let running = healthVersion;
  // A script PUT replaces the running code: /health then reports the uploaded bundle's version.
  mocks.cloudflare.mockImplementation(async (_token: string, _path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const text = await ((init.body as FormData).get('worker.js') as Blob).text();
      for (const [candidate] of text.matchAll(/[a-f0-9]{64}/g))
        if (await verifyServiceBundle(text, candidate)) running = candidate;
    }
    return {};
  });
  vi.stubEnv('INSTALLER_ENVIRONMENT', 'staging');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-deploy-token');
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'a'.repeat(32));
  vi.stubEnv('BASE_DOMAIN', 'example.com');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  // Sleeps return at once and move the clock, so a time-bounded wait ends without waiting.
  let now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  sleeps.length = 0;
  vi.stubGlobal('setTimeout', (callback: () => void, ms = 0) => {
    sleeps.push(ms);
    now += ms;
    callback();
    return 0;
  });
  let rootRequests = 0;
  const claims = [...(later.claim ?? [])];
  const landings = [...(later.landing ?? [])];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/health'))
        return Response.json({ ok: true, kind: 'sam-maintenance', version: running });
      if (input.endsWith('/claim')) {
        const status = claims.shift() ?? 200;
        return new Response(null, {
          status,
          headers: status === 200 ? { 'set-cookie': '__Host-test=synthetic; Path=/' } : {},
        });
      }
      if (init?.headers && 'Cookie' in init.headers) {
        const status = landings.shift() ?? 200;
        return new Response(status === 200 ? 'Ownership handoff verified.' : '', { status });
      }
      return new Response('', { status: statuses[Math.min(rootRequests++, statuses.length - 1)] });
    })
  );
  return () => rootRequests;
}
/** Past readiness the script makes two Cloudflare calls: the self-update upload, then cleanup. */
function expectUploadThenCleanup() {
  expect(mocks.cloudflare.mock.calls.map(([, , init]) => (init as RequestInit).method)).toEqual([
    'PUT',
    'DELETE',
  ]);
}
describe('bounded staging bootstrap verification', () => {
  it('waits for the workers.dev root to propagate after health becomes available, then verifies handoff and cleans up', async () => {
    const count = setup([404, 503, 401]);
    await import('../scripts/staging-smoke');
    expect(count()).toBe(3);
    // The internal repo's Artifacts calls run against the throwaway service's name.
    expect(mocks.artifactsSmoke).toHaveBeenCalledWith(
      'synthetic-deploy-token',
      'a'.repeat(32),
      expect.stringMatching(/^sam-installer-smoke-/)
    );
    // One self-update upload, keeping every var and secret, before the claim.
    const upload = mocks.cloudflare.mock.calls.find(([, , init]) => init?.method === 'PUT');
    const metadata = JSON.parse(
      await (((upload?.[2] as RequestInit).body as FormData).get('metadata') as Blob).text()
    );
    expect(metadata.keep_bindings).toEqual(['plain_text', 'json', 'secret_text', 'secret_key']);
    expect(metadata).not.toHaveProperty('migrations');
    expect(metadata).not.toHaveProperty('containers');
    expect(metadata.code_update_strategy).toEqual({ mode: 'immediate' });
    expect(mocks.cloudflare).toHaveBeenLastCalledWith(
      'synthetic-deploy-token',
      expect.stringContaining('/workers/scripts/sam-installer-smoke-'),
      { method: 'DELETE' }
    );
  });
  it('fails immediately on public200 instead of retrying past an auth regression, and cleans up', async () => {
    const count = setup([200, 401]);
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('anonymous=200');
    expect(count()).toBe(1);
    expect(mocks.cloudflare).toHaveBeenCalledOnce();
  });
  it('fails when the deployed service reports a version other than the bundle it was given', async () => {
    setup([401], {}, 'f'.repeat(64));
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('different version');
    expect(mocks.cloudflare).toHaveBeenCalledOnce();
  });
  it('fails when the self-update upload never reaches the running service', async () => {
    setup([401]);
    mocks.cloudflare.mockImplementation(async () => ({}));
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('did not reach');
  });
  it('bounds propagation by its time window and cleans up on exhaustion', async () => {
    const count = setup([404]);
    await expect(import('../scripts/staging-smoke')).rejects.toThrow(
      /propagation timed out after 120000 ms; health=200 \(application\/json\), anonymous=404/
    );
    // One poll every 2 seconds for the whole 120-second window.
    expect(count()).toBe(60);
    expect(mocks.cloudflare).toHaveBeenCalledOnce();
  });
  it('waits out a 500 from a Worker whose Durable Object is not ready yet', async () => {
    // Run 46657022290: both paths answered 500 six seconds after the upload.
    const count = setup([500, 500, 401]);
    await import('../scripts/staging-smoke');
    expect(count()).toBe(3);
  });
  it('still fails on a 500 that lasts, and reports it', async () => {
    setup([500]);
    await expect(import('../scripts/staging-smoke')).rejects.toThrow(
      /propagation timed out after 120000 ms; .*anonymous=500/
    );
    expect(mocks.cloudflare).toHaveBeenCalledOnce();
  });
  it('keeps waiting past 12 polls when the Worker is slow to propagate', async () => {
    // 2026-12-01: a new Worker still answered 404 after the old 12-poll cap (about 25 s).
    const count = setup([...Array<number>(19).fill(404), 401]);
    await import('../scripts/staging-smoke');
    expect(count()).toBe(20);
    expectUploadThenCleanup();
  });
  it('gives each readiness request and wait no more than the time left in the window', async () => {
    const timeouts = vi.spyOn(AbortSignal, 'timeout');
    setup([404]);
    vi.stubEnv('INSTALLER_SMOKE_READY_TIMEOUT_MS', '3000');
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('timed out after 3000 ms');
    // Polls at 0 and 2 seconds: two requests each, with 3 and then 1 second left.
    expect(timeouts.mock.calls.map(([ms]) => ms)).toEqual([3000, 3000, 1000, 1000]);
    // The second wait is cut to the second that remains.
    expect(sleeps).toEqual([2000, 1000]);
  });
  it('gives a claim no more than the time left in its own window', async () => {
    setup([401], { claim: Array<number>(99).fill(404) });
    vi.stubEnv('INSTALLER_SMOKE_SETTLE_TIMEOUT_MS', '3000');
    const timeouts = vi.spyOn(AbortSignal, 'timeout');
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('claim=404');
    // After the readiness pair and the self-update health check (5 seconds each): claims at
    // 0 and 2 seconds of a 3-second window.
    expect(timeouts.mock.calls.map(([ms]) => ms)).toEqual([5000, 5000, 5000, 3000, 1000]);
  });
  it('takes its window from INSTALLER_SMOKE_READY_TIMEOUT_MS', async () => {
    const count = setup([404]);
    vi.stubEnv('INSTALLER_SMOKE_READY_TIMEOUT_MS', '10000');
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('timed out after 10000 ms');
    expect(count()).toBe(5);
  });
  it('retries a claim and a landing that reach an edge not yet serving the Worker', async () => {
    setup([401], { claim: [404, 503], landing: [404] });
    await import('../scripts/staging-smoke');
    const requested = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
    expect(requested.filter((input) => input.endsWith('/claim'))).toHaveLength(3);
    expectUploadThenCleanup();
  });
  it.each([401, 403, 500])(
    'fails at once on a refused claim (%s) and reports the status',
    async (status) => {
      setup([401], { claim: [status, 200] });
      await expect(import('../scripts/staging-smoke')).rejects.toThrow(
        `Owner handoff failed; claim=${status}, cookie=false`
      );
      const requested = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
      expect(requested.filter((input) => input.endsWith('/claim'))).toHaveLength(1);
      expectUploadThenCleanup();
    }
  );
  it('gives the claim and the landing their own time when the Worker became ready late', async () => {
    // Ready on the last poll of the 120-second window. Sharing that window would leave the
    // claim one retry and the landing none.
    setup([...Array<number>(59).fill(404), 401], {
      claim: [404, 503, 404],
      landing: [404, 404, 503],
    });
    await import('../scripts/staging-smoke');
    expectUploadThenCleanup();
  });
  it('bounds each of them by its own window', async () => {
    setup([401], { claim: Array<number>(99).fill(404) });
    await expect(import('../scripts/staging-smoke')).rejects.toThrow(
      'Owner handoff failed; claim=404'
    );
    // One request every 2 seconds, at 0 to 28 seconds: none is started once 30 have passed.
    const claims = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith('/claim'));
    expect(claims).toHaveLength(15);
  });
  it('takes that window from INSTALLER_SMOKE_SETTLE_TIMEOUT_MS', async () => {
    setup([401], { claim: Array<number>(99).fill(503) });
    vi.stubEnv('INSTALLER_SMOKE_SETTLE_TIMEOUT_MS', '4000');
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('claim=503');
    const claims = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith('/claim'));
    expect(claims).toHaveLength(2);
  });
  it('never sleeps past a window shorter than its poll interval, or asks again after it', async () => {
    setup([401], { claim: Array<number>(99).fill(404) });
    vi.stubEnv('INSTALLER_SMOKE_SETTLE_TIMEOUT_MS', '500');
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('claim=404');
    const claims = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith('/claim'));
    expect(claims).toHaveLength(1);
    expect(sleeps).toEqual([500]);
  });
  it('fails at once when the owner session is rejected, and reports the status', async () => {
    setup([401], { landing: [401, 200] });
    await expect(import('../scripts/staging-smoke')).rejects.toThrow(
      'Authenticated bootstrap landing failed; landing=401'
    );
    expectUploadThenCleanup();
  });
});
