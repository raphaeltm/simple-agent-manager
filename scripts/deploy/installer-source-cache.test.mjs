import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { canonicalSourceBootstrap } from './installer-source-cache.mjs';
import { publishSourceBundle } from './installer-build-cache.mjs';
import { filesUnder, withFakeR2 } from './installer-fake-r2.mjs';
import { createRequire } from 'node:module';
const installerRequire = createRequire(
  new URL('../../apps/installer/package.json', import.meta.url)
);
const wranglerRequire = createRequire(installerRequire.resolve('wrangler/package.json'));
const { transform } = wranglerRequire('esbuild');
const transformed = await transform(
  'export const source = ' + JSON.stringify(canonicalSourceBootstrap),
  { format: 'esm', keepNames: true }
);
const moduleUrl = (source) =>
  `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const compiled = await import(moduleUrl(transformed.code));
const { default: restoreCanonicalSource } = await import(
  moduleUrl('export default ' + compiled.source)
);
test('keepNames compiled bootstrap runs cleanly, restores full history offline and rejects tampering', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'sam-source-cache-'));
  try {
    const remote = join(root, 'upstream');
    fs.mkdirSync(remote);
    const git = (...args) =>
      execFileSync('/usr/bin/git', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    git('init', remote);
    git('-C', remote, 'config', 'user.email', 'test@example.com');
    git('-C', remote, 'config', 'user.name', 'Test');
    fs.writeFileSync(join(remote, 'source'), 'baseline');
    git('-C', remote, 'add', '.');
    git('-C', remote, 'commit', '-m', 'first');
    const first = git('-C', remote, 'rev-parse', 'HEAD');
    fs.writeFileSync(join(remote, 'source'), 'approved');
    git('-C', remote, 'commit', '-am', 'second');
    const commit = git('-C', remote, 'rev-parse', 'HEAD');
    const objects = new Map();
    const store = {
      get(key, file) {
        if (!objects.has(key)) return false;
        fs.writeFileSync(file, objects.get(key));
        return true;
      },
      put(key, file) {
        if (!objects.has(key)) objects.set(key, fs.readFileSync(file));
      },
    };
    const environment = { SAM_SOURCE_COMMIT: commit };
    const one = await restoreCanonicalSource({
      environment,
      store,
      remote,
      directory: join(root, 'first'),
      work: join(root, 'work'),
    });
    environment.SAM_SOURCE_IDENTITY = JSON.stringify(one);
    fs.rmSync(remote, { recursive: true });
    const two = await restoreCanonicalSource({
      environment,
      store,
      remote,
      directory: join(root, 'restored'),
      work: join(root, 'work'),
    });
    assert.deepEqual(one, two);
    assert.equal(git('-C', join(root, 'restored'), 'show', `${first}:source`), 'baseline');
    assert.equal(fs.readFileSync(join(root, 'restored', 'source'), 'utf8'), 'approved');
    const savedManifest = objects.get(`${commit}.json`);
    objects.delete(`${commit}.json`);
    await assert.rejects(
      restoreCanonicalSource({
        environment,
        store,
        remote,
        directory: join(root, 'missing'),
        work: join(root, 'work'),
      }),
      /manifest missing/
    );
    for (const changed of [
      { ...one, tree: 'f'.repeat(40) },
      { ...one, bundleSHA256: 'f'.repeat(64) },
      { ...one, bundleBytes: one.bundleBytes + 1 },
    ]) {
      objects.set(`${commit}.json`, Buffer.from(JSON.stringify(changed)));
      await assert.rejects(
        restoreCanonicalSource({
          environment,
          store,
          remote,
          directory: join(root, 'changed'),
          work: join(root, 'work'),
        }),
        /identity changed/
      );
    }
    objects.set(`${commit}.json`, savedManifest);
    objects.set(`objects/${one.bundleSHA256}.bundle`, Buffer.from('tampered'));
    await assert.rejects(
      restoreCanonicalSource({
        environment,
        store,
        remote,
        directory: join(root, 'broken'),
        work: join(root, 'work'),
      }),
      /integrity/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The real repository has thousands of agent branches. '--all' bundled every
// one of them (1.02 GiB), exceeding the 1 GiB source-object ceiling, and the
// first real full install failed at read-back (staging, 2026-11-06). The
// bundle must carry only the approved commit's own full history.
test('publishes only the approved commit history, not unrelated branches', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'sam-source-scope-'));
  try {
    const remote = join(root, 'upstream');
    fs.mkdirSync(remote);
    const git = (...args) =>
      execFileSync('/usr/bin/git', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    git('init', '-b', 'main', remote);
    git('-C', remote, 'config', 'user.email', 'test@example.com');
    git('-C', remote, 'config', 'user.name', 'Test');
    fs.writeFileSync(join(remote, 'source'), 'baseline');
    git('-C', remote, 'add', '.');
    git('-C', remote, 'commit', '-m', 'first');
    const first = git('-C', remote, 'rev-parse', 'HEAD');
    git('-C', remote, 'checkout', '-b', 'unrelated');
    fs.writeFileSync(join(remote, 'large-review-artifact'), 'x'.repeat(4096));
    git('-C', remote, 'add', '.');
    git('-C', remote, 'commit', '-m', 'unrelated branch');
    const unrelated = git('-C', remote, 'rev-parse', 'HEAD');
    git('-C', remote, 'checkout', 'main');
    fs.writeFileSync(join(remote, 'source'), 'approved');
    git('-C', remote, 'commit', '-am', 'second');
    const commit = git('-C', remote, 'rev-parse', 'HEAD');
    const objects = new Map();
    const store = {
      get(key, file) {
        if (!objects.has(key)) return false;
        fs.writeFileSync(file, objects.get(key));
        return true;
      },
      put(key, file) {
        if (!objects.has(key)) objects.set(key, fs.readFileSync(file));
      },
    };
    const environment = { SAM_SOURCE_COMMIT: commit };
    const published = await restoreCanonicalSource({
      environment,
      store,
      remote,
      directory: join(root, 'first'),
      work: join(root, 'work'),
    });
    environment.SAM_SOURCE_IDENTITY = JSON.stringify(published);
    fs.rmSync(remote, { recursive: true });
    await restoreCanonicalSource({
      environment,
      store,
      remote,
      directory: join(root, 'restored'),
      work: join(root, 'work'),
    });
    const restored = join(root, 'restored');
    assert.equal(git('-C', restored, 'show', `${first}:source`), 'baseline');
    assert.equal(git('-C', restored, 'rev-parse', '--is-shallow-repository'), 'false');
    assert.throws(() => git('-C', restored, 'cat-file', '-e', `${unrelated}^{commit}`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A new installation of the same account and domain has an empty per-installation
// store but the shared state-bucket cache. Reach it the way production does: the
// restore keeps an upstream bundle, the engine's publisher offers it, and a later
// restore uses it instead of the network; a corrupted entry falls back and is repaired.
test('fresh installations reuse a verified shared source bundle and survive a corrupted one', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'sam-source-shared-'));
  try {
    const remote = join(root, 'upstream');
    fs.mkdirSync(remote);
    const git = (...args) =>
      execFileSync('/usr/bin/git', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    git('init', remote);
    git('-C', remote, 'config', 'user.email', 'test@example.com');
    git('-C', remote, 'config', 'user.name', 'Test');
    fs.writeFileSync(join(remote, 'source'), 'approved');
    git('-C', remote, 'add', '.');
    git('-C', remote, 'commit', '-m', 'only');
    const commit = git('-C', remote, 'rev-parse', 'HEAD');
    const memory = (overwrite) => {
      const objects = new Map();
      return {
        objects,
        get: async (key, file) => {
          if (!objects.has(key)) return false;
          fs.writeFileSync(file, objects.get(key));
          return true;
        },
        put: async (key, file) => {
          if (overwrite || !objects.has(key)) objects.set(key, fs.readFileSync(file));
        },
      };
    };
    // The state bucket's `installer-cache/` prefix, and the restore's `source/` view of it.
    const stateBucket = memory(true);
    const shared = {
      get: (key, file) => stateBucket.get(`source/${key}`, file),
      put: () => assert.fail('the restore never writes the shared cache'),
    };
    const install = async (name) => {
      const directory = join(root, name);
      const manifest = await restoreCanonicalSource({
        environment: { SAM_SOURCE_COMMIT: commit },
        store: memory(false),
        shared,
        remote,
        directory,
        work: join(root, `${name}-work`),
      });
      return {
        directory,
        manifest,
        published: await publishSourceBundle({ store: stateBucket, root: directory, commit }),
      };
    };
    const first = await install('first');
    assert.equal(first.published, 'published');
    assert.equal(
      fs.existsSync(join(first.directory, '.wrangler/installer-source-upstream.bundle')),
      false
    );
    fs.renameSync(remote, `${remote}-offline`);
    const second = await install('second');
    assert.deepEqual(second.manifest, first.manifest);
    assert.equal(second.published, 'skipped');
    assert.equal(fs.readFileSync(join(second.directory, 'source'), 'utf8'), 'approved');
    const object = `source/objects/${first.manifest.bundleSHA256}.bundle`;
    const original = stateBucket.objects.get(object);
    stateBucket.objects.set(object, Buffer.alloc(original.length, 0x78));
    // Offline, a corrupted shared bundle is a miss that needs the network, never a hit.
    await assert.rejects(install('offline'));
    fs.renameSync(`${remote}-offline`, remote);
    const third = await install('third');
    assert.equal(third.published, 'published');
    // Repaired: the next fresh installation needs no network again.
    fs.renameSync(remote, `${remote}-offline`);
    assert.equal((await install('fourth')).manifest.commit, commit);
    // A planted entry for the right commit and tree, but carrying extra refs (here a
    // tag that would rewrite `git describe`), is rejected even with a matching digest.
    fs.renameSync(`${remote}-offline`, remote);
    git('-C', remote, 'tag', 'v99.0.0');
    const planted = join(root, 'planted.bundle');
    git('-C', remote, 'bundle', 'create', planted, 'HEAD', '--tags');
    const bytes = fs.readFileSync(planted);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    stateBucket.objects.set(`source/objects/${digest}.bundle`, bytes);
    stateBucket.objects.set(
      `source/${commit}.json`,
      Buffer.from(
        JSON.stringify({ ...first.manifest, bundleSHA256: digest, bundleBytes: bytes.length })
      )
    );
    fs.renameSync(remote, `${remote}-offline`);
    await assert.rejects(install('planted'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('restore over the real R2 transport leaves no storage credential behind', async () => {
  await withFakeR2(async ({ root, log }) => {
    const remote = join(root, 'upstream');
    fs.mkdirSync(remote);
    const git = (...args) =>
      execFileSync('/usr/bin/git', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    git('init', remote);
    git('-C', remote, 'config', 'user.email', 'test@example.com');
    git('-C', remote, 'config', 'user.name', 'Test');
    fs.writeFileSync(join(remote, 'source'), 'approved');
    git('-C', remote, 'add', '.');
    git('-C', remote, 'commit', '-m', 'only');
    const secret = 'd'.repeat(64);
    const environment = {
      SAM_SOURCE_COMMIT: git('-C', remote, 'rev-parse', 'HEAD'),
      CF_ACCOUNT_ID: 'a'.repeat(32),
      SAM_ARTIFACTS_BUCKET: 'installation-builds',
      SAM_BUILD_CACHE_BUCKET: 's123abc-pulumi-state-production',
      R2_ACCESS_KEY_ID: 'b'.repeat(32),
      R2_SECRET_ACCESS_KEY: secret,
    };
    const work = join(root, 'work');
    const directory = join(root, 'source');
    const accepted = await restoreCanonicalSource({ environment, remote, directory, work });
    // A failed restore (tampered saved bundle) must not leave the credential either.
    const saved = join(
      root,
      'bucket/installation-builds/installer/source/objects',
      `${accepted.bundleSHA256}.bundle`
    );
    fs.writeFileSync(saved, Buffer.alloc(fs.statSync(saved).size, 0x78));
    await assert.rejects(
      restoreCanonicalSource({
        environment: { ...environment, SAM_SOURCE_IDENTITY: JSON.stringify(accepted) },
        remote,
        directory: join(root, 'resumed'),
        work,
      }),
      /integrity/
    );
    // The per-installation bundle went through the transport with the credential...
    assert.ok(fs.readFileSync(log, 'utf8').includes(secret));
    assert.ok(filesUnder(join(root, 'bucket', 'installation-builds')).length >= 2);
    // ...and no file left in the checkout or scratch space holds it.
    for (const file of [...filesUnder(work), ...filesUnder(directory)])
      assert.ok(!fs.readFileSync(file).includes(secret), file);
  });
});

// The installation's internal Artifacts repo (apps/installer/src/service/internal-repo.ts).
// Its read token must reach git only as an environment header scoped to that remote: never
// a URL, a command line, another git invocation, or another host.
test('clones from the internal repo with the token only in an environment header', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'sam-source-internal-'));
  const path = process.env.PATH;
  try {
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const git = (...args) =>
      execFileSync(realGit, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const remote = join(root, 'upstream');
    git('init', '-b', 'main', remote);
    git('-C', remote, 'config', 'user.email', 'test@example.com');
    git('-C', remote, 'config', 'user.name', 'Test');
    fs.writeFileSync(join(remote, 'source'), 'approved');
    git('-C', remote, 'add', '.');
    git('-C', remote, 'commit', '-m', 'approved');
    const commit = git('-C', remote, 'rev-parse', 'HEAD');
    const bin = join(root, 'bin');
    fs.mkdirSync(bin);
    const log = join(root, 'git.log');
    fs.writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nprintf 'argv=%s key=%s value=%s\\n' "$*" "$GIT_CONFIG_KEY_0" "$GIT_CONFIG_VALUE_0" >> '${log}'\nexec '${realGit}' "$@"\n`,
      { mode: 0o755 }
    );
    process.env.PATH = `${bin}:${path}`;
    const token = 'art_v2_x_' + 'c0ffee'.repeat(6) + '?expires=1999999999';
    const internal = `https://${'a'.repeat(32)}.artifacts.cloudflare.net/git/default/sam-x-source.git`;
    const objects = new Map();
    const store = {
      get(key, file) {
        if (!objects.has(key)) return false;
        fs.writeFileSync(file, objects.get(key));
        return true;
      },
      put(key, file) {
        if (!objects.has(key)) objects.set(key, fs.readFileSync(file));
      },
    };
    const environment = {
      SAM_SOURCE_COMMIT: commit,
      SAM_SOURCE_REMOTE: internal,
      SAM_SOURCE_TOKEN: token,
    };
    // `remote` stands in for the network: the clone itself reads a local repository.
    await restoreCanonicalSource({
      environment,
      store,
      remote,
      directory: join(root, 'restored'),
      work: join(root, 'work'),
    });
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.ok(
      lines.every((line) => !/c0ffee/.test(line.slice(0, line.indexOf(' key=')))),
      'no git command line carries the token'
    );
    const clones = lines.filter((line) => line.startsWith('argv=clone '));
    assert.equal(clones.length, 1);
    assert.ok(
      clones[0].endsWith(`key=http.${internal}.extraHeader value=Authorization: Bearer ${token}`)
    );
    // Every other git process ran without the header.
    assert.ok(
      lines
        .filter((line) => !line.startsWith('argv=clone '))
        .every((line) => !line.includes('extraHeader') && !line.includes('c0ffee'))
    );
    assert.equal(git('-C', join(root, 'restored'), 'rev-parse', 'HEAD'), commit);
    for (const [remoteValue, tokenValue] of [
      ['https://evil.example.com/git/default/sam-x-source.git', token],
      [internal.replace('https://', 'http://'), token],
      [internal, ''],
      [internal, 'has space'],
    ])
      await assert.rejects(
        restoreCanonicalSource({
          environment: {
            SAM_SOURCE_COMMIT: commit,
            SAM_SOURCE_REMOTE: remoteValue,
            SAM_SOURCE_TOKEN: tokenValue,
          },
          store,
          remote,
          directory: join(root, 'refused'),
          work: join(root, 'work'),
        }),
        /Invalid internal source remote/
      );
  } finally {
    process.env.PATH = path;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** An empty upstream repository, and git by its real path so a logging wrapper can go on PATH. */
function createUpstream(root) {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const git = (...args) =>
    execFileSync(realGit, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const upstream = join(root, 'upstream');
  git('init', '-b', 'main', upstream);
  git('-C', upstream, 'config', 'user.email', 'test@example.com');
  git('-C', upstream, 'config', 'user.name', 'Test');
  return { git, realGit, upstream };
}

// The internal repo is optional: if its clone fails, the same pinned commit comes from
// GitHub, and the GitHub clone never carries the internal repo's header.
test('falls back to the GitHub clone, without the header, when the internal clone fails', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'sam-source-fallback-'));
  const path = process.env.PATH;
  try {
    const { git, realGit, upstream } = createUpstream(root);
    fs.writeFileSync(join(upstream, 'source'), 'approved');
    git('-C', upstream, 'add', '.');
    git('-C', upstream, 'commit', '-m', 'approved');
    const commit = git('-C', upstream, 'rev-parse', 'HEAD');
    const bin = join(root, 'bin');
    fs.mkdirSync(bin);
    const log = join(root, 'git.log');
    fs.writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nprintf 'argv=%s value=%s\\n' "$*" "$GIT_CONFIG_VALUE_0" >> '${log}'\nexec '${realGit}' "$@"\n`,
      { mode: 0o755 }
    );
    process.env.PATH = `${bin}:${path}`;
    const token = 'art_v2_x_' + 'beef'.repeat(9) + '?expires=1999999999';
    const objects = new Map();
    const store = {
      get(key, file) {
        if (!objects.has(key)) return false;
        fs.writeFileSync(file, objects.get(key));
        return true;
      },
      put(key, file) {
        if (!objects.has(key)) objects.set(key, fs.readFileSync(file));
      },
    };
    await restoreCanonicalSource({
      environment: {
        SAM_SOURCE_COMMIT: commit,
        SAM_SOURCE_REMOTE: `https://${'a'.repeat(32)}.artifacts.cloudflare.net/git/default/x-source.git`,
        SAM_SOURCE_TOKEN: token,
      },
      store,
      // The internal clone fails (an unreachable repository); `fallbackRemote` stands in for GitHub.
      remote: join(root, 'unreachable'),
      fallbackRemote: upstream,
      directory: join(root, 'restored'),
      work: join(root, 'work'),
    });
    assert.equal(git('-C', join(root, 'restored'), 'rev-parse', 'HEAD'), commit);
    const clones = fs
      .readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.startsWith('argv=clone '));
    assert.equal(clones.length, 2);
    assert.ok(clones[0].includes('unreachable') && clones[0].includes('beef'));
    assert.ok(clones[1].includes(upstream) && !clones[1].includes('beef'));
  } finally {
    process.env.PATH = path;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A full clone of the real repository is 1.6 GB: over 3,000 old branches and the tag that
// archives the replaced history. A build needs one commit and its history (70 MB). These tests
// use a file:// remote, so objects travel as they do over https: a plain path clone hard-links
// the whole object store and would hide what is downloaded.
async function withBranchyUpstream(run) {
  const root = fs.mkdtempSync(join(tmpdir(), 'sam-source-branches-'));
  const path = process.env.PATH;
  try {
    const { git, realGit, upstream } = createUpstream(root);
    // GitHub answers a fetch for any commit it stores, on a branch or not.
    git('-C', upstream, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const commit = (name) => {
      fs.writeFileSync(join(upstream, name), name);
      git('-C', upstream, 'add', '.');
      git('-C', upstream, 'commit', '-m', name);
      return git('-C', upstream, 'rev-parse', 'HEAD');
    };
    const commits = { root: commit('root') };
    git('-C', upstream, 'tag', '-a', 'v2026.01.01', '-m', 'release');
    commits.main = commit('main');
    git('-C', upstream, 'checkout', '-b', 'old', commits.root);
    commits.old = commit('old');
    git('-C', upstream, 'checkout', '-b', 'staging', commits.root);
    commits.stagingParent = commit('staging-parent');
    commits.staging = commit('staging');
    git('-C', upstream, 'checkout', '--orphan', 'replaced');
    commits.archived = commit('archived');
    git('-C', upstream, 'tag', '-a', 'archive/old-history', '-m', 'replaced history');
    git('-C', upstream, 'checkout', '--detach', commits.root);
    commits.pull = commit('pull-request-from-a-fork');
    git('-C', upstream, 'update-ref', 'refs/pull/1/head', commits.pull);
    git('-C', upstream, 'checkout', 'main');
    git('-C', upstream, 'branch', '-D', 'replaced');
    const bin = join(root, 'bin');
    fs.mkdirSync(bin);
    const log = join(root, 'git.log');
    fs.writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nprintf 'argv=%s value=%s\\n' "$*" "$GIT_CONFIG_VALUE_0" >> '${log}'\nexec '${realGit}' "$@"\n`,
      { mode: 0o755 }
    );
    process.env.PATH = `${bin}:${path}`;
    let count = 0;
    const restore = async (commit, options = {}) => {
      count += 1;
      fs.writeFileSync(log, '');
      const objects = new Map();
      const directory = join(root, `restored-${count}`);
      await restoreCanonicalSource({
        remote: `file://${upstream}`,
        directory,
        work: join(root, `work-${count}`),
        store: {
          get: (key, file) => objects.has(key) && (fs.writeFileSync(file, objects.get(key)), true),
          put: (key, file) => objects.has(key) || objects.set(key, fs.readFileSync(file)),
        },
        ...options,
        environment: { SAM_SOURCE_COMMIT: commit, ...options.environment },
      });
      const holds = Object.keys(commits).filter((name) => {
        try {
          git('-C', directory, 'cat-file', '-e', `${commits[name]}^{commit}`);
          return true;
        } catch {
          return false;
        }
      });
      return { directory, holds: holds.sort(), log: fs.readFileSync(log, 'utf8').split('\n') };
    };
    await run({ root, git, upstream, commits, restore, log });
  } finally {
    process.env.PATH = path;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const remoteCommands = (lines) =>
  lines.filter((line) => /^argv=(-C \S+ )?(clone|fetch|ls-remote) /.test(line));

test('downloads only the default branch for a commit on it, with its release tags', async () => {
  await withBranchyUpstream(async ({ git, upstream, commits, restore }) => {
    const { directory, holds, log } = await restore(commits.main);
    assert.equal(git('-C', directory, 'rev-parse', 'HEAD'), commits.main);
    assert.deepEqual(holds, ['main', 'root']);
    assert.equal(remoteCommands(log).length, 1);
    // `git describe` names a build that is given no version (packages/vm-agent/Makefile).
    const described = git('-C', directory, 'describe', '--tags', '--always');
    assert.match(described, /^v2026\.01\.01-1-g/);
    assert.equal(described, git('-C', upstream, 'describe', '--tags', '--always', commits.main));
  });
});

test('fetches exactly a commit at the head of another upstream branch or tag', async () => {
  await withBranchyUpstream(async ({ git, commits, restore }) => {
    const branch = await restore(commits.staging);
    assert.equal(git('-C', branch.directory, 'rev-parse', 'HEAD'), commits.staging);
    assert.deepEqual(branch.holds, ['main', 'root', 'staging', 'stagingParent']);
    assert.equal(git('-C', branch.directory, 'rev-parse', '--is-shallow-repository'), 'false');
    const tag = await restore(commits.archived);
    assert.equal(git('-C', tag.directory, 'rev-parse', 'HEAD'), commits.archived);
    assert.deepEqual(tag.holds, ['archived', 'main', 'root']);
  });
});

test('still builds a commit inside another upstream branch', async () => {
  await withBranchyUpstream(async ({ git, commits, restore }) => {
    const { directory, holds } = await restore(commits.stagingParent);
    assert.equal(git('-C', directory, 'rev-parse', 'HEAD'), commits.stagingParent);
    // No ref names the commit, so every branch and tag was fetched, as before.
    assert.ok(holds.includes('old') && holds.includes('archived'));
    assert.ok(!holds.includes('pull'));
  });
});

test('fetches every branch and tag when the remote refuses a fetch by hash', async () => {
  await withBranchyUpstream(async ({ root, git, commits, restore }) => {
    const wrapper = join(root, 'bin', 'git');
    const [shebang, ...rest] = fs.readFileSync(wrapper, 'utf8').split('\n');
    const refuse = `case "$*" in *"fetch origin ${commits.staging}") echo refused >> '${root}/refused'; exit 128;; esac`;
    fs.writeFileSync(wrapper, [shebang, refuse, ...rest].join('\n'));
    const { directory, holds } = await restore(commits.staging);
    assert.equal(fs.readFileSync(join(root, 'refused'), 'utf8'), 'refused\n');
    assert.equal(git('-C', directory, 'rev-parse', 'HEAD'), commits.staging);
    assert.ok(holds.includes('old') && holds.includes('archived'));
    assert.ok(!holds.includes('pull'));
  });
});

test('refuses a commit that only a fork or pull request holds, although the host serves it', async () => {
  await withBranchyUpstream(async ({ root, git, upstream, commits, restore }) => {
    await assert.rejects(restore(commits.pull));
    await assert.rejects(restore('e'.repeat(40)));
    // Control: the same remote hands that commit to anyone who asks for it by hash.
    const probe = join(root, 'probe');
    git('init', probe);
    git('-C', probe, 'fetch', `file://${upstream}`, commits.pull);
    assert.equal(git('-C', probe, 'rev-parse', 'FETCH_HEAD'), commits.pull);
  });
});

test('refuses a shallow upstream', async () => {
  await withBranchyUpstream(async ({ root, git, upstream, commits, restore }) => {
    const shallow = join(root, 'shallow');
    git('clone', '--bare', '--depth', '1', `file://${upstream}`, shallow);
    await assert.rejects(
      restore(commits.main, { remote: `file://${shallow}` }),
      /Canonical source identity mismatch/
    );
  });
});

test('fetches another branch from the internal repo with the token only in the environment', async () => {
  await withBranchyUpstream(async ({ git, commits, restore }) => {
    const token = 'art_v2_x_' + 'f00d'.repeat(9) + '?expires=1999999999';
    const { directory, log } = await restore(commits.staging, {
      fallbackRemote: '/nonexistent',
      environment: {
        SAM_SOURCE_REMOTE: `https://${'a'.repeat(32)}.artifacts.cloudflare.net/git/default/x-source.git`,
        SAM_SOURCE_TOKEN: token,
      },
    });
    assert.equal(git('-C', directory, 'rev-parse', 'HEAD'), commits.staging);
    const remote = remoteCommands(log);
    assert.deepEqual(
      remote.map((line) => /(clone|ls-remote|fetch) /.exec(line)[1]),
      ['clone', 'ls-remote', 'fetch']
    );
    for (const line of log) {
      const [argv, value] = line.split(' value=');
      assert.ok(!argv.includes('f00d'), 'no git command line carries the token');
      if (remote.includes(line)) assert.equal(value, `Authorization: Bearer ${token}`);
      else assert.ok(!line.includes('f00d'), 'local git commands run without the token');
    }
  });
});
