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
function setup(statuses: number[], healthVersion: string = maintenanceServiceVersion) {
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
  vi.stubGlobal('setTimeout', (callback: () => void) => {
    callback();
    return 0;
  });
  let rootRequests = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/health'))
        return Response.json({ ok: true, kind: 'sam-maintenance', version: running });
      if (input.endsWith('/claim'))
        return new Response(null, {
          status: 200,
          headers: { 'set-cookie': '__Host-test=synthetic; Path=/' },
        });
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
    setup([401], 'f'.repeat(64));
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('different version');
    expect(mocks.cloudflare).toHaveBeenCalledOnce();
  });
  it('fails when the self-update upload never reaches the running service', async () => {
    setup([401]);
    mocks.cloudflare.mockImplementation(async () => ({}));
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('did not reach');
  });
  it('bounds propagation retries and cleans up on exhaustion', async () => {
    const count = setup([404]);
    await expect(import('../scripts/staging-smoke')).rejects.toThrow('propagation timed out');
    expect(count()).toBe(12);
    expect(mocks.cloudflare).toHaveBeenCalledOnce();
  });
});
