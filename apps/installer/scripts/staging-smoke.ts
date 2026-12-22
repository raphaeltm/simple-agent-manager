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
try {
  const url = await provision(token, accountId, name, key, origin, Date.now() + 600000);
  if (!url) throw new Error('Staging workers.dev subdomain unavailable');
  const readinessDeadline = Date.now() + 60000;
  let ready = false;
  let lastStatus = 'No response';
  for (let attempt = 0; attempt < 12 && Date.now() < readinessDeadline; attempt++) {
    let health: Response;
    let anonymous: Response;
    try {
      health = await fetch(`${url}/health`, {
        signal: AbortSignal.timeout(5000),
        redirect: 'manual',
      });
      anonymous = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
    } catch {
      lastStatus = 'Network request failed during propagation';
      await new Promise((resolve) => setTimeout(resolve, 2000));
      continue;
    }
    lastStatus = `health=${health.status}, anonymous=${anonymous.status}; cf-ray=${anonymous.headers.get('cf-ray')}`;
    // Only retry deployment-not-ready responses; never hide an auth regression.
    if (![401, 404, 503].includes(anonymous.status))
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
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (!ready) throw new Error(`Bootstrap propagation timed out; ${lastStatus}`);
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
  const claim = await fetch(`${url}/claim`, {
    signal: AbortSignal.timeout(10000),
    method: 'POST',
    headers: { Origin: origin },
    body: new URLSearchParams({ key, recovery: await digest(randomSecret()) }),
    redirect: 'manual',
  });
  const ownerCookie = claim.headers.get('set-cookie')?.split(';')[0];
  if (claim.status !== 200 || !ownerCookie) throw new Error('Owner handoff failed');
  const landing = await fetch(url, {
    signal: AbortSignal.timeout(10000),
    headers: { Cookie: ownerCookie },
  });
  if (!landing.ok || !(await landing.text()).includes('Ownership handoff verified.'))
    throw new Error('Authenticated bootstrap landing failed');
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
 * The owner's update channel (service/release-channels.ts) on the real Worker and its Durable
 * Object storage: Daily by default, the owner route stores Edge, an unknown channel is refused
 * and changes nothing. Ends on Daily.
 */
async function channelSmoke(url: string, cookie: string) {
  const settings = async () => {
    const response = await fetch(`${url}/sections/settings`, {
      signal: AbortSignal.timeout(10000),
      headers: { Cookie: cookie, 'X-SAM-Section': '1' },
    });
    if (!response.ok) throw new Error(`Settings section answered ${response.status}`);
    return response.text();
  };
  const choose = (channel: string) =>
    fetch(`${url}/update-channel`, {
      signal: AbortSignal.timeout(10000),
      method: 'POST',
      headers: { Cookie: cookie, Origin: url },
      body: new URLSearchParams({ channel }),
      redirect: 'manual',
    });
  const checked = async () => /value="(\w+)" checked/.exec(await settings())?.[1];
  if ((await checked()) !== 'daily') throw new Error('A new service does not follow Daily');
  if ((await choose('edge')).status !== 303) throw new Error('Choosing Edge was refused');
  if ((await checked()) !== 'edge') throw new Error('The Edge channel was not stored');
  if ((await choose('nightly')).status !== 400) throw new Error('An unknown channel was accepted');
  if ((await checked()) !== 'edge') throw new Error('A refused channel changed the setting');
  if ((await choose('daily')).status !== 303 || (await checked()) !== 'daily')
    throw new Error('Returning to Daily failed');
  console.log('Update channel default, change, refusal of an unknown channel and return verified.');
}
