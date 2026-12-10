// The agent API: SAM agents use this installation service with their workload identity token.
//
//   POST /api/agent/push-token      a write token for the internal repo, with its git remote
//   POST /api/agent/deploy {commit} build and deploy a commit present in the internal repo
//   GET  /api/agent/jobs/{id}       a job's status, phase, times, failure and last log lines
//   POST /api/agent/sync            sync the internal repo from GitHub main now
//
// Every call carries `Authorization: Bearer <workload identity token>` whose audience is this
// service's origin. Trust comes only from the owner's setting (agent-trust.ts); while it is off
// every route answers 404, as if it did not exist. No route here reads or writes that setting,
// and the owner's session cookie is never accepted as authority.
//
// The service stays thin: it adds no deployment checks. A deploy keeps today's source policy
// (forward-only from the last deploy, installer protocol at that commit; source-policy.ts) and
// starts through the owner's deploy path (jobs.ts, requestJob). Agents never start a first
// install or a takeover.
import {
  type AgentAction,
  type AuditEntry,
  countUnverified,
  recordAudit,
  spendRateLimit,
} from './agent-audit';
import {
  type AgentClaims,
  IssuerKeysUnavailable,
  TokenRejected,
  verifyAgentToken,
} from './agent-identity';
import { activeAgentTrust, isAllowedSource } from './agent-trust';
import { hash } from './html';
import {
  commitInInternalRepo,
  internalRemote,
  internalRepoAccess,
  mintRepoToken,
} from './internal-repo';
import { checkSource, maintenanceManifest, maintenanceReconcile, requestJob } from './jobs';
import { checkInternalMain, onUpstreamMain } from './main-integrity';
import { phases } from './panel';
import { agentSync, refreshInternalRepo } from './repo-sync';
import type { ServiceContext } from './types';

export const AGENT_API_PREFIX = '/api/agent/';
/** The branch namespace agents push to by convention (documented; not enforceable). */
export const AGENT_BRANCH_PREFIX = 'agent/';
export const DEFAULT_AGENT_PUSH_TOKEN_SECONDS = 1800;
export const DEFAULT_AGENT_JOB_LOG_LINES = 40;
const BODY_LIMIT = 4096;
const ACTIVE = ['starting', 'running'];
const COMMIT = /^[a-f0-9]{40}$/;
const JOB_ID = /^[a-f0-9]{32}$/;

interface Outcome {
  status: number;
  body: Record<string, unknown>;
  /** A fixed reason code for the audit log, when the call was refused or failed. */
  reason?: string;
  commit?: string;
  jobId?: string;
  tokenId?: string;
  headers?: Record<string, string>;
}

function reply(outcome: Pick<Outcome, 'status' | 'body' | 'headers'>): Response {
  return Response.json(outcome.body, {
    status: outcome.status,
    headers: { 'Cache-Control': 'no-store', ...(outcome.headers ?? {}) },
  });
}
const refused = (status: number, error: string, message: string, extra = {}): Outcome => ({
  status,
  body: { error, message, ...extra },
  reason: error,
});

const LIMIT_UNAVAILABLE = {
  status: 503,
  body: { error: 'RATE_LIMIT_UNAVAILABLE', message: 'Retry shortly' },
};
/** spendRateLimit, failing closed (-1) when its storage cannot be read or written. */
async function limit(
  service: ServiceContext,
  kind: 'ip' | 'principal',
  key: string,
  max: number
): Promise<number> {
  try {
    return await spendRateLimit(service, kind, key, max);
  } catch {
    console.error('Agent API rate limit unavailable', { kind });
    return -1;
  }
}

function bounded(value: string | undefined, fallback: number, low: number, high: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= low && parsed <= high ? parsed : fallback;
}

function route(method: string, path: string): { action: AgentAction; jobId?: string } | null {
  const rest = path.slice(AGENT_API_PREFIX.length);
  if (method === 'POST' && rest === 'push-token') return { action: 'push-token' };
  if (method === 'POST' && rest === 'deploy') return { action: 'deploy' };
  if (method === 'POST' && rest === 'sync') return { action: 'sync' };
  const job = /^jobs\/([^/]+)$/.exec(rest);
  if (method === 'GET' && job) return { action: 'job-status', jobId: job[1] };
  return null;
}

