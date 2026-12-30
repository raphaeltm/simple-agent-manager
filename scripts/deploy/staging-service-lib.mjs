// Shared pieces of scripts/deploy/staging-service.mjs: configuration, the workload identity
// token, output that never prints a secret, the installation service's agent API client, and
// following a job. Everything with side effects (fetch, git, clock) is injected so it can be
// tested against a mocked service.
//
// Agent API: apps/installer/src/service/agent-api.ts (routes), agent-queue.ts (queueView),
// agent-deploy.ts (deploy refusals). Public description: apps/www/.../guides/installer.mdx.
import { readFileSync } from 'node:fs';

export const CONFIG_URL = new URL('./staging-services.json', import.meta.url);
export const AGENT_BRANCH_PREFIX = 'agent/';
export const DEFAULT_POLL_SECONDS = 15;
export const DEFAULT_TOKEN_MARGIN_SECONDS = 30;
export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 30;
export const MAX_HOLD_MINUTES = 1440;

/** Exit codes, so an agent can branch on the outcome without parsing text. */
export const EXIT = Object.freeze({
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  /** A local check refused (the Durable Object migration check). */
  CHECK_REFUSED: 3,
  /** Wait and retry: not this caller's turn, another job running, rate limited. */
  WAIT: 4,
  /** The deploy job ended without completing. */
  JOB_FAILED: 5,
  /** The service refused the request; the message says what to fix. */
  REFUSED: 6,
  /** The job is still running but the token is about to expire: run `job --wait` again. */
  RESUME: 75,
});

const ACTIVE_JOB = new Set(['queued', 'starting', 'running']);
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const SHA = /^[a-f0-9]{40}$/;
// C0 and C1 controls and DEL, except tab and newline.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** Variables a child process (git) never needs and must not see. */
const WITHHELD_FROM_CHILDREN = ['SAM_OIDC_TOKEN'];

export class UsageError extends Error {}

function positiveInteger(value, fallback, name, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(number) || number < 1 || number > max)
    throw new UsageError(`${name} must be a whole number from 1 to ${max}`);
  return number;
}

/** Poll interval, token safety margin and request timeout, in milliseconds. */
export function timing(env) {
  return {
    pollMs:
      positiveInteger(
        env.STAGING_SERVICE_POLL_SECONDS,
        DEFAULT_POLL_SECONDS,
        'STAGING_SERVICE_POLL_SECONDS',
        600
      ) * 1000,
    marginMs:
      positiveInteger(
        env.STAGING_SERVICE_TOKEN_MARGIN_SECONDS,
        DEFAULT_TOKEN_MARGIN_SECONDS,
        'STAGING_SERVICE_TOKEN_MARGIN_SECONDS',
        600
      ) * 1000,
    requestMs:
      positiveInteger(
        env.STAGING_SERVICE_REQUEST_TIMEOUT_SECONDS,
        DEFAULT_REQUEST_TIMEOUT_SECONDS,
        'STAGING_SERVICE_REQUEST_TIMEOUT_SECONDS',
        300
      ) * 1000,
  };
}

export function holdMinutes(value) {
  return value === undefined
    ? undefined
    : positiveInteger(value, undefined, '--hold', MAX_HOLD_MINUTES);
}

/** An origin only: https, no credentials, path, query or fragment. */
export function serviceOrigin(value, source) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError(`${source}: not a URL`);
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.origin !== value.replace(/\/$/, '')
  )
    throw new UsageError(
      `${source}: must be an https origin such as https://sam-maintenance-x.example.workers.dev`
    );
  return url.origin;
}

export function readConfig(text = readFileSync(CONFIG_URL, 'utf8')) {
  const config = JSON.parse(text);
  if (!config || typeof config.installations !== 'object')
    throw new Error('staging-services.json: "installations" is missing');
  return config.installations;
}

/**
 * The installation's service origin and domain. STAGING_SERVICE_ORIGIN overrides the checked-in
 * origin for one call (a throwaway service, or before the map is filled in).
 */
