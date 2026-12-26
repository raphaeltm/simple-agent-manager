// Staging smoke for the installation service's internal repo (src/service/internal-repo.ts and
// the sync job, src/service/sync-supervisor.ts) against the real Cloudflare Artifacts API, on
// a throwaway repo that is always deleted. It creates the repo empty and fills it with the
// real sync program, as a service does, then clones it in full.
// - Every staging deploy fills a tiny public fixture (quick and cheap).
// - `full: true` (scripts/artifacts-fill-smoke.ts) fills SAM main itself, about 500 MB, and
//   checks that builds could resolve the VM agent release from the clone.
// A deployment token without the Artifacts permission is the service's GitHub fallback:
// that outcome is reported, not failed, and the probe's classification is still checked.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  DEFAULT_SYNC_MAX_PUSH_BYTES,
  DEFAULT_SYNC_MAX_PUSH_OBJECTS,
} from '../src/service/builder-sync';
import {
  commitInInternalRepo,
  createInternalRepo,
  deleteInternalRepo,
  internalBranchHead,
  internalRemote,
  mintRepoToken,
  probeInternalRepo,
  revokeRepoToken,
  UNAVAILABLE,
  UPSTREAM_BRANCH,
  UPSTREAM_REMOTE,
} from '../src/service/internal-repo';
import { SYNC_SUPERVISOR } from '../src/service/sync-supervisor';

// github.com/octocat/Hello-World: a long-lived public fixture repository with one branch.
const FIXTURE = { url: 'https://github.com/octocat/Hello-World.git', branch: 'master' };
const SAM = { url: UPSTREAM_REMOTE, branch: UPSTREAM_BRANCH };
// An absolute git, not a PATH lookup (Sonar S4036); the runner's git lives here.
const GIT = process.env.ARTIFACTS_SMOKE_GIT || '/usr/bin/git';
const FILL_WAIT_MS = Number(process.env.ARTIFACTS_SMOKE_FILL_WAIT_MS || 0);
const RESOLVE_RELEASE = resolve(
  import.meta.dirname,
  '../../../scripts/deploy/resolve-vm-agent-release.sh'
);

async function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => done(port));
    });
  });
}

interface FillReport {
  state: string;
  failure?: { reason: string };
  result?: { after?: string; pushes?: number; done?: number; total?: number; carried?: number };
}
/** Runs the sync job's own program against the repo, as the service's container does. */
async function fill(remote: string, token: string, source: typeof SAM, waitMs: number) {
  const work = mkdtempSync(join(tmpdir(), 'sam-artifacts-fill-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['-e', SYNC_SUPERVISOR], {
    stdio: 'ignore',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: work,
      SAM_JOB_NONCE: 'smoke',
      SAM_SYNC_REMOTE: remote,
      SAM_SYNC_TOKEN: token,
      SAM_SYNC_UPSTREAM: source.url,
      SAM_SYNC_BRANCH: source.branch,
      SAM_SYNC_MAX_PUSH_BYTES: String(DEFAULT_SYNC_MAX_PUSH_BYTES),
      SAM_SYNC_MAX_PUSH_OBJECTS: String(DEFAULT_SYNC_MAX_PUSH_OBJECTS),
      SAM_SYNC_TOOLS_READY: '1',
      SAM_SYNC_DIRECTORY: join(work, 'repo'),
      SAM_SYNC_PORT: String(port),
    },
  });
  const started = Date.now();
  try {
    for (;;) {
      await new Promise((done) => setTimeout(done, 5000));
      try {
        const response = await fetch(`http://127.0.0.1:${port}/status`, {
          headers: { Authorization: 'Bearer smoke' },
        });
        const report = (await response.json()) as FillReport;
        if (report.state !== 'running') return { report, seconds: (Date.now() - started) / 1000 };
      } catch {
        /* Not listening yet. */
      }
      if (Date.now() - started > waitMs) throw new Error('The fill did not finish in time');
    }
  } finally {
    child.kill();
    rmSync(work, { recursive: true, force: true });
  }
}

type Access = { token: string; accountId: string; name: string };
type Quiet = {
  cwd: string;
  encoding: 'utf8';
  env: Record<string, string>;
  stdio: ['ignore', 'pipe', 'ignore'];
};
const BASH = process.env.ARTIFACTS_SMOKE_BASH || '/bin/bash';

/** Mints a repo token, masking it in GitHub Actions (GitHub masks only secrets it knows). */
async function repoToken(access: Access, scope: 'read' | 'write', seconds: number, ids: string[]) {
  const minted = await mintRepoToken(access, scope, seconds);
  if (!minted) throw new Error(`No ${scope} token was issued`);
  ids.push(minted.id);
  if (process.env.GITHUB_ACTIONS === 'true') console.log('::add-mask::' + minted.token);
  return minted.token;
}

/** The new repo is empty, and creating it again is not an error. */
async function checkEmpty(access: Access, branch: string) {
  if ((await createInternalRepo(access)).state !== 'empty')
    throw new Error('A repeated create was not treated as an existing repo');
  if ((await probeInternalRepo(access, branch)).state !== 'empty')
    throw new Error('A new repo was not reported empty');
}

/** The REST reads builds and the integrity check use agree with the fill. */
async function checkFilled(access: Access, branch: string, head: string) {
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error('The fill reported no commit');
  if ((await probeInternalRepo(access, branch)).state !== 'ready')
    throw new Error('The filled repo is not reported ready');
  if ((await internalBranchHead(access, branch)) !== head)
    throw new Error('The branch head could not be read from the log');
  if ((await commitInInternalRepo(access, head, branch)) !== 'present')
    throw new Error('The filled commit is not readable');
  if ((await commitInInternalRepo(access, 'f'.repeat(40), branch)) !== 'missing')
    throw new Error('A commit outside the repo was not reported missing');
}

