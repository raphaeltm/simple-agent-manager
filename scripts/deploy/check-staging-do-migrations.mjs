// Agent-side Durable Object migration check for staging deploys through an installation service.
//
// The same rule as the "Keep new Durable Object migrations off primary staging" step of
// .github/workflows/deploy-staging.yml, with the same logic (staging-migration-guard.mjs,
// checkInstallation): a commit whose apps/api/wrangler.toml has [[migrations]] tags that
// origin/main lacks must not deploy to primary staging. Migrations only move forward, so once it
// is there every main-based deploy fails the migration preflight until that commit merges. Use
// staging2 instead. origin/main stands for what primary staging runs, as in the workflow.
//
// The installation service does not run this check (knowledge DeploymentArchitecture): agents do.
// staging-service.mjs `deploy` runs it before deploying to `staging`; `--allow-do-migration`
// overrides it there, because it is guidance, not enforcement.
//
//   node scripts/deploy/check-staging-do-migrations.mjs <installation> [--commit <sha>|HEAD]
//   exit 0: may deploy; exit 3: adds migration tags and targets primary staging; 1/2: error
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  checkInstallation,
  PRIMARY_INSTALLATION,
  WRANGLER_TOML,
} from './staging-migration-guard.mjs';
import { readConfig, resolveInstallation } from './staging-service-lib.mjs';

export const BASE_REF = 'refs/remotes/origin/main';

/** Fixed system locations for git, so PATH can never substitute another binary. */
const GIT_LOCATIONS = ['/usr/bin/git', '/usr/local/bin/git', '/bin/git'];

/** The absolute path of git, from a fixed list of system directories. */
export function gitBinary() {
  const found = GIT_LOCATIONS.find((path) => existsSync(path));
  if (!found) throw new Error(`git not found in ${GIT_LOCATIONS.join(', ')}`);
  return found;
}

/** Real git, run in `cwd`. */
export function gitAt(cwd) {
  const git = gitBinary();
  const run = (args) =>
    execFileSync(git, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    fetchMain: () => run(['fetch', '--quiet', 'origin', `+refs/heads/main:${BASE_REF}`]),
    show: (ref, path) => run(['show', `${ref}:${path}`]),
    revParse: (ref) => run(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim(),
  };
}

/**
 * Returns null when `commit` may deploy to `installation`, or the refusal message. Fetches
 * origin/main first so the comparison is against the current main. Fails closed (throws) on a
 * wrangler.toml whose tags cannot be read.
 */
export function checkCommit({ installation, commit, git }) {
  // Same short-circuit as the workflow: only deploys to primary staging are checked.
  if (installation !== PRIMARY_INSTALLATION) return null;
  git.fetchMain();
  const refusal = checkInstallation({
    installation,
    action: 'deploy',
    branchToml: git.show(commit, WRANGLER_TOML),
    mainToml: git.show(BASE_REF, WRANGLER_TOML),
  });
  // The guard's advice names the workflow input; through a service the advice is staging2 itself.
  return refusal
    ? refusal.replace('Use -f environment=staging2', 'Deploy it to staging2 instead')
    : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { commit: { type: 'string', default: 'HEAD' } },
    });
    if (positionals.length !== 1) {
      console.error('Usage: check-staging-do-migrations.mjs <installation> [--commit <sha>|HEAD]');
      process.exit(2);
    }
    // Refuses an unknown installation rather than passing it silently.
    resolveInstallation(readConfig(), positionals[0]);
    const git = gitAt(process.cwd());
    const commit = git.revParse(values.commit);
    const refusal = checkCommit({ installation: positionals[0], commit, git });
    if (refusal) {
      console.error(`Durable Object migration check: ${refusal}`);
      process.exitCode = 3;
    } else
      console.log(`Durable Object migration check: ${commit} may deploy to ${positionals[0]}.`);
  } catch (error) {
    console.error(`Durable Object migration check failed: ${error.message}`);
    process.exitCode = 1;
  }
}
