// node --test scripts/deploy/check-staging-do-migrations.test.mjs (run in CI by
// scripts/quality/staging-service-tooling.test.ts). Uses real git repositories: an "origin" whose
// main carries the real apps/api/wrangler.toml, and a clone with one branch that adds a Durable
// Object migration tag and one that does not.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkCommit, gitAt } from './check-staging-do-migrations.mjs';
import { migrationTags, WRANGLER_TOML } from './staging-migration-guard.mjs';

const SCRIPT = fileURLToPath(new URL('./check-staging-do-migrations.mjs', import.meta.url));
const MAIN_TOML = readFileSync(new URL('../../apps/api/wrangler.toml', import.meta.url), 'utf8');
const NEXT_TAG = `v${Number(migrationTags(MAIN_TOML, 'main').at(-1).slice(1)) + 1}`;

let root, clone, withMigration, without;
const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@e',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@e',
    },
  }).trim();
const commitToml = (cwd, toml, message) => {
  writeFileSync(join(cwd, WRANGLER_TOML), toml);
  git(cwd, 'add', WRANGLER_TOML);
  git(cwd, 'commit', '--quiet', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
};

before(() => {
  root = mkdtempSync(join(tmpdir(), 'do-migration-check-'));
  const seed = join(root, 'seed');
  mkdirSync(join(seed, 'apps/api'), { recursive: true });
  git(seed, 'init', '--quiet', '-b', 'main');
  commitToml(seed, MAIN_TOML, 'main');
  git(root, 'clone', '--quiet', '--bare', seed, 'origin.git');
  git(root, 'clone', '--quiet', join(root, 'origin.git'), 'clone');
  clone = join(root, 'clone');
  git(clone, 'checkout', '--quiet', '-b', 'adds-migration');
  withMigration = commitToml(
    clone,
    `${MAIN_TOML}\n[[migrations]]\ntag = "${NEXT_TAG}"\nnew_sqlite_classes = ["NewThing"]\n`,
    'migration'
  );
  git(clone, 'checkout', '--quiet', '-b', 'no-migration', 'origin/main');
  without = commitToml(clone, `${MAIN_TOML}\n# a comment only\n`, 'no migration');
});

after(() => rmSync(root, { recursive: true, force: true }));

test('a commit adding a migration tag is refused for primary staging only', () => {
  const refusal = checkCommit({
    installation: 'staging',
    commit: withMigration,
    git: gitAt(clone),
  });
  assert.match(refusal, new RegExp(`${NEXT_TAG}[\\s\\S]*staging2`));
  assert.equal(
    checkCommit({ installation: 'staging2', commit: withMigration, git: gitAt(clone) }),
    null
  );
});

test('a commit without new migration tags may deploy to primary staging', () => {
  assert.equal(checkCommit({ installation: 'staging', commit: without, git: gitAt(clone) }), null);
});

test('main moving ahead (the migration merged) makes the same commit acceptable', () => {
  const seedMain = join(root, 'advance');
  git(root, 'clone', '--quiet', join(root, 'origin.git'), 'advance');
  git(seedMain, 'fetch', '--quiet', clone, 'adds-migration');
  git(seedMain, 'push', '--quiet', 'origin', 'FETCH_HEAD:refs/heads/main');
  try {
    assert.equal(
      checkCommit({ installation: 'staging', commit: withMigration, git: gitAt(clone) }),
      null
    );
  } finally {
    git(
      seedMain,
      'push',
      '--quiet',
      '--force',
      'origin',
      `${git(clone, 'rev-parse', 'refs/remotes/origin/main~1')}:refs/heads/main`
    );
    gitAt(clone).fetchMain();
  }
});

test('the command exits 3 on a refusal, 0 when allowed, 2 on bad arguments, 1 on an unknown installation', () => {
  const runCheck = (...args) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { cwd: clone, encoding: 'utf8' });
  const refused = runCheck('staging', '--commit', withMigration);
  assert.equal(refused.status, 3, refused.stderr);
  assert.match(refused.stderr, new RegExp(NEXT_TAG));
  assert.equal(runCheck('staging', '--commit', without).status, 0);
  assert.equal(runCheck('staging2', '--commit', withMigration).status, 0);
  assert.equal(runCheck().status, 2);
  assert.equal(runCheck('prod', '--commit', without).status, 1);
});

test('an unreadable wrangler.toml fails closed', () => {
  git(clone, 'checkout', '--quiet', '-b', 'broken', 'origin/main');
  const broken = commitToml(clone, 'name = "worker"\n', 'broken');
  assert.throws(
    () => checkCommit({ installation: 'staging', commit: broken, git: gitAt(clone) }),
    /tag/
  );
});
