// Agent-side staging deploys through an installation service (apps/installer, agent API).
// Replaces, for agents, `scripts/deploy/staging-lease.mjs status` and `deploy-staging.yml`:
//
//   node scripts/deploy/staging-service.mjs status  <staging|staging2>
//   node scripts/deploy/staging-service.mjs reserve <installation> [--label L] [--task ID]
//   node scripts/deploy/staging-service.mjs deploy  <installation> [--commit SHA|HEAD] [--hold N] [--wait]
//   node scripts/deploy/staging-service.mjs job     <installation> <jobId> [--wait]
//   node scripts/deploy/staging-service.mjs release <installation>
//   node scripts/deploy/staging-service.mjs smoke   <installation> [-- <playwright args>]
//
// Each call except `smoke` needs a SAM workload identity token whose audience is the service's
// origin, in SAM_OIDC_TOKEN. In a SAM workspace, run each call through exec_with_secrets with
// `oidc: { audience: "<origin>" }`: SAM injects a fresh token into that one process, and this
// script never prints it (staging-service-lib.mjs, createOutput). Tokens last about 5 minutes, so
// `deploy --wait` and `job --wait` stop before the token expires and exit 75 with the command that
// continues. Service origins: scripts/deploy/staging-services.json. `--help` for the rest.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { gitAt, gitBinary } from './check-staging-do-migrations.mjs';
import { run } from './staging-service-commands.mjs';
import { createOutput, readConfig } from './staging-service-lib.mjs';
import { smoke } from './staging-service-smoke.mjs';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
// The workspace that installs @playwright/test; tests/smoke resolves it from the repo root.
const PLAYWRIGHT_SOURCE = 'apps/web/node_modules/@playwright/test';

/** Real git for the commands: the DO check's reads plus branch and push. */
export function realGit(cwd, out) {
  const base = gitAt(cwd);
  const git = gitBinary();
  return {
    ...base,
    currentBranch: () =>
      execFileSync(git, ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' }).trim(),
    // The token is only in `env` (GIT_CONFIG_*); output is returned for redacted printing.
    push(remote, refspec, env) {
      const result = spawnSync(git, ['push', '--porcelain', remote, refspec], {
        cwd,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (result.error) out.warn(`git push could not start: ${result.error.message}`);
      return { status: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
    },
  };
}

/** Makes `@playwright/test` resolvable from tests/smoke, as the CI job does with a symlink. */
function linkPlaywright(out) {
  const target = join(REPO, 'node_modules/@playwright/test');
  if (existsSync(join(target, 'cli.js'))) return target;
  const source = join(REPO, PLAYWRIGHT_SOURCE);
  if (!existsSync(join(source, 'cli.js')))
    throw new Error(`@playwright/test is not installed at ${PLAYWRIGHT_SOURCE}; run pnpm install`);
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(relative(dirname(target), source), target, 'dir');
  out.say(`Linked node_modules/@playwright/test to ${PLAYWRIGHT_SOURCE} (untracked, as in CI).`);
  return target;
}

/** Links Playwright and makes Chromium launchable; returns the CLI path, or null. */
function preparePlaywright(out) {
  const cli = join(linkPlaywright(out), 'cli.js');
  return prepareChromium(cli, out) ? cli : null;
}

const LAUNCH_PROBE =
  "import('@playwright/test').then(async ({ chromium }) => (await chromium.launch()).close())";

/**
 * Installs this Playwright version's Chromium (as the CI job does; a no-op when present), then
 * proves it launches. A SAM workspace may lack Chromium's system libraries, which CI runners
 * have: only then are they installed (`install-deps`, apt through sudo).
 */
function prepareChromium(cli, out) {
  const step = (args) =>
    spawnSync(process.execPath, args, { cwd: REPO, stdio: 'inherit' }).status === 0;
  const launches = () =>
    spawnSync(process.execPath, ['--input-type=module', '-e', LAUNCH_PROBE], {
      cwd: REPO,
      stdio: 'ignore',
    }).status === 0;
  if (!step([cli, 'install', 'chromium'])) {
    out.warn('Could not install Chromium for Playwright; smoke tests not run.');
    return false;
  }
  if (launches()) return true;
  out.say(
    `Chromium does not launch here; installing its system libraries: node ${relative(REPO, cli)} install-deps chromium (apt through sudo).`
  );
  if (step([cli, 'install-deps', 'chromium']) && launches()) return true;
  out.warn('Chromium still does not launch (missing system libraries?); smoke tests not run.');
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = createOutput();
  const deps = {
    env: process.env,
    fetch: globalThis.fetch,
    out,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    installations: readConfig(),
    git: realGit(process.cwd(), out),
  };
  deps.smoke = (target, passThrough) =>
    smoke(target, passThrough, {
      ...deps,
      preparePlaywright: () => preparePlaywright(out),
      run: (args, env) =>
        spawnSync(process.execPath, args, { cwd: REPO, stdio: 'inherit', env }).status ?? 1,
    });
  process.exitCode = await run(process.argv.slice(2), deps);
}
