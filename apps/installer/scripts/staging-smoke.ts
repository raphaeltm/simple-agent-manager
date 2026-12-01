import { cloudflare } from '../src/cloudflare';
import { provision } from '../src/provision';
import { digest, randomSecret } from '../src/security';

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
  const url = await provision(token, accountId, name, key, origin, Date.now() + 120000);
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
      const data = (await health.json()) as { kind?: string };
      if (data.kind !== 'sam-maintenance') throw new Error('Unexpected bootstrap health payload');
      ready = true;
      break;
    }
    await pause();
  }
  if (!ready)
    throw new Error(`Bootstrap propagation timed out after ${readyTimeoutMs} ms; ${lastStatus}`);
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
  const cookie = claim.headers.get('set-cookie')!.split(';')[0]!;
  const landing = await settled('landing', (timeoutMs) =>
    fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Cookie: cookie } })
  );
  if (!landing.ok || !(await landing.text()).includes('Ownership handoff verified.'))
    throw new Error(
      `Authenticated bootstrap landing failed; landing=${landing.status}; cf-ray=${landing.headers.get('cf-ray')}`
    );
  console.log(
    'Staging bootstrap upload, health, unauthenticated rejection and owner handoff verified. OAuth consent is a separate browser check.'
  );
} finally {
  await cloudflare(token, `/accounts/${accountId}/workers/scripts/${name}?force=true`, {
    method: 'DELETE',
  });
  console.log('Temporary staging bootstrap Worker deleted.');
}
