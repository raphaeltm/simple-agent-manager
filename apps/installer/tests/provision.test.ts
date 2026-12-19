import { afterEach, describe, expect, it, vi } from 'vitest';

import { maintenanceServiceSource } from '../src/maintenance-service.generated';
import { provision } from '../src/provision';
import { digest } from '../src/security';
import wrangler from '../wrangler.json';
const account = 'a'.repeat(32),
  name = 'sam-maintenance-unit',
  key = 'claim-private',
  origin = 'https://install.example.com';
const config = {
  accountId: account,
  zoneId: 'b'.repeat(32),
  zoneName: 'example.com',
  baseDomain: 'sam.example.com',
  ownerEmail: 'owner@example.com',
  sourceCommit: 'c'.repeat(40),
};
const credentials = {
  deploymentToken: 'deploy-private',
  runtimeToken: 'runtime-private',
  r2AccessKeyId: 'd'.repeat(32),
  r2SecretAccessKey: 'storage-private',
  pulumiPassphrase: 'state-private',
  tokenIds: [],
};
afterEach(() => vi.unstubAllGlobals());
function fake(existing?: unknown) {
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith('/settings'))
      return Response.json(
        { success: !!existing, result: existing },
        { status: existing ? 200 : 404 }
      );
    const result = url.endsWith('/workers/subdomain')
      ? { subdomain: 'account-existing' }
      : url.endsWith('/r2/buckets')
        ? { buckets: [{ name: `${name}-builds` }] }
        : url.endsWith('/containers/applications')
          ? []
          : {};
    return Response.json({ success: true, result });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
// Mirrors two Cloudflare rules: creating a Worker needs workers-scripts.write
// (or .admin); workers-scripts.edit is the Workers Editor role, which cannot
// create Workers. Declaring a container in an upload needs containers.write.
function scopedCloudflare(grantedScopes: string[]) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/settings'))
      return Response.json({ success: false, result: null }, { status: 404 });
    if (url.endsWith(`/scripts/${name}`) && init?.method === 'PUT') {
      const metadata = JSON.parse(
        await ((init.body as FormData).get('metadata') as Blob).text()
      ) as { containers?: unknown[] };
      const canCreate = ['workers-scripts.write', 'workers-scripts.admin'].some((scope) =>
        grantedScopes.includes(scope)
      );
      if (!canCreate) return Response.json({ success: false, errors: [] }, { status: 403 });
      if (metadata.containers?.length && !grantedScopes.includes('containers.write'))
        return Response.json({ success: false, errors: [] }, { status: 403 });
    }
    const result = url.endsWith('/workers/subdomain')
      ? { subdomain: 'account-existing' }
      : url.endsWith('/r2/buckets')
        ? { buckets: [{ name: `${name}-builds` }] }
        : url.endsWith('/containers/applications')
          ? []
          : {};
    return Response.json({ success: true, result });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
