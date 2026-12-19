// The internal repo sync job: one short container run that fast-forwards the internal
// repo from GitHub main (sync-supervisor.ts). It runs on its own InstallationBuilder
// instance (SOURCE_SYNC_INSTANCE_NAME), so it never shares a job record or container slot
// with a deployment, and the coordinator never runs both at once (repo-sync.ts).
// Only the coordinator reaches it, through the builder's BUILDER_CONTROL_SECRET check.
import type { BuilderContext } from './builder';
import {
  internalRemote,
  internalRepoAccess,
  mintRepoToken,
  revokeRepoToken,
  UPSTREAM_BRANCH,
  UPSTREAM_REMOTE,
} from './internal-repo';
import { SYNC_SUPERVISOR } from './sync-supervisor';
import type { ServiceEnv } from './types';

export const SOURCE_SYNC_INSTANCE_NAME = 'source-sync';
const INSTANCES = ['standard-1', 'standard-2', 'standard-3', 'standard-4'];
const ACTIVE = ['starting', 'running'];
const POLL_SECONDS = 10;
// Defaults sit under Artifacts' per-push caps (64 MiB, 50,000 objects) to leave room for
// protocol overhead; configured values may not exceed the ceilings.
export const DEFAULT_SYNC_MAX_PUSH_BYTES = 48 * 1024 * 1024;
const SYNC_PUSH_BYTES_CEILING = 60 * 1024 * 1024;
export const DEFAULT_SYNC_MAX_PUSH_OBJECTS = 40000;
const SYNC_PUSH_OBJECTS_CEILING = 50000;
const DEFAULT_SYNC_SECONDS = 900;
/** The container's failure vocabulary; anything else is reported as `unexpected`. */
export const SYNC_FAILURES = [
  'tools',
  'fetch-internal',
  'fetch-upstream',
  'commit-too-large',
  'push-rejected',
  'invalid-config',
  'unexpected',
] as const;
export type SyncFailure = (typeof SYNC_FAILURES)[number] | 'timed-out' | 'interrupted';

export interface SyncResult {
  before?: string;
  upstream?: string;
  after?: string;
  pushes?: number;
  upToDate?: boolean;
  /** The internal branch had been rewritten and was moved back onto GitHub's line. */
  repaired?: boolean;
  /** The internal branch shared no history with GitHub's and is refilled from its root. */
  refilled?: boolean;
  /** Batches of an oversized step pushed ahead of it (progress even before main moves). */
  carried?: number;
  /** GitHub main's first-parent commits, and how many the internal branch holds now. */
  total?: number;
  done?: number;
}
interface SyncJob {
  id: string;
  status: string;
  startedAt: number;
  deadline: number;
  nonce: string;
  tokenId?: string;
  finishedAt?: number;
  result?: SyncResult;
  failure?: SyncFailure;
  /** Set until the container is destroyed: a stop that failed is retried by the alarm. */
  stopping?: boolean;
}
/** What the coordinator sees of the last sync job. */
export interface SyncView {
  status: string;
  jobId?: string;
  startedAt?: number;
  finishedAt?: number;
  result?: SyncResult;
  failure?: SyncFailure;
}

function reply(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}
function view(job: SyncJob | undefined): SyncView {
  if (!job) return { status: 'idle' };
  return {
    status: job.status,
    jobId: job.id,
    startedAt: job.startedAt,
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    ...(job.result ? { result: job.result } : {}),
    ...(job.failure ? { failure: job.failure } : {}),
  };
}
const bounded = (value: string | undefined, fallback: number, low: number, high: number) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= low && parsed <= high ? parsed : fallback;
};
export function syncLimits(env: ServiceEnv) {
  return {
    seconds: bounded(env.SOURCE_SYNC_MAX_SECONDS, DEFAULT_SYNC_SECONDS, 120, 3600),
    bytes: bounded(
      env.SOURCE_SYNC_MAX_PUSH_BYTES,
      DEFAULT_SYNC_MAX_PUSH_BYTES,
      1024 * 1024,
      SYNC_PUSH_BYTES_CEILING
    ),
    objects: bounded(
      env.SOURCE_SYNC_MAX_PUSH_OBJECTS,
      DEFAULT_SYNC_MAX_PUSH_OBJECTS,
      100,
      SYNC_PUSH_OBJECTS_CEILING
    ),
    instance: INSTANCES.includes(env.SOURCE_SYNC_INSTANCE || '')
      ? (env.SOURCE_SYNC_INSTANCE as string)
      : 'standard-1',
  };
}

