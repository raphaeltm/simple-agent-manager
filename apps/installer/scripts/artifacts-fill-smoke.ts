// The full-size internal repo check (deploy-installer.yml, input artifacts_full_fill): creates
// a throwaway repo in the staging account, fills it with SAM main through the real sync
// program, clones it, runs resolve-vm-agent-release.sh, and deletes it. Staging only.
import { randomSecret } from '../src/security';
import { deleteInternalRepo } from '../src/service/internal-repo';
import { artifactsSmoke } from './staging-smoke-artifacts';

const PREFIX = 'sam-fill-smoke-';
const STALE_MS = 2 * 3600000;

if (process.env.INSTALLER_ENVIRONMENT !== 'staging') throw new Error('Staging only');
const token = process.env.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !accountId) throw new Error('Staging credentials missing');
// A run killed before its cleanup (cancelled, timed out) leaves its repo: remove any older
// than a run can last before filling another.
const listed = await fetch(
  `https://api.cloudflare.com/client/v4/accounts/${accountId}/artifacts/namespaces/default/repos?search=${PREFIX}&limit=200`,
  { headers: { Authorization: 'Bearer ' + token } }
);
const repos = listed.ok
  ? (((await listed.json()) as { result?: { name?: unknown; created_at?: unknown }[] }).result ??
    [])
  : [];
const stale = repos
  .map((repo) => ({
    name: typeof repo.name === 'string' ? repo.name : '',
    created: Date.parse(typeof repo.created_at === 'string' ? repo.created_at : ''),
  }))
  .filter(({ name, created }) => name.startsWith(PREFIX) && Date.now() - created > STALE_MS);
await Promise.all(
  stale.map(async ({ name }) => {
    const deleted = await deleteInternalRepo({ token, accountId, name });
    console.log(
      `Leftover throwaway repo ${name}: ${deleted ? 'deleted' : 'could not be deleted'}.`
    );
  })
);
console.log(
  await artifactsSmoke(token, accountId, `${PREFIX}${randomSecret().slice(0, 12)}`, {
    full: true,
  })
);
