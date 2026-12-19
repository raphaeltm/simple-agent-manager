// The installation service updating its own Worker after a successful job, driven
// end to end: the owner approves a deploy on the coordinator, the real builder
// runs it in a fake container, the container reports completion with the deployed
// commit's service bundle, and the next page view makes the service upload that
// bundle to a fake Cloudflare API. Runs against both the sources and the bundle.
import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SERVICE_VERSION_PLACEHOLDER, stampServiceVersion } from '../scripts/build-service.mjs';
import {
  maintenanceServiceSource,
  maintenanceServiceVersion,
} from '../src/maintenance-service.generated';
import { digest } from '../src/security';
import { service, underTest } from './service-under-test';
import { supportedSourceFetch } from './source-policy-fixture';

const target = 'https://owner.example.workers.dev',
  installer = 'https://install.example.com',
  account = 'c'.repeat(32),
  scriptName = 'sam-maintenance-unit',
  bucket = 'sam-maintenance-unit-builds',
  commit = 'a'.repeat(40);
const runningVersion =
  underTest === 'bundle' ? maintenanceServiceVersion : SERVICE_VERSION_PLACEHOLDER;
const Coordinator = service.MaintenanceCoordinator as unknown as new (
  state: unknown,
  env: Record<string, unknown>
) => { fetch(request: Request): Promise<Response>; alarm(): Promise<void> };
const Builder = service.InstallationBuilder as unknown as new (
  ctx: unknown,
  env: Record<string, unknown>
) => { fetch(request: Request): Promise<Response> };

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
/** A stamped bundle as service-artifact.mjs would produce it for the deployed commit. */
function deployedBundle(text = 'export default { fetch() { return new Response("next"); } };') {
  const { source, version } = stampServiceVersion(
    `${text}\nconst version = '${SERVICE_VERSION_PLACEHOLDER}';\n`
  );
  const bytes = Buffer.from(source, 'utf8');
  return {
    source,
    bytes,
    report: { status: 'ready', version, sha256: sha256(bytes), bytes: bytes.length },
  };
}
function memoryStorage() {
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
    async transaction<T>(action: (s: typeof storage) => Promise<T>) {
      return action(storage);
    },
    async setAlarm() {},
    async deleteAlarm() {},
  };
  return { values, storage };
}

