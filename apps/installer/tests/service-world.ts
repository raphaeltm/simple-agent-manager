// The service under test, end to end through the real coordinator and builder Durable Object
// code: only Cloudflare's API, GitHub and the containers are stand-ins. Shared by the internal
// repo and agent API suites.
import { afterEach, vi } from 'vitest';

import { digest } from '../src/security';
import { fakeArtifacts } from './internal-repo-fixture';
import { service } from './service-under-test';
import { releaseAt, supportedProtocol, supportedSourceFetch } from './source-policy-fixture';

export const Coordinator = service.MaintenanceCoordinator as unknown as new (
  state: unknown,
  env: Record<string, unknown>
) => { fetch(request: Request): Promise<Response>; alarm(): Promise<void> };
export const Builder = service.InstallationBuilder as unknown as new (
  ctx: unknown,
  env: Record<string, unknown>
) => { fetch(request: Request): Promise<Response>; alarm(): Promise<void> };

export const target = 'https://owner.example.workers.dev',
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

export function memoryStorage() {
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
export function builderInstance(env: Record<string, unknown>) {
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

export async function world(
  options: {
    permission?: 'ok' | 'forbidden' | 'no-product';
    /** Answers a request before the default stand-ins, or returns undefined to pass it on. */
    fetch?: (
      url: string,
      init?: RequestInit
    ) => Promise<Response | undefined> | Response | undefined;
  } = {}
) {
  const artifacts = fakeArtifacts(account);
  artifacts.state.mode = options.permission ?? 'ok';
  const githubReads: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const answered = await options.fetch?.(url, init);
      if (answered) return answered;
      if (artifacts.handles(url)) return artifacts.handle(url, init);
      const release = releaseAt(url, later);
      if (release) return release;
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
    // Retries without waiting: retry timing has its own tests (github-read.test.ts).
    GITHUB_READ_BACKOFF_MS: '0',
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
  const real = new Coordinator({ storage: coordinatorMemory.storage }, env);
  const rawAlarm = () => real.alarm();
  // `coordinator.alarm()` fires the alarm at its scheduled time: the internal repo routine is due
  // (job-watch.ts gates it on `repoAlarmAt`, which only the passage of time would reach here).
  const coordinator = {
    fetch: (request: Request) => real.fetch(request),
    alarm: async () => {
      coordinatorMemory.values.set('repoAlarmAt', 0);
      await real.alarm();
    },
  };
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
  /** Every section of the owner dashboard, as the page's script loads them. */
  const sections = async () => {
    const parts = await Promise.all(
      ['overview', 'source', 'agents', 'settings'].map((name) =>
        coordinator.fetch(
          new Request(target + '/sections/' + name, {
            headers: { Cookie: cookie, 'X-SAM-Section': '1' },
          })
        )
      )
    );
    return (await Promise.all(parts.map((part) => part.text()))).join('');
  };
  /**
   * Posts `body` to `path` when given, then reads what the owner's dashboard shows once the
   * coordinator alarm has caught up. Page views read stored state only, so the alarm is the real
   * trigger of what they used to do live: its job watch and its light repo refresh. The first
   * read arms the alarm the way an owner's visit does.
   */
  const page = async (path = '/', body?: Record<string, string>) => {
    if (body) await request(path, body);
    await sections();
    await rawAlarm();
    return sections();
  };
  return {
    cookie,
    /** The coordinator alarm firing before the internal repo routine is due (a job check). */
    rawAlarm,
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
export const flat = (html: string) =>
  html
    .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
