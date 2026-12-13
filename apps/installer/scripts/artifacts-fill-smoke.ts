// The full-size internal repo check (deploy-installer.yml, input artifacts_full_fill): creates
// a throwaway repo in the staging account, fills it with SAM main through the real sync
// program, clones it, runs resolve-vm-agent-release.sh, and deletes it. Staging only.
import { randomSecret } from '../src/security';
import { artifactsSmoke } from './staging-smoke-artifacts';

if (process.env.INSTALLER_ENVIRONMENT !== 'staging') throw new Error('Staging only');
const token = process.env.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !accountId) throw new Error('Staging credentials missing');
console.log(
  await artifactsSmoke(token, accountId, `sam-fill-smoke-${randomSecret().slice(0, 12)}`, {
    full: true,
  })
);
