// Staging smoke for the installation service's internal repo calls (src/service/internal-repo.ts)
// against the real Cloudflare Artifacts API, on a throwaway repo that is always deleted.
// It imports a tiny public repo rather than SAM (about 500 MB) to stay cheap and quick.
// A deployment token without the Artifacts permission is the service's GitHub fallback:
// that outcome is reported, not failed, and the probe's classification is still checked.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  commitInInternalRepo,
  deleteInternalRepo,
  importInternalRepo,
  internalBranchHead,
  internalRemote,
  mintRepoToken,
  probeInternalRepo,
  revokeRepoToken,
  UNAVAILABLE,
} from '../src/service/internal-repo';

// github.com/octocat/Hello-World: a long-lived public fixture repository with one branch.
const FIXTURE = { url: 'https://github.com/octocat/Hello-World.git', branch: 'master' };
const FIXTURE_COMMIT = '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';
// An absolute git, not a PATH lookup (Sonar S4036); the runner's git lives here.
const GIT = process.env.ARTIFACTS_SMOKE_GIT || '/usr/bin/git';
const IMPORT_WAIT_MS = Number(process.env.ARTIFACTS_SMOKE_IMPORT_WAIT_MS || 120000);

export async function artifactsSmoke(token: string, accountId: string, service: string) {
  const access = { token, accountId, name: `${service}-source` };
  const first = await probeInternalRepo(access);
  if (first.state === 'unavailable') {
    if (first.reason !== UNAVAILABLE.permission && first.reason !== UNAVAILABLE.product)
      throw new Error('Artifacts probe gave an unknown reason');
    return `Artifacts: internal repo unavailable (${first.reason}); services on this token build from GitHub. Import not exercised.`;
  }
  if (first.state !== 'missing')
    throw new Error(`Artifacts probe expected missing, got ${first.state}`);
  const started = await importInternalRepo(access, FIXTURE);
  if (started.state === 'unavailable')
    return `Artifacts: reading works but importing was refused (${started.reason}); services on this token build from GitHub.`;
  try {
    if (started.state !== 'importing')
      throw new Error(`Artifacts import answered ${started.state}`);
    // Created once: a second request for the same repo does not start another import.
    if ((await importInternalRepo(access, FIXTURE)).state !== 'importing')
      throw new Error('A repeated import was not treated as in progress');
    const deadline = Date.now() + IMPORT_WAIT_MS;
    let state = await probeInternalRepo(access, FIXTURE.branch);
    while (state.state === 'importing' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      state = await probeInternalRepo(access, FIXTURE.branch);
    }
    if (state.state !== 'ready')
      throw new Error(`Artifacts import did not finish (${state.state})`);
    if ((await commitInInternalRepo(access, FIXTURE_COMMIT, FIXTURE.branch)) !== 'present')
      throw new Error('The imported commit is not readable');
    // The internal main check (main-integrity.ts) reads a branch head from the log API.
    if ((await internalBranchHead(access, FIXTURE.branch)) !== FIXTURE_COMMIT)
      throw new Error('The branch head could not be read from the log');
    if ((await commitInInternalRepo(access, 'f'.repeat(40), FIXTURE.branch)) !== 'missing')
      throw new Error('A commit outside the repo was not reported missing');
    const read = await mintRepoToken(access, 'read', 300);
    if (!read) throw new Error('No read token was issued');
    // GitHub masks only secrets it knows; this one came from Cloudflare (rule 83).
    if (process.env.GITHUB_ACTIONS === 'true') console.log('::add-mask::' + read.token);
    const work = mkdtempSync(join(tmpdir(), 'sam-artifacts-smoke-'));
    try {
      const remote = internalRemote(access);
      // The token reaches git only as an environment header; output is discarded.
      const listed = execFileSync(GIT, ['ls-remote', remote, 'refs/heads/' + FIXTURE.branch], {
        cwd: work,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          HOME: work,
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: `http.${remote}.extraHeader`,
          GIT_CONFIG_VALUE_0: 'Authorization: Bearer ' + read.token,
        },
      });
      if (!listed.startsWith(FIXTURE_COMMIT))
        throw new Error('git could not read the internal repo');
    } finally {
      rmSync(work, { recursive: true, force: true });
      await revokeRepoToken(access, read.id);
    }
    return 'Artifacts: created a throwaway internal repo by import, saw the repeat import as in progress, read a commit and a branch head, refused an unknown commit, and cloned refs with a scoped read token.';
  } finally {
    if (!(await deleteInternalRepo(access)))
      console.log('Artifacts: the throwaway repo could not be deleted');
    else console.log('Temporary Artifacts repo deleted.');
  }
}
