import { createHash } from 'node:crypto';

import { afterEach, expect, it, vi } from 'vitest';

import { bundleService } from '../scripts/build-service.mjs';
import { maintenanceBrand } from '../src/maintenance-brand.generated';
import { maintenanceServiceSource } from '../src/maintenance-service.generated';
import { provision } from '../src/provision';
import { digest } from '../src/security';
import { BUILDER_SUPERVISOR } from '../src/service/builder-supervisor';
import { maintenanceClientScript } from '../src/service/client-script';
import { supportedSourceFetch } from './source-policy-fixture';

afterEach(() => vi.unstubAllGlobals());

interface ServiceModule {
  default: { fetch(request: Request, env: unknown): Promise<Response> };
  MaintenanceCoordinator: new (
    state: unknown,
    env: unknown
  ) => {
    fetch(request: Request): Promise<Response>;
  };
  InstallationBuilder: new (
    ctx: unknown,
    env: unknown
  ) => {
    fetch(request: Request): Promise<Response>;
    alarm(): Promise<void>;
  };
}
// Load the module exactly as Workers would: one self-contained ES module.
async function load(source: string): Promise<ServiceModule> {
  return import(
    /* @vite-ignore */ 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
  );
}
// The upload provision.ts sends, captured from a fake Cloudflare API.
async function uploaded() {
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith('/settings'))
      return Response.json({ success: false, result: null }, { status: 404 });
    const result = url.endsWith('/workers/subdomain') ? { subdomain: 'account' } : {};
    return Response.json({ success: true, result });
  });
  vi.stubGlobal('fetch', fetch);
  await provision('token', 'a'.repeat(32), 'sam-maintenance-unit', 'key', 'https://i', 1);
  const body = fetch.mock.calls.find(
    ([url, init]) => url.endsWith('/scripts/sam-maintenance-unit') && init?.method === 'PUT'
  )?.[1]?.body as FormData;
  return {
    metadata: JSON.parse(await (body.get('metadata') as Blob).text()) as {
      main_module: string;
      migrations: { new_sqlite_classes: string[] };
      bindings: { type: string; class_name?: string }[];
    },
    source: await (body.get('worker.js') as Blob).text(),
  };
}

it('is deterministic and matches the generated module provision.ts uploads', async () => {
  const first = await bundleService();
  expect(await bundleService()).toBe(first);
  expect(maintenanceServiceSource).toBe(first);
});

it('uploads a self-contained module exporting every Durable Object class it binds', async () => {
  const { metadata, source } = await uploaded();
  expect(source).toBe(maintenanceServiceSource);
  expect(metadata.main_module).toBe('worker.js');
  // A Worker module cannot import anything; the bundle must have inlined it all.
  expect(source).not.toMatch(/^\s*import\s/m);
  const service = await load(source);
  expect(Object.keys(service).sort()).toEqual([
    'InstallationBuilder',
    'MaintenanceCoordinator',
    'default',
  ]);
  const classes = new Set([
    ...metadata.migrations.new_sqlite_classes,
    ...metadata.bindings.flatMap((b) =>
      b.type === 'durable_object_namespace' && b.class_name ? [b.class_name] : []
    ),
  ]);
  expect([...classes].sort()).toEqual(['InstallationBuilder', 'MaintenanceCoordinator']);
  for (const name of classes) {
    const exported = service[name as 'InstallationBuilder' | 'MaintenanceCoordinator'];
    expect(typeof exported.prototype.fetch).toBe('function');
  }
  expect(typeof service.InstallationBuilder.prototype.alarm).toBe('function');
  expect(typeof service.default.fetch).toBe('function');
});

it('serves the branded pages with the CSP hash of every inline script', async () => {
  const service = await load(maintenanceServiceSource);
  const storage = new Map<string, unknown>();
  const coordinator = new service.MaintenanceCoordinator(
    {
      storage: {
        get: async (key: string) => storage.get(key),
        put: async (key: string, value: unknown) => void storage.set(key, value),
        delete: async (key: string) => storage.delete(key),
      },
    },
    { OWNER_KEY_HASH: await digest('k'), CLAIM_EXPIRES: String(Date.now() + 60000) }
  );
  const env = { MAINTENANCE: { idFromName: () => 'id', get: () => coordinator } };
  const health = await service.default.fetch(new Request('https://svc.example/health'), env);
  expect(await health.json()).toEqual({
    ok: true,
    kind: 'sam-maintenance',
    deploymentConfigured: false,
  });
  const home = await service.default.fetch(new Request('https://svc.example/'), env);
  expect(home.status).toBe(401);
  const html = await home.text();
  const policy = home.headers.get('Content-Security-Policy') ?? '';
  expect(policy).toContain('; script-src ' + maintenanceBrand.scriptHashes);
  expect(html).toContain('<script>' + maintenanceClientScript + '</script>');
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? '');
  expect(scripts.length).toBeGreaterThan(1);
  for (const script of scripts)
    expect(policy).toContain(`'sha256-${createHash('sha256').update(script).digest('base64')}'`);
});

it('starts the builder container with the supervisor source unchanged', async () => {
  vi.stubGlobal('fetch', vi.fn(supportedSourceFetch));
  const service = await load(maintenanceServiceSource);
  const values = new Map<string, unknown>();
  const start = vi.fn();
  const builder = new service.InstallationBuilder(
    {
      storage: {
        get: async (key: string) => structuredClone(values.get(key)),
        put: async (key: string, value: unknown) => void values.set(key, structuredClone(value)),
        setAlarm: async () => {},
        deleteAlarm: async () => {},
      },
      container: { start, destroy: async () => {}, inspect: async () => null },
    },
    {
      BUILDER_CONTROL_SECRET: 'control',
      CF_ACCOUNT_ID: 'a'.repeat(32),
      CF_API_TOKEN: 't',
      CF_RUNTIME_API_TOKEN: 't',
      R2_ACCESS_KEY_ID: 'k',
      R2_SECRET_ACCESS_KEY: 's',
      PULUMI_CONFIG_PASSPHRASE: 'p',
      SAM_ARTIFACTS_BUCKET: 'b',
    }
  );
  const response = await builder.fetch(
    new Request('https://builder/start', {
      method: 'POST',
      headers: { Authorization: 'Bearer control' },
      body: JSON.stringify({
        jobId: 'b'.repeat(32),
        sourceCommit: 'c'.repeat(40),
        accountId: 'a'.repeat(32),
        zoneId: 'd'.repeat(32),
        zoneName: 'example.com',
        baseDomain: 'sam.example.com',
        environment: 'production',
        prefix: 's123abc',
        ownerEmail: 'person@example.com',
        workersDev: { action: 'preserve', subdomain: 'account' },
      }),
    })
  );
  expect(response.status).toBe(202);
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0]?.[0].entrypoint).toEqual(['node', '-e', BUILDER_SUPERVISOR]);
  expect(BUILDER_SUPERVISOR).toContain('async function restoreCanonicalSource(');
});
