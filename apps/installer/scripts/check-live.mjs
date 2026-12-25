import { checkedOutCommit } from './git-head.mjs';
import {
  createApi,
  delayFromEnv,
  intFromEnv,
  probeTimeoutMs,
  readTarget,
  SECRET_NAMES,
  sleepWithin,
} from './installer-target.mjs';

// Checks a deployed installer the way a visitor reaches it: it answers on its own
// address, runs the expected commit in the expected mode, and "Sign in with Cloudflare"
// redirects to Cloudflare with this installer's client and callback.
const { token, name, base, worker } = readTarget();
const api = createApi({ token, base });
const requestTimeoutMs = probeTimeoutMs();
const expected = process.env.GITHUB_SHA || checkedOutCommit();
if (!/^[a-f0-9]{40}$/.test(expected)) throw new Error('Could not read the expected commit.');
const settings = await api(`${worker}/settings`);
const bindings = Array.isArray(settings?.bindings) ? settings.bindings : [];
const deployed = (variable) =>
  bindings.find((binding) => binding.name === variable && binding.type === 'plain_text')?.text;
const origin = deployed('APP_ORIGIN');
if (typeof origin !== 'string' || !/^https:\/\/[a-z0-9.-]+$/.test(origin))
  throw new Error(`Installer ${name} has no deployed address.`);
// A caller that knows where its installer must be served says so. Without this the check
// follows the address recorded on the Worker, which would also be satisfied by an installer
// that was rebuilt at another address, such as workers.dev instead of install.<domain>.
const expectedOrigin = process.env.INSTALLER_EXPECTED_ORIGIN;
if (expectedOrigin && expectedOrigin !== origin)
  throw new Error(
    `Installer ${name} is deployed at ${origin}, not at the expected ${expectedOrigin}.`
  );
// A caller that must see the public pages and sign-in checked says so. The Cloudflare API
// check below is then not accepted in their place.
const requirePublicCheck = process.env.INSTALLER_REQUIRE_PUBLIC_CHECK === 'true';
// The mode this deployment is meant to be in, in the words the deploy command uses for
// INSTALLER_MODE. `full` (the default) is what the documented recipe must produce.
// `bootstrap` is for a deploy that asked for bootstrap mode. `preserve` is for a deploy
// that kept the existing mode: the mode is then read from the Worker's settings (a full
// installer pins a source commit, `deploy.mjs`) and the public pages must agree with them.
const expectedMode = process.env.INSTALLER_EXPECTED_MODE || 'full';
if (!['full', 'bootstrap', 'preserve'].includes(expectedMode))
  throw new Error('INSTALLER_EXPECTED_MODE must be full, bootstrap or preserve.');
const expectFull =
  expectedMode === 'preserve' ? !!deployed('INSTALL_SOURCE_COMMIT') : expectedMode === 'full';