export async function handleSync(
  ctx: BuilderContext,
  env: ServiceEnv,
  path: string,
  request: Request
): Promise<Response> {
  if (path === '/sync/status' && request.method === 'GET') {
    await reconcileSync(ctx, env);
    return reply(view(await ctx.storage.get<SyncJob>('sync')));
  }
  if (path === '/sync/cancel' && request.method === 'POST') {
    const job = await ctx.storage.get<SyncJob>('sync');
    if (job && ACTIVE.includes(job.status)) await stop(ctx, env, job, 'cancelled');
    return reply(view(job));
  }
  if (path === '/sync/start' && request.method === 'POST') return start(ctx, env, request);
  return reply({ error: 'NOT_FOUND' }, 404);
}

async function start(ctx: BuilderContext, env: ServiceEnv, request: Request): Promise<Response> {
  const text = await request.text();
  let id: unknown;
  try {
    const parsed: unknown = text.length <= 256 ? JSON.parse(text) : undefined;
    id =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).jobId : undefined;
  } catch {
    id = undefined;
  }
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id))
    return reply({ error: 'INVALID_JOB' }, 400);
  const previous = await ctx.storage.get<SyncJob>('sync');
  if (previous && ACTIVE.includes(previous.status)) return reply({ error: 'SYNC_ACTIVE' }, 409);
  const access = internalRepoAccess(env);
  if (!access) return reply({ error: 'NO_INTERNAL_REPO' }, 409);
  const limits = syncLimits(env);
  await ctx.container.destroy('SAM sync job boundary');
  const token = await mintRepoToken(access, 'write', limits.seconds + 120);
  if (!token) return reply({ error: 'TOKEN_UNAVAILABLE' }, 503);
  const nonce = [...crypto.getRandomValues(new Uint8Array(32))]
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('');
  const job: SyncJob = {
    id,
    status: 'starting',
    startedAt: Date.now(),
    deadline: Date.now() + limits.seconds * 1000,
    nonce,
    tokenId: token.id,
  };
  try {
    await ctx.storage.put('sync', job);
    await ctx.storage.setAlarm(Date.now() + POLL_SECONDS * 1000);
  } catch (error) {
    await revokeRepoToken(access, token.id);
    throw error;
  }
  ctx.container.start({
    image: 'cloudflare/debian-trixie',
    instance: limits.instance,
    enableInternet: true,
    entrypoint: ['node', '-e', SYNC_SUPERVISOR],
    env: {
      SAM_JOB_NONCE: nonce,
      SAM_SYNC_REMOTE: internalRemote(access),
      SAM_SYNC_TOKEN: token.token,
      SAM_SYNC_UPSTREAM: UPSTREAM_REMOTE,
      SAM_SYNC_BRANCH: UPSTREAM_BRANCH,
      SAM_SYNC_MAX_PUSH_BYTES: String(limits.bytes),
      SAM_SYNC_MAX_PUSH_OBJECTS: String(limits.objects),
    },
    labels: { sync: id },
  });
  job.status = 'running';
  await ctx.storage.put('sync', job);
  return reply(view(job), 202);
}

async function stop(
  ctx: BuilderContext,
  env: ServiceEnv,
  job: SyncJob,
  status: string,
  failure?: SyncFailure
): Promise<void> {
  // Terminal intent first, with the alarm kept, so a failed destroy is retried.
  job.status = status;
  job.finishedAt ??= Date.now();
  if (failure) job.failure = failure;
  job.stopping = true;
  await ctx.storage.put('sync', job);
  await ctx.storage.setAlarm(Date.now() + POLL_SECONDS * 1000);
  await ctx.container.destroy('SAM sync ' + status);
  delete job.stopping;
  await releaseToken(ctx, env, job);
}