export function resolveInstallation(installations, name, env = {}) {
  if (!name || !Object.hasOwn(installations, name))
    throw new UsageError(
      `Unknown installation '${name ?? ''}'. Known: ${Object.keys(installations).join(', ')}`
    );
  const entry = installations[name];
  if (typeof entry.baseDomain !== 'string' || !HOSTNAME.test(entry.baseDomain))
    throw new Error(`staging-services.json ${name}.baseDomain is not a hostname`);
  const override = env.STAGING_SERVICE_ORIGIN;
  let origin = null;
  if (override) origin = serviceOrigin(override, 'STAGING_SERVICE_ORIGIN');
  else if (entry.serviceOrigin)
    origin = serviceOrigin(entry.serviceOrigin, `staging-services.json ${name}.serviceOrigin`);
  if (
    entry.smokeAuth !== undefined &&
    (entry.smokeAuth?.mode !== 'workload-identity' ||
      typeof entry.smokeAuth.target !== 'string' ||
      !entry.smokeAuth.target.trim())
  )
    throw new UsageError(
      `staging-services.json ${name}.smokeAuth requires workload-identity mode and a target`
    );
  return {
    name,
    origin,
    baseDomain: entry.baseDomain,
    overridden: Boolean(override),
    ...(entry.smokeAuth ? { smokeAuth: entry.smokeAuth } : {}),
  };
}

export function requireOrigin(target) {
  if (!target.origin)
    throw new UsageError(
      `${target.name} has no installation service yet: set its serviceOrigin in scripts/deploy/staging-services.json (or STAGING_SERVICE_ORIGIN for one call)`
    );
  return target.origin;
}

/**
 * The workload identity token from SAM_OIDC_TOKEN, checked before it is sent anywhere: its
 * audience must be this service (otherwise the service answers 401 and the agent learns less),
 * and it must not be about to expire. Only the claims are read; the token is never printed.
 */
export function readToken(env, origin, now) {
  const token = env.SAM_OIDC_TOKEN;
  if (!token)
    throw new UsageError(
      `SAM_OIDC_TOKEN is not set. Run this through exec_with_secrets with oidc: { audience: "${origin}" }`
    );
  if (!JWT.test(token)) throw new UsageError('SAM_OIDC_TOKEN is not a JWT');
  let claims;
  try {
    claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch {
    throw new UsageError('SAM_OIDC_TOKEN has an unreadable payload');
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(origin))
    throw new UsageError(
      `SAM_OIDC_TOKEN was minted for audience ${audiences.map(String).join(', ')}, not ${origin}. Use oidc: { audience: "${origin}" }`
    );
  const expiresAt = Number(claims.exp) * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= now)
    throw new UsageError('SAM_OIDC_TOKEN has expired; mint a fresh one for this call');
  return { token, expiresAt };
}

/**
 * Output that replaces every registered secret with [redacted] before writing, so a token can
 * never reach the terminal even through an echoed error or git's own output.
 */