/** Reads a bounded JSON object body; an empty body is `{}`. */
async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  if (Number(request.headers.get('Content-Length') || 0) > BODY_LIMIT) return null;
  const reader = request.body?.getReader();
  if (!reader) return {};
  const decoder = new TextDecoder();
  let text = '',
    size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > BODY_LIMIT) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(part.value, { stream: true });
  }
  text += decoder.decode();
  if (!text.trim()) return {};
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function agentApi(
  service: ServiceContext,
  request: Request,
  url: URL
): Promise<Response> {
  const active = await activeAgentTrust(service);
  // Off: exactly what an unknown route answers.
  if (!active) return reply({ status: 404, body: { error: 'NOT_FOUND' } });
  const target = route(request.method, url.pathname);
  if (!target) return reply({ status: 404, body: { error: 'NOT_FOUND' } });
  const { trust, audience } = active;

  // Per client IP, before any token work, as agent sign-in does.
  const ip = (request.headers.get('CF-Connecting-IP') || 'unknown').slice(0, 64);
  const ipWait = await limit(service, 'ip', ip, trust.maxAttemptsPerIpPerHour);
  if (ipWait < 0) return reply(LIMIT_UNAVAILABLE);
  if (ipWait)
    return reply({
      status: 429,
      body: { error: 'RATE_LIMITED', retryAfterSeconds: ipWait },
      headers: { 'Retry-After': String(ipWait) },
    });

  const header = request.headers.get('Authorization') || '';
  const token = /^Bearer ([A-Za-z0-9._-]+)$/.exec(header)?.[1];
  let claims: AgentClaims;
  try {
    if (!token) throw new TokenRejected('malformed');
    claims = await verifyAgentToken(token, trust, audience);
  } catch (error) {
    if (error instanceof IssuerKeysUnavailable)
      return reply({
        status: 503,
        body: { error: 'ISSUER_KEYS_UNAVAILABLE', message: error.message },
      });
    const reason = error instanceof TokenRejected ? error.reason : 'malformed';
    await countUnverified(service, token ? reason : 'missing_token');
    console.warn('Agent API call refused', { action: target.action, reason });
    return reply({
      status: 401,
      body: { error: 'UNAUTHORIZED', reason: token ? reason : 'missing_token' },
      headers: { 'WWW-Authenticate': 'Bearer' },
    });
  }

  const principal = {
    issuer: claims.iss,
    projectId: claims.projectId,
    userId: claims.userId,
    ...(claims.taskId ? { taskId: claims.taskId } : {}),
    ...(claims.workspaceId ? { workspaceId: claims.workspaceId } : {}),
  };
  if (
    !isAllowedSource(trust, {
      projectId: claims.projectId,
      userId: claims.userId,
      agentProfileId: claims.agentProfileId,
    })
  ) {
    // Counted, not audited: any workload of the trusted issuer can mint a token for this
    // audience, and audited refusals would let it push real entries out of the bounded log.
    await countUnverified(service, 'source_not_allowed');
    console.warn('Agent API call refused', {
      action: target.action,
      reason: 'SOURCE_NOT_ALLOWED',
      ...principal,
    });
    return reply({
      status: 403,
      body: {
        error: 'SOURCE_NOT_ALLOWED',
        message: 'This workload is not trusted by this service',
      },
    });
  }
  const wait = await limit(
    service,
    'principal',
    // A fixed-length key: IDs may each be 256 characters, and the whole table is one stored
    // value under Durable Object storage's 128 KiB limit (agent-audit.ts, MAX_COUNTERS).
    await hash([claims.iss, claims.projectId, claims.userId].join('\n')),
    trust.maxCallsPerHour
  );
  let outcome: Outcome;
  if (wait < 0) outcome = { ...LIMIT_UNAVAILABLE, reason: 'RATE_LIMIT_UNAVAILABLE' };
  else if (wait)
    outcome = {
      ...refused(429, 'RATE_LIMITED', 'Too many calls from this workload', {
        retryAfterSeconds: wait,
      }),
      headers: { 'Retry-After': String(wait) },
    };
  else {
    try {
      outcome = await perform(service, request, target);
    } catch {
      outcome = refused(500, 'INTERNAL', 'The service could not complete this call');
    }
  }
  const entry: AuditEntry = {
    at: Date.now(),
    action: target.action,
    result: outcome.status < 400 ? 'ok' : outcome.status >= 500 ? 'error' : 'refused',
    status: outcome.status,
    ...(outcome.reason ? { reason: outcome.reason } : {}),
    ...principal,
    ...(outcome.commit ? { commit: outcome.commit } : {}),
    ...(outcome.jobId ? { jobId: outcome.jobId } : {}),
    ...(outcome.tokenId ? { tokenId: outcome.tokenId } : {}),
  };
  try {
    await recordAudit(service, entry);
  } catch {
    // The action has happened; its answer must not be lost because the log could not be written.
    console.error('Agent API audit entry not recorded', {
      action: entry.action,
      status: entry.status,
      ...principal,
    });
  }
  if (outcome.status >= 400)
    console.warn('Agent API call refused', {
      action: target.action,
      reason: outcome.reason,
      ...principal,
    });
  return reply(outcome);
}

