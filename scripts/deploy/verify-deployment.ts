/**
 * Checks what a deploy published (deploy-reusable.yml, "Verify deployed commit"). It runs after
 * every deploy and is the final check of a production deploy; other environments also run the
 * stricter Health Check step after it.
 *
 * 1. Identity, authoritative: Cloudflare's account API must report the API Worker's newest
 *    deployment as one version at 100% whose message is `commit:<sha>`, the message the deploy
 *    step passes to `wrangler deploy`. The account API is not behind the installation's own zone
 *    protections, so a runner that cannot reach the public API can still prove what is live.
 * 2. Health, best effort: a few public `/health` requests. SAM answering `degraded`, or a server
 *    error on every attempt that got an answer, fails the deploy. A runner that never reaches SAM
 *    (a Cloudflare block or challenge, a timeout) is reported as a notice and does not fail it.
 *
 * Worst case with the defaults: 120 s identity deadline plus one 15 s request, then
 * 3 x (15 s request + 5 s pause): about 3.3 minutes. Read-only; never logs the token. Values
 * that come from a response are never echoed raw: a log line starting with `::` is a workflow
 * command to the runner.
 */
import { pathToFileURL } from 'node:url';

export const DEFAULT_DEPLOY_VERIFY_TIMEOUT_MS = 120_000;
export const DEFAULT_DEPLOY_VERIFY_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_DEPLOY_HEALTH_ATTEMPTS = 3;
export const DEFAULT_DEPLOY_HEALTH_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_DEPLOY_VERIFY_TIMEOUT_MS = 600_000;
export const MAX_DEPLOY_VERIFY_POLL_INTERVAL_MS = 60_000;
export const MAX_DEPLOY_HEALTH_ATTEMPTS = 10;
export const MAX_DEPLOY_HEALTH_REQUEST_TIMEOUT_MS = 100_000;
/** Same range the staging Health Check step accepts for this shared variable (deploy-reusable.yml). */
export const MIN_DEPLOY_HEALTH_REQUEST_TIMEOUT_MS = 1_000;
const CLOUDFLARE_API_BASE_URL = 'https://api.cloudflare.com/client/v4';

