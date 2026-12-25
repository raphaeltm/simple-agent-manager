import { cloudflare } from '../src/cloudflare';
import {
  maintenanceServiceSource,
  maintenanceServiceVersion,
} from '../src/maintenance-service.generated';
import { provision } from '../src/provision';
import { digest, randomSecret } from '../src/security';
import {
  GITHUB_TOKEN_SECRET,
  putGithubTokenSecret,
  removeGithubTokenSecret,
} from '../src/service/github-token';
import { serviceScriptForm, serviceUpdateMetadata } from '../src/service/script-upload';
import { SERVICE_VERSION_PLACEHOLDER, stampServiceVersion } from './build-service.mjs';
import { artifactsSmoke } from './staging-smoke-artifacts';

// Pipeline-only test. Never revokes the deployment token, and never runs in production.
if (process.env.INSTALLER_ENVIRONMENT !== 'staging') throw new Error('Staging only');
const token = process.env.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !accountId) throw new Error('Staging credentials missing');
const name = `sam-installer-smoke-${randomSecret().slice(0, 12)}`;
const key = randomSecret();
const origin = `https://install.${process.env.BASE_DOMAIN}`;
// How long a new Worker may take to answer on workers.dev. The wait is bounded by this
// window alone: an earlier cap of 12 polls ended it after about 25 seconds, and a Worker
// that took longer to propagate failed the run (2026-12-01).
const DEFAULT_READY_TIMEOUT_MS = 120000;
const POLL_MS = 2000;
const PROBE_TIMEOUT_MS = 5000;
const SETTLE_REQUEST_TIMEOUT_MS = 10000;
// How long each request made after readiness (the claim, then the landing) may keep
// reaching an edge that does not serve the Worker yet. Each gets this window to itself: if
// they shared the readiness window, a Worker that became ready late would leave them none.
const DEFAULT_SETTLE_TIMEOUT_MS = 30000;
const positiveMs = (name: string, fallback: number) => {
  const configured = Number(process.env[name] || '');
  return Number.isInteger(configured) && configured > 0 ? configured : fallback;
};
const readyTimeoutMs = positiveMs('INSTALLER_SMOKE_READY_TIMEOUT_MS', DEFAULT_READY_TIMEOUT_MS);
const settleTimeoutMs = positiveMs('INSTALLER_SMOKE_SETTLE_TIMEOUT_MS', DEFAULT_SETTLE_TIMEOUT_MS);
try {
  const url = await provision(token, accountId, name, key, origin, Date.now() + 600000);
  if (!url) throw new Error('Staging workers.dev subdomain unavailable');
  const readinessDeadline = Date.now() + readyTimeoutMs;
  let ready = false;
  let lastStatus = 'No response';
  // Neither a request nor a wait may run past the window: each takes the time that is left.
  const left = () => readinessDeadline - Date.now();
  const probe = (target: string) =>
    fetch(target, {
      signal: AbortSignal.timeout(Math.max(1, Math.min(PROBE_TIMEOUT_MS, left()))),
      redirect: 'manual',
    });
  const pause = () =>
    new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(POLL_MS, left()))));
  while (Date.now() < readinessDeadline) {
    let health: Response;
    let anonymous: Response;
    try {
      health = await probe(`${url}/health`);
      anonymous = await probe(url);
    } catch {
      lastStatus = 'Network request failed during propagation';
      await pause();
      continue;
    }
    lastStatus = `health=${health.status} (${health.headers.get('content-type')}), anonymous=${anonymous.status}; cf-ray=${anonymous.headers.get('cf-ray')}`;
    // Only retry deployment-not-ready responses; never hide an auth regression. A new
    // Worker answers every path, /health included, through its Durable Object, and that
    // can answer 500 for the first seconds after the upload (run 46657022290, 2026-12-01:
    // health=500, anonymous=500 six seconds in, on code that passed three runs before). A
    // 500 that lasts is still a failure: it is reported when the window ends.
    if (![401, 404, 500, 503].includes(anonymous.status))
      throw new Error(`Unauthenticated bootstrap expected401; ${lastStatus}`);
    if (health.ok && anonymous.status === 401) {
      const data = (await health.json()) as { kind?: string; version?: string };
      if (data.kind !== 'sam-maintenance') throw new Error('Unexpected bootstrap health payload');
      // The running bundle reports its own content hash: the one this installer uploaded.
      if (data.version !== maintenanceServiceVersion)
        throw new Error('Bootstrap service reports a different version than it was given');
      ready = true;
      break;
    }
    await pause();
  }
  if (!ready)
    throw new Error(`Bootstrap propagation timed out after ${readyTimeoutMs} ms; ${lastStatus}`);
  await expectObservability(token, accountId, name, 'first upload');
  // The service's self-update upload (service/self-update.ts) against a real Worker: replace
  // the code with a distinct, correctly stamped bundle using the same metadata, then claim.
  // The claim needs the kept vars (INSTALLER_ORIGIN, CLAIM_EXPIRES) and secret (OWNER_KEY_HASH).
  const target = { token, accountId, script: name };
  await putGithubTokenSecret(target, randomSecret());
  if (!(await secretNames(token, accountId, name)).includes(GITHUB_TOKEN_SECRET))
    throw new Error('GitHub read token secret was not written');
  const next = stampServiceVersion(
    maintenanceServiceSource.replace(maintenanceServiceVersion, SERVICE_VERSION_PLACEHOLDER) +
      '\n// staging self-update check\n'
  );
  const uploaded = await cloudflare<{ id?: string; etag?: string; deployment_id?: string }>(
    token,
    `/accounts/${accountId}/workers/scripts/${name}`,
    {
      method: 'PUT',
      body: serviceScriptForm(
        serviceUpdateMetadata({
          version: next.version,
          sourceCommit: process.env.GITHUB_SHA || '0'.repeat(40),
        }),
        next.source
      ),
    }
  );
  // Diagnostics name only public bundle hashes and Cloudflare version IDs, never values.
  const started = Date.now();
  const seen: string[] = [];
  let updatedVersion = '';
  // Sparse polling over up to ~5 minutes: frequent requests could keep an old instance busy.
  for (let attempt = 0; attempt < 30 && updatedVersion !== next.version; attempt++) {
    let observed = 'no response';
    try {
      const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5000) });
      if (health.ok) updatedVersion = ((await health.json()) as { version?: string }).version ?? '';
      const worker = health.headers.get('X-SAM-Service-Worker-Version') ?? '';
      observed = `${health.status}:do=${updatedVersion.slice(0, 12) || 'none'}:worker=${worker.slice(0, 12) || 'none'}`;
    } catch {
      /* retried below */
    }
    const entry = `${Math.round((Date.now() - started) / 1000)}s ${observed}`;
    if (seen.at(-1)?.split(' ')[1] !== observed) seen.push(entry);
    if (updatedVersion !== next.version) await new Promise((resolve) => setTimeout(resolve, 10000));
  }
  if (updatedVersion !== next.version) {
    const deployments = await cloudflare<{
      deployments?: { versions?: { version_id?: string; percentage?: number }[] }[];
    }>(token, `/accounts/${accountId}/workers/scripts/${name}/deployments`).catch(() => ({}));
    console.log(
      JSON.stringify({
        selfUpdateCheck: 'not observed',
        expected: next.version.slice(0, 12),
        original: maintenanceServiceVersion.slice(0, 12),
        upload: { id: uploaded?.id, deployment: uploaded?.deployment_id },
        health: seen,
        deployments: (deployments.deployments ?? [])
          .slice(0, 2)
          .map((deployment) => deployment.versions),
      })
    );
    throw new Error('Self-update upload did not reach the running service');
  }
  console.log(`Self-update observed after ${Math.round((Date.now() - started) / 1000)}s`);
  await expectObservability(token, accountId, name, 'self-update upload');
  // The owner's GitHub read token (service/github-token.ts), written before the self-update
  // above with a random placeholder: it must survive that upload (kept secret bindings), then be
  // removable. Only binding names are read back, never values.
  if (!(await secretNames(token, accountId, name)).includes(GITHUB_TOKEN_SECRET))
    throw new Error('GitHub read token secret did not survive the self-update upload');
  await removeGithubTokenSecret(target);
  await removeGithubTokenSecret(target); // already absent: still succeeds
  if ((await secretNames(token, accountId, name)).includes(GITHUB_TOKEN_SECRET))
    throw new Error('GitHub read token secret was not removed');
  console.log('GitHub read token secret write, survival of a self-update and removal verified.');
  // The readiness loop above saw one edge location answer. The requests below can reach
  // another that does not serve the new Worker yet (404, 503), so those two statuses are
  // retried, each request inside a window of its own. Anything else, such as a refused
  // claim, fails at once and reports its status: an auth regression is never retried away.
  const settled = async (label: string, request: (timeoutMs: number) => Promise<Response>) => {
    const settleDeadline = Date.now() + settleTimeoutMs;
    for (;;) {
      // A request gets at most the time left in its window.
      const response = await request(
        Math.max(1, Math.min(SETTLE_REQUEST_TIMEOUT_MS, settleDeadline - Date.now()))
      );
      const remaining = settleDeadline - Date.now();
      if (![404, 503].includes(response.status) || remaining <= 0) return response;
      lastStatus = `${label}=${response.status}; cf-ray=${response.headers.get('cf-ray')}`;
      // Never sleep past the window, and never start a request once it has ended.
      await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, remaining)));
      if (Date.now() >= settleDeadline) return response;
    }
  };
  const recovery = await digest(randomSecret());
  const claim = await settled('claim', (timeoutMs) =>
    fetch(`${url}/claim`, {
      signal: AbortSignal.timeout(timeoutMs),
      method: 'POST',
      headers: { Origin: origin },
      body: new URLSearchParams({ key, recovery }),
      redirect: 'manual',
    })
  );
  if (claim.status !== 200 || !claim.headers.get('set-cookie'))
    throw new Error(
      `Owner handoff failed; claim=${claim.status}, cookie=${claim.headers.has('set-cookie')}; cf-ray=${claim.headers.get('cf-ray')}`
    );
  const ownerCookie = claim.headers.get('set-cookie')!.split(';')[0]!;
  const landing = await settled('landing', (timeoutMs) =>
    fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Cookie: ownerCookie } })
  );
  if (!landing.ok || !(await landing.text()).includes('Ownership handoff verified.'))
    throw new Error(
      `Authenticated bootstrap landing failed; landing=${landing.status}; cf-ray=${landing.headers.get('cf-ray')}`
    );
  await channelSmoke(url, ownerCookie);
  // The internal repo's Artifacts calls (service/internal-repo.ts) against the real API.
  console.log(await artifactsSmoke(token, accountId, name));
  console.log(
    'Staging bootstrap upload, health version, self-update upload with kept vars and secrets, unauthenticated rejection and owner handoff verified. OAuth consent is a separate browser check.'
  );
} finally {
  await cloudflare(token, `/accounts/${accountId}/workers/scripts/${name}?force=true`, {
    method: 'DELETE',
  });
  console.log('Temporary staging bootstrap Worker deleted.');
}

