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
vi.mock('../src/cloudflare', async (importActual) => ({
  ...(await importActual<typeof import('../src/cloudflare')>()),
  cloudflare: mocks.cloudflare,
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  vi.clearAllMocks();
});
/** The Cloudflare stand-in: script uploads, settings and the secrets list of the smoke's Worker. */
function cloudflareWorld(observability = true) {
  let running = '';
  const secrets = new Set<string>();
  const answer = async (_token: string, path: string, init?: RequestInit) => {
    // A script PUT replaces the running code: /health then reports the uploaded bundle's version.
    if (init?.method === 'PUT' && init.body instanceof FormData) {
      const text = await (init.body.get('worker.js') as Blob).text();
      for (const [candidate] of text.matchAll(/[a-f0-9]{64}/g))
        if (await verifyServiceBundle(text, candidate)) running = candidate;
    }
    if (path.endsWith('/settings'))
      return observability ? { observability: { enabled: true } } : {};
    if (path.endsWith('/secrets') && init?.method === 'PUT')
      secrets.add((JSON.parse(String(init.body)) as { name: string }).name);
    if (/\/secrets\/[A-Z_]+$/.test(path) && init?.method === 'DELETE')
      secrets.delete(path.split('/').at(-1) ?? '');
    if (path.endsWith('/secrets')) return [...secrets].map((name) => ({ name }));
    return {};
  };
  return { answer, running: () => running, set: (version: string) => (running = version) };
}
function setup(
  statuses: number[],
  healthVersion: string = maintenanceServiceVersion,
  observability = true
) {
  const cf = cloudflareWorld(observability);
  cf.set(healthVersion);
  mocks.cloudflare.mockImplementation(cf.answer);
  const running = {
    get value() {
      return cf.running();
    },
  };
  vi.stubEnv('INSTALLER_ENVIRONMENT', 'staging');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-deploy-token');
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'a'.repeat(32));
  vi.stubEnv('BASE_DOMAIN', 'example.com');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubGlobal('setTimeout', (callback: () => void) => {
    callback();
    return 0;
  });
  let rootRequests = 0;
  let channel = 'daily';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/health'))
        return Response.json({ ok: true, kind: 'sam-maintenance', version: running.value });
      if (input.endsWith('/claim'))
        return new Response(null, {
          status: 200,
          headers: { 'set-cookie': '__Host-test=synthetic; Path=/' },
        });
      // The owner's update channel on the throwaway service (channelSmoke).
      if (input.endsWith('/update-channel')) {
        const chosen = (init?.body as URLSearchParams).get('channel')!;
        if (!['edge', 'daily', 'versioned'].includes(chosen))
          return new Response('', { status: 400 });
        channel = chosen;
        return new Response(null, { status: 303 });
      }
      if (input.endsWith('/sections/settings'))
        return new Response(`<input type="radio" name="channel" value="${channel}" checked>`);
      if (init?.headers && 'Cookie' in init.headers)
        return new Response('Ownership handoff verified.');
      return new Response('', { status: statuses[Math.min(rootRequests++, statuses.length - 1)] });
    })
  );
  return () => rootRequests;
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
    const upload = mocks.cloudflare.mock.calls.find(
      ([, , init]) => init?.method === 'PUT' && init.body instanceof FormData
    );
    const metadata = JSON.parse(
      await (((upload?.[2] as RequestInit).body as FormData).get('metadata') as Blob).text()
    );
    expect(metadata.keep_bindings).toEqual(['plain_text', 'json', 'secret_text', 'secret_key']);
    expect(metadata).not.toHaveProperty('migrations');
    expect(metadata).not.toHaveProperty('containers');
    expect(metadata.code_update_strategy).toEqual({ mode: 'immediate' });
    // Workers Logs stays on through a self-update, and the smoke checks it after both uploads.
    expect(metadata.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
    const settingsReads = mocks.cloudflare.mock.calls.filter(([, path]) =>
      String(path).endsWith('/settings')
    );
    expect(settingsReads).toHaveLength(2);
    // The GitHub read token secret is written, listed by name, and removed (twice: idempotent).
    const secretCalls = mocks.cloudflare.mock.calls
      .filter(([, path]) => String(path).includes('/secrets'))
      .map(
        ([, path, init]) => `${init?.method ?? 'GET'} ${String(path).replace(/^.*\/secrets/, '')}`
      );
    expect(secretCalls).toEqual([
      'PUT ',
      'GET ',
      'GET ', // after the self-update: the secret survived
      'DELETE /GITHUB_READ_TOKEN',
      'DELETE /GITHUB_READ_TOKEN',
      'GET ',
    ]);
    // Written before the self-update upload, read back after it.
    const order = mocks.cloudflare.mock.calls.map(([, path, init]) =>
      String(path).includes('/secrets') ? 'secret' : init?.body instanceof FormData ? 'upload' : ''
    );
    expect(order.indexOf('secret')).toBeLessThan(order.indexOf('upload'));
    expect(order.lastIndexOf('secret')).toBeGreaterThan(order.indexOf('upload'));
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
    setup([401], 'f'.repeat(64));
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('different version');
    expect(mocks.cloudflare).toHaveBeenCalledOnce();
  });
  it('fails when the first upload leaves Workers observability off', async () => {
    setup([401], maintenanceServiceVersion, false);
    await expect(import('../scripts/staging-smoke')).rejects.toThrow(
      'observability is off after the first upload'
    );
  });
  it('fails when the self-update upload never reaches the running service', async () => {
    setup([401]);
    mocks.cloudflare.mockImplementation(async (_token: string, path: string) =>
      path.endsWith('/settings')
        ? { observability: { enabled: true } }
        : path.endsWith('/secrets')
          ? [{ name: 'GITHUB_READ_TOKEN' }]
          : {}
    );
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('did not reach');
  });
  it('bounds propagation retries and cleans up on exhaustion', async () => {
    const count = setup([404]);
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('propagation timed out');
    expect(count()).toBe(12);
    expect(mocks.cloudflare).toHaveBeenCalledOnce();
  });
});
