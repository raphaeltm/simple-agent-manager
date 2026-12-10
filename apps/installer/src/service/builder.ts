// The installation builder Durable Object. It owns one container job at a time.
// No public Worker route forwards to it: only the coordinator reaches it, with
// BUILDER_CONTROL_SECRET. Native API: /containers/api/durable-object-container/.
import {
  captureServiceBundle,
  type ReportedServiceBundle,
  serviceBundleMaxBytes,
  type ServiceBundleRecord,
} from './builder-bundle';
import { BUILDER_SUPERVISOR } from './builder-supervisor';
import {
  builderSafeCheckpoint,
  builderSafeFailure,
  builderSafeSourceIdentity,
  builderSafeTrust,
  type ReportedCheckpoint,
  type ReportedFailure,
  type ReportedSourceIdentity,
  type ReportedTrust,
  type SourceIdentity,
} from './builder-validate';
import { proofMatches, type SourceProof, verifySource } from './source-policy';
import type { BuildCheckpoint, BuilderJobConfig, BuildFailure, ServiceEnv } from './types';

// standard-4 (4 vCPU / 12 GiB / 20 GB) costs ~1.8x standard-3 per second, but the
// build is CPU-bound Go/TS compilation; BUILDER_INSTANCE overrides within the list below.
const DEFAULT_BUILDER_INSTANCE = 'standard-4';
const INSTANCES = ['standard-1', 'standard-2', 'standard-3', 'standard-4'];
const ACTIVE = ['starting', 'running'];
const RESUMABLE = ['failed', 'interrupted', 'timed_out', 'cancelled'];
const REQUIRED = [
  'CF_API_TOKEN',
  'CF_RUNTIME_API_TOKEN',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'PULUMI_CONFIG_PASSPHRASE',
  'SAM_ARTIFACTS_BUCKET',
] as const;

export interface BuilderJob {
  id: string;
  config: BuilderJobConfig;
  checkpoint?: BuildCheckpoint;
  sourceValidation?: SourceProof;
  sourceIdentity?: SourceIdentity;
  status: string;
  startedAt: number;
  deadline: number;
  nonce: string;
  pollSeconds: number;
  stopping?: boolean;
  failure?: BuildFailure;
  result?: { setupToken: string; appUrl: string };
  /** The deployed commit's own service bundle, captured on completion (builder-bundle.ts). */
  serviceBundle?: ServiceBundleRecord;
}
/** The container and storage surface the builder uses. */
export interface BuilderContext {
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    setAlarm(time: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
  container: {
    start(options: {
      image: string;
      instance: string;
      enableInternet: boolean;
      entrypoint: string[];
      env: Record<string, string>;
      labels: Record<string, string>;
    }): void;
    destroy(reason?: string): Promise<void>;
    inspect(): Promise<{ labels?: Record<string, string> } | null | undefined>;
    getTcpPort(port: number): { fetch(url: string, init?: RequestInit): Promise<Response> };
  };
}
/** The start/resume request body; every field is validated before use. */
interface JobInput {
  jobId: string;
  sourceCommit: string;
  environment: string;
  accountId: string;
  zoneId: string;
  zoneName: unknown;
  baseDomain: string;
  prefix: string;
  previousSourceCommit?: string;
  ownerEmail: string;
  workersDev?: { action: string; subdomain: string };
  adoption?: { stateBucket: string; takeover: boolean } | null;
}
interface ContainerStatus {
  state?: unknown;
  sourceIdentity?: ReportedSourceIdentity;
  checkpoint?: ReportedCheckpoint;
  result?: { setupToken?: unknown; appUrl?: unknown };
  runtimeTrust?: ReportedTrust;
  failure?: ReportedFailure;
  serviceBundle?: ReportedServiceBundle;
}

function builderJson(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}
const domain = (x: unknown): x is string =>
  typeof x === 'string' &&
  x.length <= 253 &&
  x.includes('.') &&
  x.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));