async function world(options: { upload?: () => Response | Promise<Response> } = {}) {
  const coordinatorStorage = memoryStorage(),
    builderStorage = memoryStorage();
  // The private bucket the builder writes and the coordinator reads.
  const objects = new Map<string, Uint8Array>();
  const artifacts = {
    put: vi.fn(async (key: string, value: unknown) => {
      if (value instanceof ArrayBuffer) objects.set(key, new Uint8Array(value.slice(0)));
    }),
    get: vi.fn(async (key: string) => {
      const value = objects.get(key);
      return value ? { arrayBuffer: async () => value.slice().buffer } : null;
    }),
    delete: vi.fn(async (key: string) => {
      objects.delete(key);
    }),
  };
  // The container: its supervisor reports status and serves the bundle it built.
  let progress: Record<string, unknown> = { state: 'running' };
  let bundle: Uint8Array | null = null;
  let nonce = '';
  let info: unknown = null;
  const containerFetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (new Headers(init?.headers).get('Authorization') !== 'Bearer ' + nonce)
      return new Response(null, { status: 403 });
    if (url.endsWith('/status')) return Response.json(progress);
    if (url.endsWith('/service-bundle') && bundle) return new Response(bundle);
    return new Response(null, { status: 404 });
  });
  const container = {
    start: vi.fn((start: { env: Record<string, string>; labels: unknown }) => {
      nonce = start.env.SAM_JOB_NONCE ?? '';
      info = { labels: start.labels };
    }),
    destroy: vi.fn(async () => {
      info = null;
    }),
    inspect: vi.fn(async () => info),
    getTcpPort: vi.fn(() => ({ fetch: containerFetch })),
  };
  // Cloudflare's API: records every script upload.
  const uploads: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith('https://api.cloudflare.com/')) return supportedSourceFetch(input, init);
      // This deployment token holds no Artifacts permission: builds use GitHub (internal-repo.ts).
      if (url.includes('/artifacts/'))
        return Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 });
      uploads.push({ url, init: init ?? {} });
      return options.upload?.() ?? Response.json({ success: true, result: { id: scriptName } });
    })
  );
  const env: Record<string, unknown> = {
    INSTALLER_ORIGIN: installer,
    OWNER_KEY_HASH: await digest('claim-key'),
    CLAIM_EXPIRES: String(Date.now() + 60000),
    INSTALLATION_ID: scriptName,
    CF_ACCOUNT_ID: account,
    SAM_ARTIFACTS_BUCKET: bucket,
    BUILDER_CONTROL_SECRET: 'builder-control',
    CF_API_TOKEN: 'private-deployment-token',
    CF_RUNTIME_API_TOKEN: 'private-runtime-token',
    R2_ACCESS_KEY_ID: 'private-r2-id',
    R2_SECRET_ACCESS_KEY: 'private-r2-secret',
    PULUMI_CONFIG_PASSPHRASE: 'private-passphrase',
    BUILDER_ARTIFACTS: artifacts,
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
  const builder = new Builder({ storage: builderStorage.storage, container }, env);
  env.BUILDER = { idFromName: () => 'installation', get: () => builder };
  let coordinator = new Coordinator({ storage: coordinatorStorage.storage }, env);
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
  /**
   * What the owner sees once both alarms have run: the builder's observes the container, the
   * coordinator's records the outcome and runs the self-update (page views only read).
   */
  const view = async () => {
    await (builder as unknown as { alarm(): Promise<void> }).alarm();
    await coordinator.alarm();
    const parts = await Promise.all(
      ['overview', 'source', 'agents', 'settings'].map((name) =>
        coordinator.fetch(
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
    request,
    view,
    artifacts,
    objects,
    uploads,
    containerFetch,
    manifest: () =>
      coordinatorStorage.values.get('installation') as {
        lastSuccessfulCommit?: string;
        requestedJob?: { id: string };
        serviceUpdate?: Record<string, unknown>;
      },
    setManifest: (value: unknown) => coordinatorStorage.values.set('installation', value),
    /** The service's Durable Object restarting, as a Worker upload makes it. */
    restart() {
      coordinator = new Coordinator({ storage: coordinatorStorage.storage }, env);
    },
    finish(state: 'completed' | 'failed', served: Uint8Array | null, report?: unknown) {
      bundle = served;
      progress = { state, ...(report ? { serviceBundle: report } : {}) };
    },
  };
}
async function deployToCompletion(
  w: Awaited<ReturnType<typeof world>>,
  served: Uint8Array | null,
  report?: unknown
) {
  expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
  w.finish('completed', served, report);
  return w.view();
}
async function uploadForm(upload: { init: RequestInit }) {
  const form = upload.init.body as FormData;
  return {
    metadata: JSON.parse(await (form.get('metadata') as Blob).text()) as Record<string, unknown> & {
      bindings: Record<string, unknown>[];
    },
    source: Buffer.from(await (form.get('worker.js') as Blob).arrayBuffer()),
  };
}
afterEach(() => vi.unstubAllGlobals());

describe('the installation service updating itself', () => {
  it('uploads the deployed commit’s bundle exactly once after a successful deploy, keeping every binding', async () => {
    const w = await world();
    const next = deployedBundle();
    const page = await deployToCompletion(w, next.bytes, next.report);
    expect(page.status).toBe(200);
    expect(w.manifest().lastSuccessfulCommit).toBe(commit);
    expect(w.uploads).toHaveLength(1);
    const [upload] = w.uploads;
    expect(upload!.url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${scriptName}`
    );
    expect(upload!.init.method).toBe('PUT');
    expect(new Headers(upload!.init.headers).get('Authorization')).toBe(
      'Bearer private-deployment-token'
    );
    const { metadata, source } = await uploadForm(upload!);
    expect(source.equals(next.bytes)).toBe(true);
    // Vars and secrets stay as they are; none is re-sent, so no secret leaves the service.
    expect(metadata.keep_bindings).toEqual(['plain_text', 'json', 'secret_text', 'secret_key']);
    // An upload without it would turn Workers Logs off again.
    expect(metadata.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
    expect(metadata.bindings).toEqual([
      {
        type: 'durable_object_namespace',
        name: 'MAINTENANCE',
        class_name: 'MaintenanceCoordinator',
      },
      { type: 'durable_object_namespace', name: 'BUILDER', class_name: 'InstallationBuilder' },
      { type: 'r2_bucket', name: 'BUILDER_ARTIFACTS', bucket_name: bucket },
    ]);
    expect(metadata.containers).toEqual([{ class_name: 'InstallationBuilder' }]);
    expect(metadata).not.toHaveProperty('migrations');
    expect(metadata.code_update_strategy).toEqual({ mode: 'immediate' });
    expect(metadata.main_module).toBe('worker.js');
    expect(JSON.stringify(metadata)).not.toContain('private-');
    expect(w.manifest().serviceUpdate).toMatchObject({
      status: 'updated',
      sourceCommit: commit,
      version: next.report.version,
      attempts: 1,
    });
    expect(await page.text()).toContain('This service updated itself');
    // The stored bundle is removed once the outcome is final.
    expect([...w.objects.keys()]).toEqual([]);
    // Later page views and a Durable Object restart do not upload again.
    await w.view();
    w.restart();
    await w.view();
    expect(w.uploads).toHaveLength(1);
  });

  it('keeps the deploy successful and shows the failure when the upload is refused', async () => {
    const w = await world({
      upload: () => Response.json({ success: false, errors: [{ code: 10021 }] }, { status: 400 }),
    });
    const next = deployedBundle();
    const html = await (await deployToCompletion(w, next.bytes, next.report)).text();
    expect(w.manifest().lastSuccessfulCommit).toBe(commit);
    expect(html).toContain('SAM is live');
    expect(html).toContain('This service could not update itself');
    expect(html).toContain('Cloudflare refused the upload (400, code 10021)');
    expect(w.manifest().serviceUpdate).toMatchObject({ status: 'failed', attempts: 1 });
    await w.view();
    expect(w.uploads).toHaveLength(1);
  });

  it('treats a lost connection after sending as unconfirmed, not failed', async () => {
    let calls = 0;
    const w = await world({
      upload: async () => {
        if (calls++ === 0) throw new TypeError('network connection lost');
        return Response.json({ success: true, result: {} });
      },
    });
    const next = deployedBundle();
    const html = await (await deployToCompletion(w, next.bytes, next.report)).text();
    expect(w.manifest().serviceUpdate).toMatchObject({ status: 'uploading', attempts: 1 });
    expect(html).not.toContain('could not update itself');
    // The next reconcile retries, since this version is not the one running.
    await w.view();
    expect(w.uploads).toHaveLength(2);
    expect(w.manifest().serviceUpdate).toMatchObject({ status: 'updated', attempts: 2 });
  });

  it('never updates itself from a failed deploy', async () => {
    const w = await world();
    const next = deployedBundle();
    expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    w.finish('failed', next.bytes, next.report);
    const html = await (await w.view()).text();
    expect(html).toContain('Installation needs attention');
    expect(w.uploads).toHaveLength(0);
    expect(w.containerFetch.mock.calls.some(([url]) => url.endsWith('/service-bundle'))).toBe(
      false
    );
    expect(w.artifacts.put.mock.calls.some(([key]) => key.endsWith('/service-bundle.js'))).toBe(
      false
    );
    expect(w.manifest().serviceUpdate).toBeUndefined();
  });

  it('refuses a bundle that does not match what the builder reported', async () => {
    const w = await world();
    const next = deployedBundle();
    const tampered = Buffer.from(next.source.replace('next', 'evil'), 'utf8');
    const html = await (await deployToCompletion(w, tampered, next.report)).text();
    expect(w.uploads).toHaveLength(0);
    expect(html).toContain('SAM is live');
    expect(html).toContain('The service bundle did not verify');
  });

  it('refuses a bundle whose embedded version is not its own hash', async () => {
    const w = await world();
    const next = deployedBundle();
    const forged = Buffer.from(next.source.replace(next.report.version, 'f'.repeat(64)), 'utf8');
    const report = { ...next.report, version: 'f'.repeat(64), sha256: sha256(forged) };
    await deployToCompletion(w, forged, report);
    expect(w.uploads).toHaveLength(0);
    expect(w.manifest().serviceUpdate).toMatchObject({ status: 'failed' });
  });

  it('records a source without a service bundle quietly and uploads nothing', async () => {
    const w = await world();
    const html = await (await deployToCompletion(w, null, { status: 'unavailable' })).text();
    expect(w.uploads).toHaveLength(0);
    expect(w.manifest().serviceUpdate).toMatchObject({ status: 'unavailable' });
    expect(html).toContain('SAM is live');
    expect(html).not.toContain('could not update itself');
  });

  it('confirms an upload interrupted by the restart it caused from its own running version', async () => {
    const w = await world();
    const next = deployedBundle();
    await deployToCompletion(w, next.bytes, next.report);
    const manifest = w.manifest();
    w.setManifest({
      ...manifest,
      serviceUpdate: { ...manifest.serviceUpdate, status: 'uploading', version: runningVersion },
    });
    w.restart();
    await w.view();
    expect(w.uploads).toHaveLength(1);
    expect(w.manifest().serviceUpdate).toMatchObject({
      status: 'updated',
      version: runningVersion,
    });
  });

  it('retries an unconfirmed upload a bounded number of times, then reports it', async () => {
    const w = await world({
      upload: async () => {
        throw new TypeError('network connection lost');
      },
    });
    const next = deployedBundle();
    await deployToCompletion(w, next.bytes, next.report);
    await w.view();
    await w.view();
    expect(w.uploads).toHaveLength(3);
    expect(w.manifest().serviceUpdate).toMatchObject({ status: 'uploading', attempts: 3 });
    const html = await (await w.view()).text();
    expect(w.uploads).toHaveLength(3);
    expect(w.manifest().serviceUpdate).toMatchObject({ status: 'failed', attempts: 3 });
    expect(html).toContain('The upload was not confirmed');
    expect(html).toContain('SAM is live');
  });

  it.runIf(underTest === 'bundle')(
    'does not upload the version it is already running',
    async () => {
      const w = await world();
      const bytes = Buffer.from(maintenanceServiceSource, 'utf8');
      await deployToCompletion(w, bytes, {
        status: 'ready',
        version: maintenanceServiceVersion,
        sha256: sha256(bytes),
        bytes: bytes.length,
      });
      expect(w.uploads).toHaveLength(0);
      expect(w.manifest().serviceUpdate).toMatchObject({ status: 'current' });
    }
  );
});
