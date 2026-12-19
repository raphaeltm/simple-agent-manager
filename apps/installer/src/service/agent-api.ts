// The agent API: SAM agents use this installation service with their workload identity token.
//
//   POST /api/agent/push-token      a write token for the internal repo, with its git remote
//   POST /api/agent/deploy {commit} build and deploy a commit present in the internal repo
//                                   (agent-deploy.ts); the caller must hold the queue's turn
//   GET  /api/agent/jobs/{id}       a job's status, phase, times, failure and last log lines
//   POST /api/agent/sync            sync the internal repo from GitHub main now
//   POST /api/agent/queue/reserve   take or renew a place in the deploy queue (agent-queue.ts)
//   GET  /api/agent/queue           the holder, the queue and the caller's place
//   POST /api/agent/queue/release   give up the hold or the place
//
// Every answer to a verified, trusted caller carries `mode`: "staging" or "production"
// (staging-mode.ts). Only the owner's page changes it; no route here does.
//
// Every call carries `Authorization: Bearer <workload identity token>` whose audience is this
// service's origin. Trust comes only from the owner's setting (agent-trust.ts); while it is off
// every route answers 404, as if it did not exist. No route here reads or writes that setting,
// and the owner's session cookie is never accepted as authority.
//
// The service stays thin: it adds no deployment checks. A deploy follows the mode's source policy
// (agent-deploy.ts) and starts through the owner's deploy path (jobs.ts, requestJob). Agents never
// start a first install or a takeover.
import {
  type AgentAction,
  type AgentAuditEntry,
  countUnverified,
  recordAudit,
  spendRateLimit,
} from './agent-audit';
import { agentDeploy } from './agent-deploy';
import {
  type AgentClaims,
  IssuerKeysUnavailable,
  TokenRejected,
  verifyAgentToken,
} from './agent-identity';
import { bounded, invalidBody, type Outcome, readJson, refused } from './agent-outcome';
import type { QueueIdentity } from './agent-queue';
import { agentQueue, type QueueAction } from './agent-queue-routes';
import { activeAgentTrust, isAllowedSource } from './agent-trust';
import { hash } from './html';
import { internalRemote, internalRepoAccess, mintRepoToken } from './internal-repo';
import { maintenanceManifest, maintenanceReconcile } from './jobs';
import { phaseLabel } from './panel';
import { agentSync, refreshInternalRepo } from './repo-sync';
import { serviceMode } from './staging-mode';
import type { ServiceContext } from './types';

export const AGENT_API_PREFIX = '/api/agent/';
/** The branch namespace agents push to by convention (documented; not enforceable). */
export const AGENT_BRANCH_PREFIX = 'agent/';
export const DEFAULT_AGENT_PUSH_TOKEN_SECONDS = 1800;
export const DEFAULT_AGENT_JOB_LOG_LINES = 40;
const ACTIVE = ['starting', 'running'];
const JOB_ID = /^[a-f0-9]{32}$/;

function reply(outcome: Pick<Outcome, 'status' | 'body' | 'headers'>): Response {
  return Response.json(outcome.body, {
    status: outcome.status,
    headers: { 'Cache-Control': 'no-store', ...(outcome.headers ?? {}) },
  });
}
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

function route(method: string, path: string): { action: AgentAction; jobId?: string } | null {
  const rest = path.slice(AGENT_API_PREFIX.length);
  if (method === 'POST' && rest === 'push-token') return { action: 'push-token' };
  if (method === 'POST' && rest === 'deploy') return { action: 'deploy' };
  if (method === 'POST' && rest === 'sync') return { action: 'sync' };
  if (method === 'POST' && rest === 'queue/reserve') return { action: 'queue-reserve' };
  if (method === 'POST' && rest === 'queue/release') return { action: 'queue-release' };
  if (method === 'GET' && rest === 'queue') return { action: 'queue-status' };
  const job = /^jobs\/([^/]+)$/.exec(rest);
  if (method === 'GET' && job) return { action: 'job-status', jobId: job[1] };
  return null;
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
    // The queue's identity: the verified principal only. The token's task (or, without one, its
    // workspace) separates two agents of the same user; nothing the caller sends is part of it.
    const identity: QueueIdentity = {
      key: await hash(
        [
          claims.iss,
          claims.projectId,
          claims.userId,
          claims.taskId ?? '',
          claims.taskId ? '' : (claims.workspaceId ?? ''),
        ].join('\n')
      ),
      projectId: claims.projectId,
      userId: claims.userId,
      ...(claims.taskId ? { taskId: claims.taskId } : {}),
    };
    try {
      outcome = await perform(service, request, target, identity);
    } catch {
      outcome = refused(500, 'INTERNAL', 'The service could not complete this call');
    }
  }
  try {
    outcome.body = { mode: await serviceMode(service), ...outcome.body };
  } catch {
    // The answer stands without the mode rather than failing an action that has happened.
  }
  const entry: AgentAuditEntry = {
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
  target: { action: AgentAction; jobId?: string },
  identity: QueueIdentity
): Promise<Outcome> {
  // The queue needs no installation: a bootstrap service can already order its agents.
  if (target.action.startsWith('queue-')) {
    const body = request.method === 'POST' ? await readJson(request) : {};
    if (!body) return invalidBody();
    return agentQueue(service, target.action as QueueAction, body, identity);
  }
  if (!service.env.INSTALLATION_CONFIG)
    return refused(409, 'NOT_CONFIGURED', 'This service has no installation to deploy');
  if (target.action === 'push-token') return pushToken(service);
  if (target.action === 'sync') return sync(service);
  if (target.action === 'job-status') return jobStatus(service, target.jobId ?? '');
  const body = await readJson(request);
  if (!body) return invalidBody();
  return agentDeploy(service, body, identity);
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

async function jobStatus(service: ServiceContext, id: string): Promise<Outcome> {
  const manifest = await maintenanceManifest(service);
  const requested = manifest?.requestedJob;
  // The builder keeps one job: the most recent one is the only one with a status.
  if (!JOB_ID.test(id) || !manifest || requested?.id !== id)
    return refused(404, 'UNKNOWN_JOB', 'No such job; only the most recent job is kept');
  // The builder's stored job: its own alarm watches the container, so polling agents never wait
  // on a live container probe.
  // No self-update here: its upload restarts this object, which would drop the agent's answer.
  // The alarm's job watch runs it.
  const job = await maintenanceReconcile(service, manifest, { live: false, selfUpdate: false });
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
      phaseLabel: phase ? phaseLabel(phase) : null,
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