export class InstallationBuilder {
  ctx: BuilderContext;
  env: ServiceEnv;
  queue: Promise<unknown>;
  constructor(ctx: BuilderContext, env: ServiceEnv) {
    this.ctx = ctx;
    this.env = env;
    this.queue = Promise.resolve();
  }
  serialized<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(action);
    this.queue = pending.catch(() => undefined);
    return pending;
  }
  async fetch(request: Request): Promise<Response> {
    return this.serialized(async () => {
      try {
        return await this.handle(request);
      } catch {
        return builderJson({ error: 'BUILDER_UNAVAILABLE' }, 503);
      }
    });
  }
  async handle(request: Request): Promise<Response> {
    if (
      !this.env.BUILDER_CONTROL_SECRET ||
      request.headers.get('Authorization') !== 'Bearer ' + this.env.BUILDER_CONTROL_SECRET
    )
      return builderJson({ error: 'FORBIDDEN' }, 403);
    const path = new URL(request.url).pathname;
    if (path === '/status' && request.method === 'GET') {
      await this.reconcile();
      return builderJson(this.publicJob(await this.ctx.storage.get<BuilderJob>('job')));
    }
    if (path === '/result' && request.method === 'GET') {
      await this.reconcile();
      const job = await this.ctx.storage.get<BuilderJob>('job');
      return builderJson(job?.result || { error: 'RESULT_UNAVAILABLE' }, job?.result ? 200 : 409);
    }
    if (path === '/cancel' && request.method === 'POST') {
      const job = await this.ctx.storage.get<BuilderJob>('job');
      if (!job) return builderJson({ error: 'NO_JOB' }, 404);
      await this.stop(job, 'cancelled');
      return builderJson(this.publicJob(job));
    }
    if ((path === '/start' || path === '/resume') && request.method === 'POST')
      return this.startOrResume(path, await request.text());
    return builderJson({ error: 'NOT_FOUND' }, 404);
  }
  async startOrResume(path: string, raw: string): Promise<Response> {
    if (raw.length > 8192) return builderJson({ error: 'INVALID_JOB' }, 400);
    let input: JobInput | null;
    try {
      input = JSON.parse(raw);
    } catch {
      return builderJson({ error: 'INVALID_JOB' }, 400);
    }
    const previous = await this.ctx.storage.get<BuilderJob>('job');
    if (path === '/resume') {
      // A JSON `null` body throws here, which fetch() reports as BUILDER_UNAVAILABLE.
      if (
        !previous ||
        (input as JobInput).jobId !== previous.id ||
        !RESUMABLE.includes(previous.status)
      )
        return builderJson({ error: 'NOT_RESUMABLE' }, 409);
      if (!proofMatches(previous.sourceValidation, previous.config))
        return builderJson({ error: 'SOURCE_NOT_VALIDATED' }, 409);
      // Destroy first, including on uncertain startup/monitor results. Never attach
      // a second deployment process to a container whose status is unknown.
      await this.ctx.container.destroy('SAM explicit resume');
      await this.launch(
        previous.config,
        previous.id,
        previous.checkpoint,
        previous.sourceValidation,
        previous.sourceIdentity
      );
      return builderJson(this.publicJob(await this.ctx.storage.get<BuilderJob>('job')), 202);
    }
    if (previous && ACTIVE.includes(previous.status))
      return builderJson({ error: 'JOB_ACTIVE' }, 409);
    const config = validJob(input, this.env.CF_ACCOUNT_ID);
    if (!config) return builderJson({ error: 'INVALID_JOB' }, 400);
    const verified = await verifySource(
      config.sourceCommit,
      config.previousSourceCommit,
      config.adoption ? ['adoption'] : []
    );
    if (!verified.ok)
      return builderJson(
        { error: 'SOURCE_NOT_SUPPORTED', reason: verified.reason },
        verified.reason === 'source-unavailable' ? 503 : 409
      );
    await this.ctx.container.destroy('SAM clean job boundary');
    await this.launch(config, String(input?.jobId), undefined, verified.proof);
    return builderJson(this.publicJob(await this.ctx.storage.get<BuilderJob>('job')), 202);
  }
  publicJob(job: BuilderJob | undefined) {
    return job
      ? {
          jobId: job.id,
          status: job.status,
          sourceCommit: job.config.sourceCommit,
          deadline: job.deadline,
          ...(job.startedAt ? { startedAt: job.startedAt } : {}),
          checkpoint: job.checkpoint,
          ...(job.failure ? { failure: job.failure } : {}),
          ...(job.serviceBundle ? { serviceBundle: job.serviceBundle } : {}),
        }
      : { status: 'idle' };
  }
  async persist(job: BuilderJob): Promise<void> {
    await this.ctx.storage.put('job', job);
    if (this.env.BUILDER_ARTIFACTS) {
      try {
        await this.env.BUILDER_ARTIFACTS.put(
          'installer/jobs/' + job.id + '/state.json',
          JSON.stringify(this.publicJob(job))
        );
      } catch {
        /* Durable Object remains the authoritative checkpoint. */
      }
    }
  }
  async launch(
    config: BuilderJobConfig,
    id: string,
    checkpoint: BuildCheckpoint | undefined,
    sourceValidation: SourceProof | undefined,
    sourceIdentity?: SourceIdentity
  ): Promise<void> {
    const seconds = Number(this.env.BUILDER_MAX_SECONDS || 3600),
      poll = Number(this.env.BUILDER_POLL_SECONDS || 15),
      instance = this.env.BUILDER_INSTANCE || DEFAULT_BUILDER_INSTANCE;
    if (
      !Number.isInteger(seconds) ||
      seconds < 60 ||
      seconds > 14400 ||
      !Number.isInteger(poll) ||
      poll < 5 ||
      poll > 60 ||
      !INSTANCES.includes(instance)
    )
      throw new Error('Invalid builder limits');
    if (REQUIRED.some((key) => typeof this.env[key] !== 'string' || !this.env[key]))
      throw new Error('Missing builder authority');
    const nonce = [...crypto.getRandomValues(new Uint8Array(32))]
      .map((x) => x.toString(16).padStart(2, '0'))
      .join('');
    const job: BuilderJob = {
      id,
      config,
      checkpoint,
      sourceValidation,
      sourceIdentity,
      status: 'starting',
      startedAt: Date.now(),
      deadline: Date.now() + seconds * 1000,
      nonce,
      pollSeconds: poll,
    };
    await this.persist(job);
    await this.ctx.storage.setAlarm(Math.min(job.deadline, Date.now() + poll * 1000));
    const env: Record<string, string> = {
      SAM_JOB_NONCE: nonce,
      SAM_SOURCE_COMMIT: config.sourceCommit,
      SAM_BUILD_CACHE_BUCKET:
        config.adoption?.stateBucket || config.prefix + '-pulumi-state-' + config.environment,
      SAM_ENGINE_CONFIG: JSON.stringify(config),
      SAM_JOB_DIRECTORY: '/sam/job',
      CF_ACCOUNT_ID: config.accountId,
      SAM_ENGINE_CHECKPOINT: checkpoint ? JSON.stringify(checkpoint) : '',
      SAM_SERVICE_BUNDLE_TIMEOUT_SECONDS: this.env.SERVICE_BUNDLE_BUILD_SECONDS || '300',
      // The optional bundle step ends early enough for two polls to see the deploy completed.
      SAM_SERVICE_BUNDLE_DEADLINE: String(job.deadline - (poll * 2 + 30) * 1000),
    };
    if (sourceIdentity) env.SAM_SOURCE_IDENTITY = JSON.stringify(sourceIdentity);
    // Optional prebuilt-artifact publisher; the engine verifies every byte and builds without it.
    if (
      typeof this.env.ARTIFACT_BASE_URL === 'string' &&
      /^https:\/\/[^\s?#@]{1,500}$/.test(this.env.ARTIFACT_BASE_URL)
    )
      env.SAM_ARTIFACT_BASE_URL = this.env.ARTIFACT_BASE_URL;
    for (const key of REQUIRED) env[key] = this.env[key] ?? '';
    this.ctx.container.start({
      image: 'cloudflare/debian-trixie',
      instance,
      enableInternet: true,
      entrypoint: ['node', '-e', BUILDER_SUPERVISOR],
      env,
      labels: { job: id },
    });
    job.status = 'running';
    await this.persist(job);
  }
  async stop(job: BuilderJob, status: string): Promise<void> {
    // Persist terminal intent before destroy, retaining the alarm until stop succeeds.
    job.status = status;
    job.stopping = true;
    await this.ctx.storage.put('job', job);
    await this.ctx.container.destroy('SAM builder ' + status);
    delete job.stopping;
    await this.ctx.storage.put('job', job);
    await this.ctx.storage.deleteAlarm();
    await this.persist(job);
  }
  async reconcile(): Promise<void> {
    const job = await this.ctx.storage.get<BuilderJob>('job');
    if (!job) return;
    if (job.stopping) {
      await this.stop(job, job.status);
      return;
    }
    if (!ACTIVE.includes(job.status)) return;
    if (Date.now() >= job.deadline) {
      await this.stop(job, 'timed_out');
      return;
    }
    // Keep an alarm armed even when inspect/status transport fails.
    await this.ctx.storage.setAlarm(Math.min(job.deadline, Date.now() + job.pollSeconds * 1000));
    const info = await this.ctx.container.inspect();
    if (!info) {
      job.status = 'interrupted';
      await this.persist(job);
      await this.ctx.storage.deleteAlarm();
      return;
    }
    if (info.labels?.job !== job.id) {
      await this.stop(job, 'failed');
      return;
    }
    try {
      await this.observe(job);
    } catch {
      /* Status is advisory; the durable absolute deadline still stops compute. */
    }
  }
  async observe(job: BuilderJob): Promise<void> {
    const port = this.ctx.container.getTcpPort(8080);
    const statusUrl = 'http://builder/status'; // NOSONAR S5332: private workerd getTcpPort transport to this DO's container, never public HTTP.
    const response = await port.fetch(statusUrl, {
      headers: { Authorization: 'Bearer ' + job.nonce },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return;
    const text = await response.text();
    if (text.length > 65536) {
      await this.stop(job, 'failed');
      return;
    }
    const value: ContainerStatus = JSON.parse(text);
    if (value.sourceIdentity) {
      const identity = builderSafeSourceIdentity(value.sourceIdentity, job.config.sourceCommit);
      if (
        !identity ||
        (job.sourceIdentity && JSON.stringify(job.sourceIdentity) !== JSON.stringify(identity))
      ) {
        await this.stop(job, 'failed');
        return;
      }
      job.sourceIdentity = identity;
    }
    const checkpoint = builderSafeCheckpoint(value.checkpoint);
    if (checkpoint) job.checkpoint = checkpoint;
    const result = value.result;
    if (
      result &&
      typeof result.setupToken === 'string' &&
      result.setupToken.length >= 16 &&
      result.setupToken.length <= 4096 &&
      result.appUrl === 'https://app.' + job.config.baseDomain
    )
      job.result = { setupToken: result.setupToken, appUrl: result.appUrl };
    if (value.runtimeTrust && this.env.BUILDER_ARTIFACTS) {
      const selected = builderSafeTrust(value.runtimeTrust);
      if (selected)
        await this.env.BUILDER_ARTIFACTS.put(
          'installer/jobs/' + job.id + '/codex-trust.json',
          JSON.stringify(selected)
        );
    }
    const failure = builderSafeFailure(value.failure);
    if (failure) job.failure = failure;
    if (value.state === 'completed')
      // Before stop destroys the container that holds the bundle.
      job.serviceBundle = await captureServiceBundle({
        port,
        nonce: job.nonce,
        jobId: job.id,
        reported: value.serviceBundle,
        artifacts: this.env.BUILDER_ARTIFACTS,
        maxBytes: serviceBundleMaxBytes(this.env.SERVICE_BUNDLE_MAX_BYTES),
      });
    if (value.state === 'completed' || value.state === 'failed') {
      await this.stop(job, value.state);
      return;
    }
    await this.persist(job);
  }
  async alarm(): Promise<void> {
    return this.serialized(async () => {
      try {
        await this.reconcile();
      } catch {
        const job = await this.ctx.storage.get<BuilderJob>('job');
        if (job && (ACTIVE.includes(job.status) || job.stopping))
          await this.ctx.storage.setAlarm(Math.min(job.deadline, Date.now() + 5000));
      }
    });
  }
}

/** Validates a /start body into the exact job config the engine receives, or null. */
function validJob(input: JobInput | null, accountId: string | undefined): BuilderJobConfig | null {
  if (
    !input ||
    typeof input !== 'object' ||
    !/^[a-f0-9]{32}$/.test(input.jobId) ||
    !/^[a-f0-9]{40}$/.test(input.sourceCommit) ||
    !(input.adoption === undefined
      ? ['production', 'staging'].includes(input.environment)
      : typeof input.environment === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(input.environment)) ||
    !/^[a-f0-9]{32}$/.test(input.accountId) ||
    !/^[a-f0-9]{32}$/.test(input.zoneId) ||
    input.accountId !== accountId
  )
    return null;
  if (
    !domain(input.zoneName) ||
    !domain(input.baseDomain) ||
    (input.baseDomain !== input.zoneName && !input.baseDomain.endsWith('.' + input.zoneName)) ||
    !(input.adoption === undefined
      ? /^s[a-f0-9]{6}$/.test(input.prefix)
      : typeof input.prefix === 'string' &&
        /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(input.prefix)) ||
    (input.previousSourceCommit !== undefined &&
      !/^[a-f0-9]{40}$/.test(input.previousSourceCommit)) ||
    typeof input.ownerEmail !== 'string' ||
    input.ownerEmail.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.ownerEmail)
  )
    return null;
  const workersDev = input.workersDev;
  if (
    !workersDev ||
    !['create', 'preserve'].includes(workersDev.action) ||
    typeof workersDev.subdomain !== 'string' ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workersDev.subdomain)
  )
    return null;
  // A takeover of an existing deployment keeps that deployment's own names (installer-engine-adoption.ts).
  const adoption = input.adoption;
  if (
    adoption !== undefined &&
    (!adoption ||
      typeof adoption !== 'object' ||
      Object.keys(adoption).some((key) => key !== 'stateBucket' && key !== 'takeover') ||
      typeof adoption.stateBucket !== 'string' ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(adoption.stateBucket) ||
      typeof adoption.takeover !== 'boolean')
  )
    return null;
  return {
    workersDev: {
      action: workersDev.action === 'create' ? 'create' : 'preserve',
      subdomain: workersDev.subdomain,
    },
    ownerEmail: input.ownerEmail,
    sourceCommit: input.sourceCommit,
    accountId: input.accountId,
    zoneId: input.zoneId,
    zoneName: input.zoneName,
    baseDomain: input.baseDomain,
    environment: input.environment,
    prefix: input.prefix,
    ...(input.previousSourceCommit ? { previousSourceCommit: input.previousSourceCommit } : {}),
    ...(adoption
      ? { adoption: { stateBucket: adoption.stateBucket, takeover: adoption.takeover } }
      : {}),
  };
}