async function perform(
  service: ServiceContext,
  request: Request,
  target: { action: AgentAction; jobId?: string }
): Promise<Outcome> {
  if (!service.env.INSTALLATION_CONFIG)
    return refused(409, 'NOT_CONFIGURED', 'This service has no installation to deploy');
  if (target.action === 'push-token') return pushToken(service);
  if (target.action === 'sync') return sync(service);
  if (target.action === 'job-status') return jobStatus(service, target.jobId ?? '');
  const body = await readJson(request);
  if (!body)
    return refused(400, 'INVALID_BODY', `Send a JSON object of at most ${BODY_LIMIT} bytes`);
  return deploy(service, body);
}

async function pushToken(service: ServiceContext): Promise<Outcome> {
  const access = internalRepoAccess(service.env);
  const record = await refreshInternalRepo(service);
  if (!access || record.status !== 'ready')
    return refused(409, 'INTERNAL_REPO_NOT_READY', 'The internal repo is ' + record.status, {
      internalRepo: record.status,
    });
  const seconds = bounded(
    service.env.AGENT_PUSH_TOKEN_SECONDS,
    DEFAULT_AGENT_PUSH_TOKEN_SECONDS,
    60,
    7200
  );
  const issued = Date.now();
  const minted = await mintRepoToken(access, 'write', seconds);
  if (!minted)
    return refused(503, 'TOKEN_UNAVAILABLE', 'Cloudflare did not issue a token; try again');
  return {
    status: 200,
    body: {
      remote: internalRemote(access),
      token: minted.token,
      expiresAt: new Date(issued + seconds * 1000).toISOString(),
      branchPrefix: AGENT_BRANCH_PREFIX,
    },
    tokenId: minted.id,
  };
}

async function sync(service: ServiceContext): Promise<Outcome> {
  const outcome = await agentSync(service);
  if (!outcome.started || !outcome.sync)
    return refused(409, 'SYNC_NOT_STARTED', outcome.reason ?? 'the sync did not start');
  return {
    status: 202,
    body: { sync: { jobId: outcome.sync.jobId, status: outcome.sync.status } },
  };
}