export function createOutput(writers) {
  const write = writers ?? {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
  const secrets = new Set();
  const clean = (text) => {
    let result = String(text);
    for (const secret of secrets) result = result.split(secret).join('[redacted]');
    // Service-supplied text (other agents' labels, job logs) must not carry terminal escapes or
    // other control characters into the agent's context.
    return result.replace(CONTROL_CHARACTERS, '');
  };
  return {
    secret(value) {
      if (typeof value === 'string' && value.length >= 8) secrets.add(value);
    },
    clean,
    say: (text = '') => write.out(clean(text) + '\n'),
    warn: (text = '') => write.err(clean(text) + '\n'),
  };
}

/** The agent API, authenticated with one workload identity token. */
export function createClient({ origin, token, fetch, requestMs }) {
  return async function call(method, path, body) {
    let response;
    try {
      response = await fetch(`${origin}/api/agent/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // Never follow a redirect: it would carry the token to another origin.
        redirect: 'error',
        signal: AbortSignal.timeout(requestMs),
      });
    } catch (error) {
      return { status: 0, body: { error: 'NETWORK', message: error?.message ?? String(error) } };
    }
    const text = await response.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        return { status: response.status, body: parsed };
    } catch {
      // Below.
    }
    return {
      status: response.status,
      body: {
        error: 'NON_JSON',
        // Redacted before it is cut, so no fragment of the token survives the cut.
        message: `HTTP ${response.status} ${response.headers.get('content-type') ?? ''}: ${text
          .split(token)
          .join('[redacted]')
          .replace(/\s+/g, ' ')
          .slice(0, 200)}`,
      },
    };
  };
}

/** What to tell the agent about a refused call, and the exit code to use. */
export function explainRefusal({ status, body }, origin) {
  const error = body?.error ?? `HTTP_${status}`;
  const message = body?.message ? `: ${body.message}` : '';
  switch (error) {
    case 'NOT_YOUR_TURN':
      return {
        code: EXIT.WAIT,
        text: `NOT_YOUR_TURN${message}. Reserve, then deploy again when your turn starts (see status).`,
      };
    case 'JOB_RUNNING':
      return {
        code: EXIT.WAIT,
        text: `JOB_RUNNING${message} (job ${body.jobId ?? 'unknown'}). Wait for it to finish, then deploy again.`,
      };
    case 'RATE_LIMITED':
      return {
        code: EXIT.WAIT,
        text: `RATE_LIMITED: retry after ${body.retryAfterSeconds ?? '?'} seconds.`,
      };
    case 'COMMIT_NOT_IN_INTERNAL_REPO':
      return {
        code: EXIT.REFUSED,
        text: `COMMIT_NOT_IN_INTERNAL_REPO${message}. The push did not reach the internal repo; run deploy again (it pushes first).`,
      };
    case 'SOURCE_UNSUPPORTED':
      return {
        code: EXIT.REFUSED,
        text: `SOURCE_UNSUPPORTED${message}. The commit is older than the installer protocol; rebase onto origin/main.`,
      };
    case 'UNAUTHORIZED':
      return {
        code: EXIT.ERROR,
        text: `UNAUTHORIZED (${body.reason ?? 'unknown'}). Mint a fresh token with oidc: { audience: "${origin}" }.`,
      };
    case 'SOURCE_NOT_ALLOWED':
      return {
        code: EXIT.REFUSED,
        text: `SOURCE_NOT_ALLOWED${message}. The service owner has not trusted this project or user.`,
      };
    case 'NOT_FOUND':
      return {
        code: EXIT.ERROR,
        text: `NOT_FOUND: agent access is off on ${origin}, or this is not an installation service.`,
      };
    default:
      return {
        code: status >= 400 && status < 500 ? EXIT.REFUSED : EXIT.ERROR,
        text: `${error}${message} (HTTP ${status})`,
      };
  }
}

/** One line per holder and queue entry, then the caller's own place. */
export function describeQueue(view, mode) {
  if (!view) return ['(no queue in the answer)'];
  const who = (entry) =>
    [entry.you ? 'YOU' : null, entry.label, entry.taskId ? `task ${entry.taskId}` : null]
      .filter(Boolean)
      .join(', ') || 'another agent';
  const lines = [`Service mode: ${mode ?? 'unknown'}`];
  lines.push(
    view.holder ? `Holder: ${who(view.holder)}, until ${view.holder.expiresAt}` : 'Holder: none'
  );
  if (!view.queue?.length) lines.push('Queue: empty');
  for (const entry of view.queue ?? [])
    lines.push(
      `  ${entry.position}. ${who(entry)}: ${entry.status}, turn ${entry.turnStarts} to ${entry.turnEnds}`
    );
  lines.push(describeYou(view.you ?? {}));
  return lines;
}

function describeYou(you) {
  if (you.holds) return 'You: hold the slot; you may deploy.';
  if (you.mayDeploy) return 'You: may deploy now.';
  if (you.position)
    return `You: number ${you.position}, turn starts ${you.turnStarts}, ends ${you.turnEnds}. Schedule a wake for the start.`;
  return 'You: not in the queue. Reserve first.';
}

/** Drops leading and trailing '-', '.' and '/' without a backtracking regular expression. */
function trimSeparators(value) {
  const separator = (character) => character === '-' || character === '.' || character === '/';
  let start = 0;
  let end = value.length;
  while (start < end && separator(value[start])) start++;
  while (end > start && separator(value[end - 1])) end--;
  return value.slice(start, end);
}

export function isSha(value) {
  return SHA.test(value);
}

/** A branch name usable under agent/: letters, digits, '.', '_', '-' and '/' segments. */
export function agentBranch(name) {
  const cleaned = trimSeparators(
    String(name)
      .replace(/[^A-Za-z0-9._/-]+/g, '-')
      .replace(/\/+/g, '/')
  )
    .replace(/\.\.+/g, '.')
    .replace(/\.lock(\/|$)/g, '-lock$1');
  if (!cleaned) throw new UsageError('Cannot derive an agent branch name; pass --branch');
  return AGENT_BRANCH_PREFIX + cleaned.slice(0, 200);
}

/**
 * Environment for `git push` that gives git the push token as an extra header for exactly this
 * remote, through GIT_CONFIG_* variables: never in a URL or on the command line. Existing
 * GIT_CONFIG_* entries are kept.
 */
export function pushEnv(baseEnv, remote, token) {
  const count = Number(baseEnv.GIT_CONFIG_COUNT ?? 0);
  const index = Number.isSafeInteger(count) && count > 0 ? count : 0;
  const env = {
    ...baseEnv,
    GIT_CONFIG_COUNT: String(index + 2),
    [`GIT_CONFIG_KEY_${index}`]: `http.${remote}.extraHeader`,
    [`GIT_CONFIG_VALUE_${index}`]: `Authorization: Bearer ${token}`,
    // A redirect must not carry the header to another host.
    [`GIT_CONFIG_KEY_${index + 1}`]: `http.${remote}.followRedirects`,
    [`GIT_CONFIG_VALUE_${index + 1}`]: 'false',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const name of WITHHELD_FROM_CHILDREN) delete env[name];
  return env;
}

/** The internal repo's remote: an https URL with no credentials in it. */
export function pushRemote(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('The service returned an unusable push remote');
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('The service returned a push remote that is not a plain https URL');
  return url.href;
}

/** "status, phase" for one progress line. */
function jobProgress(job) {
  const phase = job.phaseLabel || job.phase;
  return phase ? `${job.status}, ${phase}` : job.status;
}

/** Prints a finished job's failure, log tail and end; returns its exit code. */
function reportFinished(job, out) {
  if (job.failure) {
    const parts = [`step ${job.failure.step}`];
    if (job.failure.reason) parts.push(job.failure.reason);
    if (job.failure.code !== undefined) parts.push(`code ${job.failure.code}`);
    out.say(`Failure: ${parts.join(', ')}`);
  }
  if (job.log?.length) {
    out.say('Log tail:');
    for (const line of job.log) out.say(`  ${line}`);
  }
  const at = job.finishedAt ?? 'unknown';
  const commit = job.commit ?? 'unknown';
  out.say(`Finished: ${job.status} at ${at} (commit ${commit})`);
  return job.status === 'completed' ? EXIT.OK : EXIT.JOB_FAILED;
}

/**
 * Follows a job until it ends, or until the token is too close to expiry for another poll.
 * Prints each new phase, and at the end the status, failure and log tail.
 */
export async function followJob(options) {
  const { call, origin, jobId, expiresAt, now, sleep, pollMs, marginMs, out, wait } = options;
  const resume = (state) => {
    out.say(`Job ${jobId} is ${state}; this token expires soon.`);
    out.say(
      `Continue with a fresh token: node scripts/deploy/staging-service.mjs job <installation> ${jobId} --wait`
    );
    return EXIT.RESUME;
  };
  let lastPhase;
  // Polling is sequential by nature: each answer decides whether to poll again.
  for (;;) {
    // Checked right before every request: a slow deploy call or a stalled sleep can use up the
    // token, and an expired token must never be sent.
    if (now() + marginMs >= expiresAt) return resume('not finished as far as known');
    const answer = await call('GET', `jobs/${jobId}`); // NOSONAR S9382: sequential polling
    if (answer.status !== 200) {
      const refusal = explainRefusal(answer, origin);
      out.warn(`Job ${jobId}: ${refusal.text}`);
      return refusal.code;
    }
    const job = answer.body;
    if (job.phase !== lastPhase || !wait) out.say(`Job ${jobId}: ${jobProgress(job)}`);
    lastPhase = job.phase;
    if (!ACTIVE_JOB.has(job.status)) return reportFinished(job, out);
    if (!wait) return EXIT.OK;
    if (now() + pollMs + marginMs >= expiresAt) return resume(`still ${job.status}`);
    await sleep(pollMs); // NOSONAR S9382: sequential polling
  }
}