/** Revokes the job's write token; on failure keeps its ID and re-arms the alarm to retry. */
async function releaseToken(ctx: BuilderContext, env: ServiceEnv, job: SyncJob): Promise<void> {
  const access = internalRepoAccess(env);
  if (job.tokenId && access && !(await revokeRepoToken(access, job.tokenId))) {
    await ctx.storage.setAlarm(Date.now() + POLL_SECONDS * 6000);
    return;
  }
  delete job.tokenId;
  await ctx.storage.put('sync', job);
  await ctx.storage.deleteAlarm();
}

/** Advances an active sync job from its container's report; called on status and alarm. */
export async function reconcileSync(ctx: BuilderContext, env: ServiceEnv): Promise<void> {
  const job = await ctx.storage.get<SyncJob>('sync');
  if (job?.stopping) return stop(ctx, env, job, job.status);
  if (job && !ACTIVE.includes(job.status) && job.tokenId) return releaseToken(ctx, env, job);
  if (!job || !ACTIVE.includes(job.status)) return;
  if (Date.now() >= job.deadline) return stop(ctx, env, job, 'failed', 'timed-out');
  await ctx.storage.setAlarm(Math.min(job.deadline, Date.now() + POLL_SECONDS * 1000));
  const info = await ctx.container.inspect();
  if (!info) return stop(ctx, env, job, 'failed', 'interrupted');
  if (info.labels?.sync !== job.id) return stop(ctx, env, job, 'failed', 'unexpected');
  let report: { state?: unknown; failure?: { reason?: unknown }; result?: unknown };
  try {
    const statusUrl = 'http://builder/status'; // NOSONAR S5332: private workerd getTcpPort transport to this DO's container, never public HTTP.
    const response = await ctx.container.getTcpPort(8080).fetch(statusUrl, {
      headers: { Authorization: 'Bearer ' + job.nonce },
      signal: AbortSignal.timeout(5000),
    });
    const text = response.ok ? await response.text() : '';
    if (!text || text.length > 4096) return;
    report = JSON.parse(text);
  } catch {
    return; // Advisory: the deadline still stops the container.
  }
  const result = safeResult(report.result);
  if (result) job.result = result;
  if (report.state === 'completed') return stop(ctx, env, job, 'completed');
  if (report.state === 'failed') {
    const reason = report.failure?.reason;
    return stop(
      ctx,
      env,
      job,
      'failed',
      SYNC_FAILURES.includes(reason as (typeof SYNC_FAILURES)[number])
        ? (reason as SyncFailure)
        : 'unexpected'
    );
  }
  await ctx.storage.put('sync', job);
}

/** Accepts only commit hashes, bounded counts and flags from the container. */
function safeResult(value: unknown): SyncResult | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const input = value as Record<string, unknown>;
  const hash = (x: unknown) => (typeof x === 'string' && /^[a-f0-9]{40}$/.test(x) ? x : undefined);
  const out: SyncResult = {};
  for (const key of ['before', 'upstream', 'after'] as const) {
    const parsed = hash(input[key]);
    if (parsed) out[key] = parsed;
  }
  if (Number.isSafeInteger(input.pushes) && (input.pushes as number) >= 0)
    out.pushes = Math.min(input.pushes as number, 100000);
  if (input.upToDate === true) out.upToDate = true;
  if (input.repaired === true) out.repaired = true;
  if (input.refilled === true) out.refilled = true;
  if (Number.isSafeInteger(input.carried) && (input.carried as number) > 0)
    out.carried = Math.min(input.carried as number, 100000);
  const total = input.total,
    done = input.done;
  if (
    Number.isSafeInteger(total) &&
    Number.isSafeInteger(done) &&
    (done as number) >= 0 &&
    (done as number) <= (total as number) &&
    (total as number) <= 10000000
  ) {
    out.total = total as number;
    out.done = done as number;
  }
  return out;
}