const modeName = expectFull ? 'full' : 'bootstrap';
async function read(path, init = {}) {
  return fetch(`${origin}${path}`, {
    cache: 'no-store',
    redirect: 'manual',
    signal: AbortSignal.timeout(requestTimeoutMs),
    ...init,
  });
}
// The zone's bot protection can answer a non-browser client, such as a CI runner, with a
// challenge instead of the installer (SAM's own domains since 2026-11-24). The public pages
// cannot be checked from such a client, so what the Cloudflare API reports for the deployed
// Worker is checked instead: the commit it runs, its mode, its OAuth secrets, and that the
// address leads to it. That does not exercise sign-in, and the message says so. An installer that is not challenged, such
// as one on workers.dev, always gets the full check.
async function verifyThroughApi() {
  const state = `BUILD_SHA=${deployed('BUILD_SHA')} INSTALL_SOURCE_COMMIT=${deployed('INSTALL_SOURCE_COMMIT')}`;
  const secrets = SECRET_NAMES.every((secret) =>
    bindings.some((binding) => binding.name === secret && binding.type === 'secret_text')
  );
  if (
    deployed('BUILD_SHA') !== expected ||
    deployed('INSTALL_SOURCE_COMMIT') !== (expectFull ? expected : undefined) ||
    !secrets
  )
    throw new Error(
      `Installer ${name} is not the expected deployment; expected=${expected} mode=${modeName} ${state} oauthSecrets=${secrets} (Cloudflare API; the public address answers this client with a challenge)`
    );
  // A challenge is answered before the request reaches any Worker, so it says nothing about
  // which Worker the address leads to. That is read from the API too.
  const host = new URL(origin).hostname;
  let routing;
  if (host.endsWith('.workers.dev')) {
    const subdomain = await api(`${worker}/subdomain`);
    if (subdomain?.enabled !== true)
      throw new Error(`Installer ${name} is not enabled on workers.dev (Cloudflare API).`);
    routing = 'its workers.dev address is enabled';
  } else {
    const zoneName = host.replace(/^install\./, '');
    // Asked for by hostname and Worker: the unfiltered list is paginated, and this
    // installer's entry need not be on its first page.
    const domains = await api(
      `${base}/workers/domains?hostname=${encodeURIComponent(host)}&service=${encodeURIComponent(name)}`
    );
    const customDomain =
      Array.isArray(domains) &&
      domains.some((domain) => domain.hostname === host && domain.service === name);
    const zones = await api(`/zones?name=${encodeURIComponent(zoneName)}`);
    const zoneId = Array.isArray(zones) ? zones.find((zone) => zone.name === zoneName)?.id : '';
    const routes = zoneId ? await api(`/zones/${zoneId}/workers/routes`) : [];
    const route =
      Array.isArray(routes) &&
      routes.some((entry) => entry.pattern === `${host}/*` && entry.script === name);
    if (!customDomain || !route)
      throw new Error(
        `${host} does not lead to installer ${name}; customDomain=${customDomain} route=${route} (Cloudflare API)`
      );
    routing = 'its custom domain and route lead to this Worker';
  }
  console.log(
    `Installer at ${origin}: Cloudflare answers this client with a challenge, so its public pages were not checked. Through the Cloudflare API: commit ${expected}, ${modeName} mode, OAuth secrets present, ${routing}. Sign-in was not exercised.`
  );
}
// A freshly written Worker secret or version can take a few seconds to reach every edge.
const CLOUDFLARE_DASHBOARD = 'https://dash.cloudflare.com';
const readyTimeoutMs = intFromEnv('INSTALLER_READY_TIMEOUT_MS', 90000);
const deadline = Date.now() + readyTimeoutMs;
const pollMs = delayFromEnv('INSTALLER_READY_POLL_MS', 3000);
let last = 'no response';
let challenged = false;
for (;;) {
  try {
    // One probe is two requests, started together: the window can then never end between
    // them, and no request of a probe starts after it.
    const [answer, configAnswer] = await Promise.all([read('/health'), read('/api/config')]);
    // Recorded before parsing, so an edge error page is reported by status and type.
    last = `status=${answer.status} type=${answer.headers.get('content-type')} cf-ray=${answer.headers.get('cf-ray')}`;
    if (answer.headers.get('cf-mitigated') === 'challenge') {
      challenged = true;
      break;
    }
    const health = JSON.parse(await answer.text());
    const config = await configAnswer.json();
    last = `expected=${expected} mode=${modeName} sha=${health.sha} oauthConfigured=${health.oauthConfigured} fullInstaller=${config.fullInstaller}`;
    if (
      health.sha === expected &&
      health.oauthConfigured === true &&
      config.fullInstaller === expectFull
    )
      break;
  } catch (error) {
    last += ` (${error instanceof Error ? error.name : 'unknown'})`;
  }
  // Decided again after the wait: no probe starts once the window has ended.
  if (Date.now() >= deadline) throw new Error(`Installer at ${origin} is not ready; ${last}`);
  await sleepWithin(deadline, pollMs);
  if (Date.now() >= deadline) throw new Error(`Installer at ${origin} is not ready; ${last}`);
}
async function checkSignIn() {
  // The health answer above came from one edge location. For a short while after a deploy
  // another location can still answer sign-in as "not ready yet", in three ways seen on
  // staging on 2026-12-01: 404, it does not serve the new Worker yet (run 46665404808, 4
  // seconds after a first deploy); 503, the just-written OAuth secret is not there yet; 500,
  // the installer's Durable Object, where sign-in starts a session, is not reachable yet
  // (run 46662617791; /health does not use the object). These are retried, in a window of
  // their own that is as long as the readiness window, so an installer that became ready
  // late still gets it. A status that lasts is reported when the window ends. Anything
  // else is judged at once.
  const signInDeadline = Date.now() + readyTimeoutMs;
  let start;
  for (;;) {
    start = await read('/oauth/start', { method: 'POST', headers: { Origin: origin } });
    if (![404, 500, 503].includes(start.status) || Date.now() >= signInDeadline) break;
    await sleepWithin(signInDeadline, pollMs);
    if (Date.now() >= signInDeadline) break;
  }
  const location = start.headers.get('Location') || '';
  let target;
  try {
    target = new URL(location);
  } catch {
    throw new Error(`Sign-in did not redirect to Cloudflare (status ${start.status}).`);
  }
  if (
    start.status !== 303 ||
    target.origin !== CLOUDFLARE_DASHBOARD ||
    !target.searchParams.get('client_id') ||
    target.searchParams.get('redirect_uri') !== `${origin}/oauth/callback`
  )
    throw new Error('Sign-in redirect does not carry this installer’s client and callback.');
  // Cloudflare validates the client and callback before it asks anyone to log in: a known
  // client with a registered callback goes to the login page, anything else to an error page
  // (observed 2026-11-23). This proves the registration without a signed-in person.
  const authorize = await fetch(target, {
    redirect: 'manual',
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  let next;
  try {
    next = new URL(authorize.headers.get('Location') || '');
  } catch {
    throw new Error(`Cloudflare did not answer the sign-in request (status ${authorize.status}).`);
  }
  if (next.origin !== CLOUDFLARE_DASHBOARD || next.pathname !== '/login') {
    const refusal = next.searchParams.get('error');
    throw new Error(
      refusal
        ? `Cloudflare did not accept this installer’s sign-in request (${refusal}).`
        : `Cloudflare sent the sign-in request to ${next.origin}${next.pathname} instead of its login page. If Cloudflare changed its sign-in flow, update check-live.mjs.`
    );
  }
  console.log(
    `Installer live at ${origin}: commit ${expected}, ${modeName} mode, Cloudflare accepts its sign-in client and callback.`
  );
}
if (challenged && requirePublicCheck)
  throw new Error(
    `Installer at ${origin} answers this client with a Cloudflare challenge, so its public pages and sign-in could not be checked, and INSTALLER_REQUIRE_PUBLIC_CHECK is set.`
  );
if (challenged) await verifyThroughApi();
else await checkSignIn();
