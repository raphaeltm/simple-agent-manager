import { cloudflare } from '../src/cloudflare';
import { maintenanceServiceVersion } from '../src/maintenance-service.generated';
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
try {
  const url = await provision(token, accountId, name, key, origin, Date.now() + 120000);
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
  const claim = await fetch(`${url}/claim`, {
    signal: AbortSignal.timeout(10000),
    method: 'POST',
    headers: { Origin: origin },
    body: new URLSearchParams({ key, recovery: await digest(randomSecret()) }),
    redirect: 'manual',
  });
  if (claim.status !== 200 || !claim.headers.get('set-cookie'))
    throw new Error('Owner handoff failed');
  const landing = await fetch(url, {
    signal: AbortSignal.timeout(10000),
    headers: { Cookie: claim.headers.get('set-cookie')!.split(';')[0]! },
  });
  if (!landing.ok || !(await landing.text()).includes('Ownership handoff verified.'))
    throw new Error('Authenticated bootstrap landing failed');
  console.log(
    'Staging bootstrap upload, health version, unauthenticated rejection and owner handoff verified. OAuth consent is a separate browser check.'
  );
} finally {
  await cloudflare(token, `/accounts/${accountId}/workers/scripts/${name}?force=true`, {
    method: 'DELETE',
  });
  console.log('Temporary staging bootstrap Worker deleted.');
}