export interface DeployCheckSettings {
  /** How long identity keeps retrying a Cloudflare API that cannot be read. */
  timeoutMs: number;
  /** Pause between identity retries and between health attempts. */
  pollIntervalMs: number;
  healthAttempts: number;
  /** Deadline of each single HTTP request. */
  requestTimeoutMs: number;
}
export interface DeployCheckTarget {
  account: string;
  token: string;
  worker: string;
  commit: string;
  apiUrl: string;
}
export type HealthOutcome = 'healthy' | 'unreachable';
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export interface VerifyOptions extends DeployCheckTarget {
  settings: DeployCheckSettings;
  fetcher?: Fetcher;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

/** A Cloudflare API read that may succeed if repeated: network failure, 429 or 5xx. */
class TransientApiError extends Error {}

export function readDeployCheckSettings(env: NodeJS.ProcessEnv): DeployCheckSettings {
  // Upper bounds keep a mistyped variable from holding the job until its own timeout.
  function positive(name: string, fallback: number, max: number, min = 1) {
    const raw = env[name];
    if (!raw) return fallback;
    // Plain decimal digits only, as the Health Check step's shell check requires for the shared
    // DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: Number() alone would also accept 1e4, 01000 or 0x3E8.
    const value = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw new Error(
        min === 1
          ? `${name} must be a positive integer of at most ${max}`
          : `${name} must be an integer from ${min} to ${max}`
      );
    return value;
  }
  return {
    timeoutMs: positive(
      'DEPLOY_VERIFY_TIMEOUT_MS',
      DEFAULT_DEPLOY_VERIFY_TIMEOUT_MS,
      MAX_DEPLOY_VERIFY_TIMEOUT_MS
    ),
    pollIntervalMs: positive(
      'DEPLOY_VERIFY_POLL_INTERVAL_MS',
      DEFAULT_DEPLOY_VERIFY_POLL_INTERVAL_MS,
      MAX_DEPLOY_VERIFY_POLL_INTERVAL_MS
    ),
    healthAttempts: positive(
      'DEPLOY_HEALTH_ATTEMPTS',
      DEFAULT_DEPLOY_HEALTH_ATTEMPTS,
      MAX_DEPLOY_HEALTH_ATTEMPTS
    ),
    requestTimeoutMs: positive(
      'DEPLOY_HEALTH_REQUEST_TIMEOUT_MS',
      DEFAULT_DEPLOY_HEALTH_REQUEST_TIMEOUT_MS,
      MAX_DEPLOY_HEALTH_REQUEST_TIMEOUT_MS,
      MIN_DEPLOY_HEALTH_REQUEST_TIMEOUT_MS
    ),
  };
}

export function readDeployCheckTarget(env: NodeJS.ProcessEnv): DeployCheckTarget {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  const worker = env.API_WORKER_NAME;
  const commit = env.DEPLOY_COMMIT_SHA;
  const apiUrl = env.API_URL;
  if (!account || !token) throw new Error('Cloudflare account and token required');
  if (!worker) throw new Error('API_WORKER_NAME required');
  if (!commit || !/^[a-f0-9]{40}$/.test(commit))
    throw new Error('DEPLOY_COMMIT_SHA must be a full commit SHA');
  let parsed: URL | undefined;
  try {
    parsed = new URL(apiUrl ?? '');
  } catch {
    parsed = undefined;
  }
  if (!parsed || parsed.protocol !== 'https:') throw new Error('API_URL must be an https URL');
  return { account, token, worker, commit, apiUrl: parsed.origin };
}

interface ActiveDeployment {
  message: string | undefined;
  versions: { percentage: unknown }[];
}

async function readNewestDeployment(
  fetcher: Fetcher,
  target: DeployCheckTarget,
  requestTimeoutMs: number
): Promise<ActiveDeployment> {
  let response: Response;
  try {
    response = await fetcher(
      `${CLOUDFLARE_API_BASE_URL}/accounts/${encodeURIComponent(target.account)}/workers/scripts/${encodeURIComponent(target.worker)}/deployments`,
      {
        headers: { Authorization: `Bearer ${target.token}` },
        // The token never follows a redirect to another host.
        redirect: 'error',
        signal: AbortSignal.timeout(requestTimeoutMs),
      }
    );
  } catch {
    throw new TransientApiError('Cloudflare API request failed');
  }
  if (response.status === 429 || response.status >= 500)
    throw new TransientApiError(`Cloudflare API HTTP ${response.status}`);
  if (!response.ok) throw new Error(`Cloudflare API HTTP ${response.status}`);
  let body: { success?: unknown; result?: { deployments?: unknown } };
  try {
    body = (await response.json()) as typeof body;
  } catch {
    throw new Error('Unreadable Cloudflare API response');
  }
  const deployments = body?.result?.deployments;
  if (body?.success !== true || !Array.isArray(deployments))
    throw new Error('Unreadable Cloudflare API result');
  // Cloudflare: "The first deployment in the list is the latest deployment actively serving
  // traffic." Readable with the Workers Scripts permission every deploy token already has.
  const newest = deployments[0] as
    { versions?: unknown; annotations?: Record<string, unknown> } | undefined;
  if (!newest || typeof newest !== 'object') throw new Error('Worker has no deployments');
  const message = newest.annotations?.['workers/message'];
  return {
    message: typeof message === 'string' ? message : undefined,
    versions: Array.isArray(newest.versions) ? (newest.versions as { percentage: unknown }[]) : [],
  };
}

/** Passes only when the newest deployment is the commit this run deployed, at 100%. */
async function verifyDeployedCommit(options: Required<VerifyOptions>): Promise<void> {
  const { settings, now, sleep, log } = options;
  const deadline = now() + settings.timeoutMs;
  let deployment: ActiveDeployment | undefined;
  while (!deployment) {
    try {
      deployment = await readNewestDeployment(options.fetcher, options, settings.requestTimeoutMs);
    } catch (error) {
      if (!(error instanceof TransientApiError)) throw error;
      if (now() + settings.pollIntervalMs > deadline)
        throw new Error(
          `Deployment identity could not be read within ${settings.timeoutMs}ms (${error.message})`
        );
      log(`${error.message}; retrying`);
      await sleep(settings.pollIntervalMs);
    }
  }
  const { versions, message } = deployment;
  if (versions.length !== 1 || versions[0]?.percentage !== 100)
    throw new Error(
      `Expected one active Worker version at 100%, found ${versions.length} version(s)`
    );
  const expected = `commit:${options.commit}`;
  if (message !== expected)
    throw new Error(
      message
        ? `Newest Worker deployment is ${printable(message)}, expected "${expected}"`
        : `Newest Worker deployment is unlabelled, expected "${expected}". ` +
            'A secret changed after the code upload creates an unlabelled deployment.'
    );
  log(`Worker ${options.worker} is serving ${expected} at 100%`);
}

/** A value from a response, made safe to print: no control characters, bounded, quoted. */
function printable(value: string): string {
  return JSON.stringify(value.replace(/[^\x20-\x7e]/g, '?').slice(0, 120));
}

/** SAM's own health word, or undefined for anything that is not a SAM health body. */
async function samHealth(response: Response): Promise<'healthy' | 'degraded' | undefined> {
  // Only a JSON answer can be SAM's. Block and challenge pages are HTML and are not read.
  if (!(response.headers.get('content-type') ?? '').includes('json')) {
    // Not awaited: discarding the body must never hold the check.
    void response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  try {
    const body = JSON.parse(await response.text()) as unknown;
    if (!body || typeof body !== 'object') return undefined;
    const status = (body as Record<string, unknown>).status;
    return status === 'healthy' || status === 'degraded' ? status : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The condition for not failing is "this runner cannot reach SAM"; the signal is "no attempt
 * returned a SAM health body, and the answers were not all server errors". Cloudflare blocks and
 * challenges are 403/429, so answers that are only server errors are treated as SAM answering,
 * and fail.
 */
async function probeHealth(options: Required<VerifyOptions>): Promise<HealthOutcome> {
  const { settings, sleep, log } = options;
  const answered: number[] = [];
  for (let attempt = 1; attempt <= settings.healthAttempts; attempt++) {
    let response: Response | undefined;
    try {
      response = await options.fetcher(`${options.apiUrl}/health`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(settings.requestTimeoutMs),
      });
    } catch {
      response = undefined;
    }
    const prefix = `/health attempt ${attempt}/${settings.healthAttempts}:`;
    if (!response) {
      log(`${prefix} no response`);
    } else {
      const status = await samHealth(response);
      const mitigated = response.headers.get('cf-mitigated');
      answered.push(response.status);
      log(
        `${prefix} HTTP ${response.status}` +
          (status ? ` status=${status}` : '') +
          (mitigated ? ` cf-mitigated=${printable(mitigated)}` : '')
      );
      if (response.ok && status === 'healthy') return 'healthy';
      if (status === 'degraded')
        throw new Error('API reports degraded status: critical bindings are missing');
    }
    if (attempt < settings.healthAttempts) await sleep(settings.pollIntervalMs);
  }
  const last = answered.at(-1);
  if (answered.length && answered.every((status) => status >= 500))
    throw new Error(`API answered /health only with server errors (last HTTP ${last})`);
  log(
    `::notice title=Public health not confirmed::This runner could not get a health answer from ` +
      `${options.apiUrl}/health (last: ${last === undefined ? 'no response' : `HTTP ${last}`}). ` +
      'The deployed commit was confirmed through the Cloudflare API.'
  );
  return 'unreachable';
}

export async function verifyDeployment(options: VerifyOptions): Promise<HealthOutcome> {
  const resolved: Required<VerifyOptions> = {
    fetcher: fetch,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: console.log,
    ...options,
  };
  await verifyDeployedCommit(resolved);
  return probeHealth(resolved);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const outcome = await verifyDeployment({
      ...readDeployCheckTarget(process.env),
      settings: readDeployCheckSettings(process.env),
    });
    console.log(
      outcome === 'healthy' ? 'API is healthy' : 'Deployment verified; public health not confirmed'
    );
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : 'Deployment check failed'}`);
    process.exitCode = 1;
  }
}