// The shipped bootstrap consent, read from the real Worker template.
const BOOTSTRAP_SCOPES = (wrangler.vars.OAUTH_SCOPES as string).split(/\s+/);
const EDITOR_BOOTSTRAP_SCOPES = ['account-settings.read', 'workers-scripts.edit'];
describe('bootstrap upload under bootstrap consent scopes', () => {
  it('creates the maintenance service without declaring a container', async () => {
    const fetch = scopedCloudflare(BOOTSTRAP_SCOPES);
    await expect(
      provision('bootstrap-oauth', account, name, key, origin, Date.now() + 60000)
    ).resolves.toBe(`https://${name}.account-existing.workers.dev`);
    const upload = fetch.mock.calls.find(
      ([url, init]) => url.endsWith(`/scripts/${name}`) && init?.method === 'PUT'
    )?.[1]?.body as FormData;
    const metadata = JSON.parse(await (upload.get('metadata') as Blob).text());
    expect(metadata.containers).toBeUndefined();
    expect(metadata.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
    expect(fetch.mock.calls.some(([url]) => url.includes('/containers/'))).toBe(false);
  });
  it('control: the former Workers Editor consent cannot create the service', async () => {
    scopedCloudflare(EDITOR_BOOTSTRAP_SCOPES);
    await expect(
      provision('bootstrap-oauth', account, name, key, origin, Date.now() + 60000)
    ).rejects.toMatchObject({ status: 403 });
  });
  it('control: a full installation still declares its builder container, so the same scopes are refused', async () => {
    scopedCloudflare(BOOTSTRAP_SCOPES);
    await expect(
      provision('bootstrap-oauth', account, name, key, origin, Date.now() + 60000, {
        config,
        credentials,
      })
    ).rejects.toMatchObject({ status: 403 });
  });
});
describe('owner-account service provisioning', () => {
  it('uploads independent durable owner/builder bindings and distinct credentials, then registers native managed scheduling', async () => {
    const fetch = fake();
    expect(
      await provision('bootstrap-private', account, name, key, origin, Date.now() + 60000, {
        config,
        credentials,
      })
    ).toBe(`https://${name}.account-existing.workers.dev`);
    const upload = fetch.mock.calls.find(
      ([url, init]) => url.endsWith(`/scripts/${name}`) && init?.method === 'PUT'
    )?.[1]?.body as FormData;
    const metadata = JSON.parse(await (upload.get('metadata') as Blob).text());
    expect(metadata.containers).toEqual([{ class_name: 'InstallationBuilder' }]);
    // Workers Logs from the first upload: failed source reads are visible from day one.
    expect(metadata.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
    expect(metadata.migrations.new_sqlite_classes).toEqual([
      'MaintenanceCoordinator',
      'InstallationBuilder',
    ]);
    const value = (name: string) =>
      metadata.bindings.find((binding: { name: string }) => binding.name === name);
    expect(value('CLIENT_RECOVERY_REQUIRED').text).toBe('true');
    expect(value('CF_API_TOKEN')).toMatchObject({ type: 'secret_text', text: 'deploy-private' });
    expect(value('CF_RUNTIME_API_TOKEN').text).toBe('runtime-private');
    expect(JSON.stringify(metadata)).not.toContain('bootstrap-private');
    // The upload is exactly the bundled service module (tests/service-bundle.test.ts).
    expect(await (upload.get('worker.js') as Blob).text()).toBe(maintenanceServiceSource);
    expect(metadata.main_module).toBe('worker.js');
    const app = fetch.mock.calls.find(
      ([url, init]) => url.endsWith('/containers/applications') && init?.method === 'POST'
    );
    expect(JSON.parse(String(app?.[1]?.body))).toMatchObject({
      scheduling_policy: 'durable_object',
      durable_objects: { script_name: name, class_name: 'InstallationBuilder' },
    });
  });
  it('fails closed on a mismatched existing Worker without overwriting or enabling its address', async () => {
    const fetch = fake({ bindings: [] });
    await expect(
      provision('private', account, name, key, origin, Date.now() + 60000)
    ).rejects.toThrow('does not match');
    expect(
      fetch.mock.calls.some(([, init]) => init?.method === 'PUT' || init?.method === 'POST')
    ).toBe(false);
  });
  it('reuses the exact existing service without replacing its owner secrets', async () => {
    const fetch = fake({
      bindings: [
        { name: 'INSTALLATION_ID', text: name },
        { name: 'BOOTSTRAP_IDENTITY', text: await digest(key) },
        { name: 'INSTALLER_ORIGIN', text: origin },
      ],
    });
    await provision('private', account, name, key, origin, Date.now() + 60000);
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });
  it('initializes only the explicitly approved absent account address and verifies it', async () => {
    const ordinary = fake();
    const delegate = ordinary.getMockImplementation()!;
    let current = '';
    ordinary.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/workers/subdomain')) {
        if (init?.method === 'PUT') current = JSON.parse(String(init.body)).subdomain;
        return Response.json({ success: true, result: { subdomain: current } });
      }
      return delegate(url, init);
    });
    const target = `sam-${account}`;
    await expect(
      provision('private', account, name, key, origin, Date.now() + 60000, {
        config: { ...config, workersDev: { action: 'create', subdomain: target } },
        credentials,
      })
    ).resolves.toBe(`https://${name}.${target}.workers.dev`);
    expect(
      ordinary.mock.calls.filter(
        ([url, init]) => url.endsWith('/workers/subdomain') && init?.method === 'PUT'
      )
    ).toHaveLength(1);
  });
  it('refuses to rename an existing account address even with create approval', async () => {
    const fetch = fake();
    await expect(
      provision('private', account, name, key, origin, Date.now() + 60000, {
        config: { ...config, workersDev: { action: 'create', subdomain: 'different' } },
        credentials,
      })
    ).rejects.toThrow('changed');
    expect(fetch.mock.calls.some(([, init]) => !!init?.method)).toBe(false);
  });
});