/** Workers Logs must be on after every upload of the service (script-upload.ts). */
async function expectObservability(
  token: string,
  accountId: string,
  script: string,
  after: string
) {
  const settings = await cloudflare<{ observability?: { enabled?: boolean } }>(
    token,
    `/accounts/${accountId}/workers/scripts/${script}/settings`
  );
  if (settings.observability?.enabled !== true)
    throw new Error(`Workers observability is off after the ${after}`);
  console.log(`Workers observability enabled after the ${after}.`);
}

/** The names of the script's secrets. Values are never returned by this API or read here. */
async function secretNames(token: string, accountId: string, script: string): Promise<string[]> {
  const secrets = await cloudflare<{ name: string }[]>(
    token,
    `/accounts/${accountId}/workers/scripts/${script}/secrets`
  );
  return secrets.map((secret) => secret.name);
}

/**
 * The owner's update channel route (service/release-channels.ts) on the real Worker: behind the
 * owner session and same-origin check it accepts a known channel and refuses an unknown one,
 * ending on Daily. This throwaway service has no installation, so it renders no Settings section;
 * the stored value and its rendering are covered through the real coordinator in
 * tests/release-channels.test.ts.
 */
async function channelSmoke(url: string, cookie: string) {
  const choose = (
    channel: string,
    headers: Record<string, string> = { Cookie: cookie, Origin: url }
  ) =>
    fetch(`${url}/update-channel`, {
      signal: AbortSignal.timeout(10000),
      method: 'POST',
      headers,
      body: new URLSearchParams({ channel }),
      redirect: 'manual',
    });
  if ((await choose('edge', { Origin: url })).status === 303)
    throw new Error('The update channel changed without an owner session');
  if ((await choose('edge')).status !== 303) throw new Error('Choosing Edge was refused');
  if ((await choose('nightly')).status !== 400) throw new Error('An unknown channel was accepted');
  if ((await choose('daily')).status !== 303) throw new Error('Returning to Daily failed');
  console.log('Update channel route: owner-only, known channels accepted, unknown refused.');
}