async function deploy(service: ServiceContext, body: Record<string, unknown>): Promise<Outcome> {
  const commit = body.commit;
  if (
    Object.keys(body).some((key) => key !== 'commit') ||
    typeof commit !== 'string' ||
    !COMMIT.test(commit)
  )
    return refused(
      400,
      'INVALID_COMMIT',
      'Send {"commit": "<full 40-character SHA>"} and nothing else'
    );
  const manifest = await maintenanceManifest(service);
  if (!manifest)
    return refused(409, 'NOT_CONFIGURED', 'This service has no installation to deploy', { commit });
  // An agent may update a running installation; the first install or takeover is the owner's.
  if (!manifest.lastSuccessfulCommit)
    return {
      ...refused(409, 'NOT_INSTALLED', 'The owner has not completed the first deployment'),
      commit,
    };
  if (manifest.sourceMode !== 'upstream' || manifest.customSource)
    return {
      ...refused(409, 'CUSTOM_SOURCE', 'This installation keeps custom source changes'),
      commit,
    };
  const job = await maintenanceReconcile(service, manifest);
  if (ACTIVE.includes(job.status))
    return {
      ...refused(409, 'JOB_RUNNING', 'A deployment is already running', { jobId: job.jobId }),
      commit,
      jobId: job.jobId,
    };
  if (commit === manifest.lastSuccessfulCommit)
    return { ...refused(409, 'ALREADY_DEPLOYED', 'This commit is the one deployed'), commit };
  const access = internalRepoAccess(service.env);
  const present = access ? await commitInInternalRepo(access, commit) : 'unusable';
  if (present === 'missing')
    return {
      ...refused(422, 'COMMIT_NOT_IN_INTERNAL_REPO', 'Push the commit to the internal repo first'),
      commit,
    };
  if (present !== 'present')
    return {
      ...refused(409, 'INTERNAL_REPO_UNAVAILABLE', 'The internal repo cannot be read'),
      commit,
    };
  const integrity = await checkInternalMain(service);
  if (integrity.state === 'rewritten')
    return {
      ...refused(
        409,
        'MAIN_REWRITTEN',
        'The internal main does not follow GitHub main; a sync is repairing it. Push to agent/... branches only.'
      ),
      commit,
    };
  if (integrity.state !== 'intact')
    return {
      ...refused(503, 'MAIN_UNVERIFIED', 'The internal main could not be checked; retry'),
      commit,
    };
  // Until staging mode (piece 4), agents deploy upstream code only: the commit must be on
  // GitHub main's line. "Forward of the deployed commit" alone would accept a commit from a fork
  // or an unmerged pull request, which GitHub also knows (main-integrity.ts, onUpstreamMain).
  const upstream = await onUpstreamMain(commit);
  if (upstream !== 'yes')
    return {
      ...(upstream === 'no'
        ? refused(409, 'NOT_ON_MAIN', 'The commit must be on GitHub main')
        : refused(503, 'SOURCE_UNAVAILABLE', 'GitHub could not be asked about the commit; retry')),
      commit,
    };
  const verified = await checkSource(service, manifest, commit);
  if (!verified.ok) {
    const refusal =
      verified.reason === 'not-forward'
        ? refused(409, 'SOURCE_NOT_FORWARD', 'The commit must be ahead of the deployed commit')
        : verified.reason === 'unsupported-source'
          ? refused(
              409,
              'SOURCE_UNSUPPORTED',
              'The commit does not support this installer protocol'
            )
          : refused(503, 'SOURCE_UNAVAILABLE', 'The source could not be checked; retry');
    return { ...refusal, commit };
  }
  let jobId: string;
  try {
    jobId = await requestJob(service, manifest, commit);
  } catch {
    // The job is recorded; the next reconcile (any page view or status call) retries the start.
    const recorded = (await maintenanceManifest(service))?.requestedJob?.id;
    return {
      ...refused(
        502,
        'BUILDER_UNAVAILABLE',
        'The job is recorded but the builder did not accept it yet',
        {
          ...(recorded ? { jobId: recorded } : {}),
        }
      ),
      commit,
      ...(recorded ? { jobId: recorded } : {}),
    };
  }
  return { status: 202, body: { jobId, commit, status: 'starting' }, commit, jobId };
}

async function jobStatus(service: ServiceContext, id: string): Promise<Outcome> {
  const manifest = await maintenanceManifest(service);
  const requested = manifest?.requestedJob;
  // The builder keeps one job: the most recent one is the only one with a status.
  if (!JOB_ID.test(id) || !manifest || requested?.id !== id)
    return refused(404, 'UNKNOWN_JOB', 'No such job; only the most recent job is kept');
  const job = await maintenanceReconcile(service, manifest);
  const commit = requested.config.sourceCommit;
  if (job.jobId !== id)
    return {
      status: 200,
      body: { jobId: id, commit, status: job.status === 'cancelled' ? 'cancelled' : 'queued' },
      commit,
      jobId: id,
    };
  const lines = bounded(
    service.env.AGENT_JOB_LOG_LINES,
    DEFAULT_AGENT_JOB_LOG_LINES,
    0,
    DEFAULT_AGENT_JOB_LOG_LINES
  );
  const phase = job.checkpoint?.activePhase;
  const failure = job.failure;
  const iso = (time: number | undefined) => (time ? new Date(time).toISOString() : null);
  return {
    status: 200,
    body: {
      jobId: id,
      commit,
      status: job.status,
      phase: phase ?? null,
      phaseLabel: phase ? (phases[phase] ?? null) : null,
      completedPhases: job.checkpoint?.completed ?? [],
      startedAt: iso(job.startedAt),
      finishedAt: ACTIVE.includes(job.status) ? null : iso(job.finishedAt),
      failure: failure
        ? {
            step: failure.step,
            ...(failure.reason ? { reason: failure.reason } : {}),
            ...(failure.code !== undefined ? { code: failure.code } : {}),
          }
        : null,
      // The same lines as the page's "Technical details": the builder keeps the last 40 lines
      // of a stopped job, each cut to 400 characters, with its secrets replaced by [redacted].
      log: lines ? (failure?.tail ?? []).slice(-lines) : [],
    },
    commit,
    jobId: id,
  };
}