/** A single-branch clone, as a build makes: non-shallow, connected, and as long as the fill said. */
function cloneAndCheck(
  quiet: Quiet,
  remote: string,
  branch: string,
  head: string,
  fill: FillReport
) {
  const clone = join(quiet.cwd, 'clone.git');
  const git = (...args: string[]) => execFileSync(GIT, args, quiet).trim();
  git('clone', '--quiet', '--bare', '--single-branch', '--branch', branch, remote, clone);
  if (git('-C', clone, 'rev-parse', '--is-shallow-repository') !== 'false')
    throw new Error('The clone of the filled repo is shallow');
  git('-C', clone, 'fsck', '--connectivity-only', '--no-progress');
  const commits = git('-C', clone, 'rev-list', '--count', head);
  const firstParent = Number(git('-C', clone, 'rev-list', '--count', '--first-parent', head));
  if (fill.result?.done !== firstParent || fill.result?.total !== firstParent)
    throw new Error('The fill progress does not match the history it pushed');
  const sizeKiB = Number(
    /size-pack: (\d+)/.exec(git('-C', clone, 'count-objects', '-v'))?.[1] ?? 0
  );
  return { clone, commits, firstParent, sizeKiB };
}

/** What a build runs on the clone (rule 54): it hashes the agent's build inputs at `head`. */
function resolveRelease(quiet: Quiet, clone: string, head: string): string {
  const resolved = execFileSync(BASH, [RESOLVE_RELEASE, head], { ...quiet, cwd: clone });
  const release = /release=([a-f0-9]{40})/.exec(resolved)?.[1] ?? '';
  if (!release) throw new Error('resolve-vm-agent-release.sh did not resolve a release');
  return release;
}

export async function artifactsSmoke(
  apiToken: string,
  accountId: string,
  service: string,
  options: { full?: boolean } = {}
) {
  const source = options.full ? SAM : FIXTURE;
  const access = { token: apiToken, accountId, name: `${service}-source` };
  const first = await probeInternalRepo(access, source.branch);
  if (first.state === 'unavailable') {
    if (first.reason !== UNAVAILABLE.permission && first.reason !== UNAVAILABLE.product)
      throw new Error('Artifacts probe gave an unknown reason');
    return `Artifacts: internal repo unavailable (${first.reason}); services on this token build from GitHub. Fill not exercised.`;
  }
  if (first.state !== 'missing')
    throw new Error(`Artifacts probe expected missing, got ${first.state}`);
  const created = await createInternalRepo(access);
  if (created.state === 'unavailable')
    return `Artifacts: reading works but creating was refused (${created.reason}); services on this token build from GitHub.`;
  const tokens: string[] = [];
  const work = mkdtempSync(join(tmpdir(), 'sam-artifacts-smoke-'));
  try {
    if (created.state !== 'empty') throw new Error(`Artifacts create answered ${created.state}`);
    await checkEmpty(access, source.branch);
    const waitMs = FILL_WAIT_MS || (options.full ? 50 * 60000 : 180000);
    const remote = internalRemote(access);
    const write = await repoToken(access, 'write', waitMs / 1000 + 300, tokens);
    const { report, seconds } = await fill(remote, write, source, waitMs);
    if (report.state !== 'completed')
      throw new Error(`The fill ${report.state}: ${report.failure?.reason ?? 'no reason'}`);
    const plain = { PATH: process.env.PATH ?? '', HOME: work, GIT_TERMINAL_PROMPT: '0' };
    const upstreamHead = execFileSync(
      GIT,
      ['ls-remote', source.url, 'refs/heads/' + source.branch],
      {
        encoding: 'utf8',
        env: plain,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    ).slice(0, 40);
    // GitHub may have moved during a long fill; the fill reports what it reached.
    const head = report.result?.after ?? '';
    await checkFilled(access, source.branch, head);
    const read = await repoToken(access, 'read', 1800, tokens);
    // The read token reaches git only as an environment header for the internal remote.
    const quiet: Quiet = {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...plain,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `http.${remote}.extraHeader`,
        GIT_CONFIG_VALUE_0: 'Authorization: Bearer ' + read,
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    };
    const cloned = cloneAndCheck(quiet, remote, source.branch, head, report);
    const release = options.full ? resolveRelease(quiet, cloned.clone, head) : '';
    return [
      `Artifacts: created an empty throwaway internal repo and filled ${options.full ? 'SAM main' : 'a fixture'}`,
      ` with the sync job in ${report.result?.pushes ?? 0} pushes`,
      report.result?.carried ? ` (${report.result.carried} carried batches)` : '',
      ` in ${Math.round(seconds)} s: ${cloned.commits} commits (${cloned.firstParent} first-parent), non-shallow, `,
      `${Math.round(cloned.sizeKiB / 1024)} MiB packed`,
      upstreamHead === head ? '' : ' (GitHub moved during the fill)',
      release ? `; resolve-vm-agent-release.sh gave ${release}` : '',
      '.',
    ].join('');
  } finally {
    rmSync(work, { recursive: true, force: true });
    await Promise.all(tokens.map((id) => revokeRepoToken(access, id)));
    if (await deleteInternalRepo(access)) console.log('Temporary Artifacts repo deleted.');
    else console.log('Artifacts: the throwaway repo could not be deleted');
  }
}
