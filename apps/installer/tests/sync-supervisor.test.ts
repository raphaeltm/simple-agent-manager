// The internal repo sync job's container program (sync-supervisor.ts), run for real with
// node and git against local repositories standing in for GitHub and the internal repo.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { SYNC_SUPERVISOR } from '../src/service/sync-supervisor';

const TOKEN = 'art_v2_x_' + 'f00d'.repeat(10) + '?expires=1999999999';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
function git(...args: string[]): string {
  return execFileSync(realGit, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/** GitHub (`upstream`, a working repo) and the internal repo (a bare copy at `base`). */
function repos(options: { commits: number; fileBytes?: number; empty?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'sam-sync-'));
  roots.push(root);
  const upstream = join(root, 'upstream');
  git('init', '--quiet', '--initial-branch=main', upstream);
  git('-C', upstream, 'config', 'user.email', 'test@example.com');
  git('-C', upstream, 'config', 'user.name', 'Test');
  const commits: string[] = [];
  const commit = (index: number, bytes = options.fileBytes ?? 16) => {
    // Random bytes do not compress: each commit adds about `bytes` to a pack.
    writeFileSync(join(upstream, `file-${index}.bin`), randomBytes(bytes));
    git('-C', upstream, 'add', '.');
    git('-C', upstream, 'commit', '--quiet', '-m', `commit ${index}`);
    commits.push(git('-C', upstream, 'rev-parse', 'HEAD'));
  };
  commit(0, 16);
  for (let index = 1; index <= options.commits; index++) commit(index);
  const internal = join(root, 'internal.git');
  // `empty`: a repo just created through the Artifacts REST API, with no branch at all.
  if (options.empty) git('init', '--quiet', '--bare', '--initial-branch=main', internal);
  else {
    git('clone', '--quiet', '--bare', upstream, internal);
    git('-C', internal, 'update-ref', 'refs/heads/main', commits[0]!);
  }
  // Records every git command line and the auth header configuration it received.
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const argv = join(root, 'argv.log'),
    auth = join(root, 'auth.log');
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argv}'\nprintf '%s|%s\\n' "$GIT_CONFIG_KEY_0" "$GIT_CONFIG_VALUE_0" >> '${auth}'\nexec '${realGit}' "$@"\n`
  );
  chmodSync(join(bin, 'git'), 0o755);
  return {
    root,
    upstream,
    internal,
    commits,
    bin,
    internalHead: () => git('-C', internal, 'rev-parse', 'refs/heads/main'),
    /** Keeps every received push as its own pack; returns a reader of the packs added since. */
    recordPushes: () => {
      git('-C', internal, 'config', 'receive.unpackLimit', '1');
      git('-C', internal, 'config', 'receive.autogc', 'false');
      const dir = join(internal, 'objects', 'pack');
      const packs = () => readdirSync(dir).filter((name) => name.endsWith('.pack'));
      const existing = new Set(packs());
      return () =>
        packs()
          .filter((name) => !existing.has(name))
          .map((name) => statSync(join(dir, name)).size);
    },
    argv: () => readFileSync(argv, 'utf8'),
    auth: () => readFileSync(auth, 'utf8'),
    addCommit: (bytes: number) => commit(commits.length, bytes),
    /** Merges a side branch of `count` commits into main, as a pull request merge would. */
    addMerge: (count: number, bytes = options.fileBytes ?? 16) => {
      git('-C', upstream, 'checkout', '--quiet', '-b', `side-${commits.length}`, commits.at(-1)!);
      for (let index = 0; index < count; index++) {
        writeFileSync(join(upstream, `side-${commits.length}-${index}.bin`), randomBytes(bytes));
        git('-C', upstream, 'add', '.');
        git('-C', upstream, 'commit', '--quiet', '-m', `side ${index}`);
      }
      git('-C', upstream, 'checkout', '--quiet', 'main');
      git('-C', upstream, 'merge', '--quiet', '--no-ff', '-m', 'merge', `side-${commits.length}`);
      commits.push(git('-C', upstream, 'rev-parse', 'HEAD'));
    },
  };
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

interface Report {
  state: string;
  failure?: { reason: string };
  result?: {
    before?: string;
    upstream?: string;
    after?: string;
    pushes?: number;
    upToDate?: boolean;
    repaired?: boolean;
    done?: number;
    total?: number;
    refilled?: boolean;
    carried?: number;
  };
}
async function runSync(
  r: ReturnType<typeof repos>,
  limits: { bytes?: number; objects?: number } = {}
): Promise<Report> {
  const port = await freePort();
  const child = spawn(process.execPath, ['-e', SYNC_SUPERVISOR], {
    stdio: 'ignore',
    env: {
      PATH: r.bin + ':' + (process.env.PATH ?? ''),
      HOME: r.root,
      SAM_JOB_NONCE: 'nonce',
      SAM_SYNC_REMOTE: r.internal,
      SAM_SYNC_TOKEN: TOKEN,
      SAM_SYNC_UPSTREAM: r.upstream,
      SAM_SYNC_BRANCH: 'main',
      SAM_SYNC_MAX_PUSH_BYTES: String(limits.bytes ?? 48 * 1024 * 1024),
      SAM_SYNC_MAX_PUSH_OBJECTS: String(limits.objects ?? 40000),
      SAM_SYNC_TOOLS_READY: '1',
      SAM_SYNC_DIRECTORY: join(r.root, 'work'),
      SAM_SYNC_PORT: String(port),
    },
  });
  try {
    const deadline = Date.now() + 60000;
    for (;;) {
      try {
        const forbidden = await fetch(`http://127.0.0.1:${port}/status`);
        expect(forbidden.status).toBe(403);
        const response = await fetch(`http://127.0.0.1:${port}/status`, {
          headers: { Authorization: 'Bearer nonce' },
        });
        const report = (await response.json()) as Report;
        if (report.state !== 'running') return report;
      } catch (error) {
        if (error instanceof Error && error.name === 'AssertionError') throw error;
      }
      if (Date.now() > deadline) throw new Error('sync did not finish');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    child.kill();
  }
}

describe('the sync job', () => {
  it('fast-forwards the internal main in one push, with the token only in an environment header for the internal remote', async () => {
    const r = repos({ commits: 3 });
    const report = await runSync(r);
    expect(report).toEqual({
      state: 'completed',
      result: {
        before: r.commits[0],
        upstream: r.commits[3],
        after: r.commits[3],
        pushes: 1,
        done: 4,
        total: 4,
      },
    });
    expect(r.internalHead()).toBe(r.commits[3]);
    // No git command line carries the token; every git process got it as a header scoped
    // to the internal remote only (so it is never sent to GitHub).
    expect(r.argv()).not.toContain('f00d');
    expect(r.argv()).toMatch(
      /^-C .* push --quiet .*internal\.git [a-f0-9]{40}:refs\/heads\/main$/m
    );
    const headers = new Set(r.auth().trim().split('\n'));
    expect(headers).toEqual(
      new Set([`http.${r.internal}.extraHeader|Authorization: Bearer ${TOKEN}`])
    );
  });

  it('reports an up-to-date internal repo without fetching anything', async () => {
    const r = repos({ commits: 1 });
    git('-C', r.internal, 'update-ref', 'refs/heads/main', r.commits[1]!);
    expect(await runSync(r)).toEqual({
      state: 'completed',
      result: {
        before: r.commits[1],
        upstream: r.commits[1],
        after: r.commits[1],
        pushes: 0,
        upToDate: true,
      },
    });
    expect(r.argv()).not.toMatch(/^-C .* fetch /m);
  });

  /** Rewrites the internal main the way an agent's push token could: `extra` commits on `from`. */
  function rewriteInternal(r: ReturnType<typeof repos>, from: string, orphan = false): string {
    const work = join(r.root, 'rewrite');
    git('clone', '--quiet', r.internal, work);
    git('-C', work, 'config', 'user.email', 'test@example.com');
    git('-C', work, 'config', 'user.name', 'Test');
    if (orphan) git('-C', work, 'checkout', '--quiet', '--orphan', 'unrelated');
    else git('-C', work, 'checkout', '--quiet', from);
    writeFileSync(join(work, 'local-only'), 'x');
    git('-C', work, 'add', '.');
    git('-C', work, 'commit', '--quiet', '-m', 'internal only');
    git('-C', work, 'push', '--quiet', '--force', 'origin', 'HEAD:main');
    return git('-C', work, 'rev-parse', 'HEAD');
  }

  it('repairs an internal main rewritten off GitHub main, moving it back onto GitHub main', async () => {
    const r = repos({ commits: 2 });
    // The internal main gained a commit GitHub does not have, on top of an older GitHub commit.
    const rewritten = rewriteInternal(r, r.commits[0]!);
    const report = await runSync(r);
    expect(report.state).toBe('completed');
    expect(report.result).toMatchObject({ before: rewritten, after: r.commits[2], repaired: true });
    expect(r.internalHead()).toBe(r.commits[2]);
    // The repair overwrites the branch with a forced push of a GitHub commit, nothing else.
    expect(r.argv()).toMatch(
      new RegExp(` push --quiet \\S+ \\+${r.commits[2]}:refs/heads/main$`, 'm')
    );
  });

  it('repairs an internal main that runs ahead of GitHub main', async () => {
    const r = repos({ commits: 2 });
    git('-C', r.internal, 'update-ref', 'refs/heads/main', r.commits[2]!);
    rewriteInternal(r, r.commits[2]!);
    const report = await runSync(r);
    expect(report.state).toBe('completed');
    expect(report.result).toMatchObject({ after: r.commits[2], repaired: true, pushes: 1 });
    expect(r.internalHead()).toBe(r.commits[2]);
  });

  it('does not repair an ordinary fast-forward (control)', async () => {
    const r = repos({ commits: 2 });
    const report = await runSync(r);
    expect(report.state).toBe('completed');
    expect(report.result?.repaired).toBeUndefined();
    expect(r.argv()).not.toMatch(/ push --quiet \S+ \+/);
  });

  it("refills, in pushes from GitHub main's root, an internal main with no history in common", async () => {
    // GitHub's history was rewritten: nothing the internal main holds is an ancestor of it.
    const r = repos({ commits: 5, fileBytes: 100 * 1024 });
    const unrelated = rewriteInternal(r, '', true);
    const report = await runSync(r, { bytes: 250 * 1024 });
    expect(report.state).toBe('completed');
    expect(report.result).toMatchObject({
      before: unrelated,
      after: r.commits[5],
      refilled: true,
      done: 6,
      total: 6,
    });
    expect(report.result?.repaired).toBeUndefined();
    // Never one oversized push: several, only the first of them forced.
    expect(report.result!.pushes).toBeGreaterThanOrEqual(3);
    const pushes = r
      .argv()
      .split('\n')
      .filter((line) => / push /.test(line));
    expect(pushes.filter((line) => / push --quiet \S+ \+/.test(line))).toHaveLength(1);
    expect(cloneInternal(r)).toEqual({ shallow: 'false', commits: '6', head: r.commits[5] });
  });

  it('starts a refill from another internal branch still on GitHub main’s line', async () => {
    // An agent replaced main with unrelated history, but its own branch still points at a
    // GitHub commit: git push leaves out what that branch holds, so only the rest is sent.
    const r = repos({ commits: 5, fileBytes: 100 * 1024 });
    git('-C', r.internal, 'update-ref', 'refs/heads/main', r.commits[4]!);
    git('-C', r.internal, 'update-ref', 'refs/heads/agent/work', r.commits[4]!);
    rewriteInternal(r, '', true);
    const pushed = r.recordPushes();
    const report = await runSync(r, { bytes: 250 * 1024 });
    expect(report).toMatchObject({
      state: 'completed',
      result: { after: r.commits[5], refilled: true, pushes: 1, done: 6, total: 6 },
    });
    expect(pushed()).toHaveLength(1);
    expect(pushed()[0]).toBeLessThan(150 * 1024);
    expect(r.internalHead()).toBe(r.commits[5]);
  });

  it('resumes an interrupted refill as an ordinary fast-forward', async () => {
    const r = repos({ commits: 5, fileBytes: 100 * 1024 });
    rewriteInternal(r, '', true);
    const restore = refuseAfter(r, 1);
    const stopped = await runSync(r, { bytes: 250 * 1024 });
    expect(stopped).toMatchObject({ state: 'failed', result: { refilled: true, pushes: 1 } });
    restore();
    const resumed = await runSync(r, { bytes: 250 * 1024 });
    expect(resumed).toMatchObject({ state: 'completed', result: { after: r.commits[5], done: 6 } });
    expect(resumed.result?.refilled).toBeUndefined();
    expect(cloneInternal(r)).toEqual({ shallow: 'false', commits: '6', head: r.commits[5] });
  });

  it('leaves agent branches alone when it repairs main', async () => {
    const r = repos({ commits: 2 });
    rewriteInternal(r, r.commits[0]!);
    git('-C', r.internal, 'update-ref', 'refs/heads/agent/work', r.commits[1]!);
    expect((await runSync(r)).state).toBe('completed');
    expect(git('-C', r.internal, 'rev-parse', 'refs/heads/agent/work')).toBe(r.commits[1]);
    expect(r.internalHead()).toBe(r.commits[2]);
  });

  it('splits a gap larger than one push into several fast-forward pushes', async () => {
    // Five commits of ~200 KB each against a 450 KB per-push budget.
    const r = repos({ commits: 5, fileBytes: 200 * 1024 });
    const report = await runSync(r, { bytes: 450 * 1024 });
    expect(report.state).toBe('completed');
    expect(report.result?.after).toBe(r.commits[5]);
    expect(report.result?.pushes).toBeGreaterThanOrEqual(3);
    expect(r.internalHead()).toBe(r.commits[5]);
    const pushes = r
      .argv()
      .split('\n')
      .filter((line) => / push /.test(line));
    expect(pushes).toHaveLength(report.result!.pushes!);
  });

  it('splits by object count as well as size', async () => {
    const r = repos({ commits: 6 });
    // Each commit adds a commit, a tree and a blob: three objects.
    const report = await runSync(r, { objects: 7 });
    expect(report.state).toBe('completed');
    expect(report.result?.pushes).toBe(3);
    expect(r.internalHead()).toBe(r.commits[6]);
  });

  it('carries a commit larger than one push in batches, then pushes it with little more than its trees', async () => {
    const r = repos({ commits: 1, fileBytes: 16 });
    // One commit of six ~150 KB files against a 400 KB budget, as SAM's 81 MB screenshot
    // commit is against Artifacts' 64 MiB cap.
    for (let index = 0; index < 6; index++)
      writeFileSync(join(r.upstream, `shot-${index}.png`), randomBytes(150 * 1024));
    git('-C', r.upstream, 'add', '.');
    git('-C', r.upstream, 'commit', '--quiet', '-m', 'screenshots');
    const big = git('-C', r.upstream, 'rev-parse', 'HEAD');
    const pushed = r.recordPushes();
    const report = await runSync(r, { bytes: 400 * 1024 });
    expect(report.state).toBe('completed');
    expect(report.result).toMatchObject({ after: big, done: 3, total: 3 });
    expect(r.internalHead()).toBe(big);
    // Every push fitted, and the step's own push sent no file a second time: the packs add
    // up to the ~900 KB of files once, not twice.
    const sizes = pushed();
    expect(report.result!.carried).toBeGreaterThanOrEqual(3);
    for (const size of sizes) expect(size).toBeLessThanOrEqual(400 * 1024);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(1000 * 1024);
    // The temporary branch is gone.
    expect(git('-C', r.internal, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
    const pushes = r
      .argv()
      .split('\n')
      .filter((line) => / push /.test(line));
    expect(pushes.some((line) => line.endsWith(':refs/heads/sam-internal-fill'))).toBe(true);
    expect(pushes.some((line) => / :refs\/heads\/sam-internal-fill$/.test(line))).toBe(true);
    expect(cloneInternal(r)).toMatchObject({ shallow: 'false', head: big });
  });

  it('resumes carried batches from the batch the internal repo already holds', async () => {
    const r = repos({ commits: 1, fileBytes: 16 });
    for (let index = 0; index < 6; index++)
      writeFileSync(join(r.upstream, `shot-${index}.png`), randomBytes(150 * 1024));
    git('-C', r.upstream, 'add', '.');
    git('-C', r.upstream, 'commit', '--quiet', '-m', 'screenshots');
    const big = git('-C', r.upstream, 'rev-parse', 'HEAD');
    // The small commit and one batch go in; the second batch is refused (an interruption).
    const restore = refuseAfter(r, 2);
    const stopped = await runSync(r, { bytes: 400 * 1024 });
    expect(stopped).toMatchObject({ state: 'failed', result: { carried: 1 } });
    restore();
    const resumed = await runSync(r, { bytes: 400 * 1024 });
    expect(resumed).toMatchObject({ state: 'completed', result: { after: big } });
    // The batch the repo already held (the first one, accepted before the interruption)
    // was not sent again, and nothing replaced the branch a second time.
    const lines = r
      .argv()
      .split('\n')
      .filter((line) =>
        / push --quiet \S+ \+?[a-f0-9]{40}:refs\/heads\/sam-internal-fill$/.test(line)
      );
    const held = /\+([a-f0-9]{40}):refs/.exec(lines[0]!)![1]!;
    expect(lines.filter((line) => line.includes(held))).toHaveLength(1);
    expect(lines.filter((line) => / \+[a-f0-9]{40}:/.test(line))).toHaveLength(1);
    expect(resumed.result?.carried).toBeGreaterThanOrEqual(2);
    expect(r.internalHead()).toBe(big);
  });

  it('fails clearly, leaving the internal repo unchanged, when one file is larger than a push allows', async () => {
    const r = repos({ commits: 1, fileBytes: 16 });
    r.addCommit(600 * 1024);
    const report = await runSync(r, { bytes: 450 * 1024 });
    // The small first commit went through; the oversized file cannot be split.
    expect(report).toMatchObject({ state: 'failed', failure: { reason: 'commit-too-large' } });
    expect(report.result?.after).toBe(r.commits[1]);
    expect(r.internalHead()).toBe(r.commits[1]);
  });

  /** Refuses every push after the first `allowed`, as an interrupted job would stop. */
  function refuseAfter(r: ReturnType<typeof repos>, allowed: number) {
    const hook = join(r.internal, 'hooks', 'pre-receive');
    const counter = join(r.root, 'accepted');
    writeFileSync(counter, '0');
    writeFileSync(
      hook,
      `#!/bin/sh\nn=$(cat '${counter}')\n[ "$n" -ge ${allowed} ] && exit 1\necho $((n + 1)) > '${counter}'\n`
    );
    chmodSync(hook, 0o755);
    return () => rmSync(hook);
  }
  /** A full clone of the internal repo: its history, and whether git sees it as shallow. */
  function cloneInternal(r: ReturnType<typeof repos>) {
    const work = join(r.root, `clone-${randomBytes(4).toString('hex')}`);
    git('clone', '--quiet', '--no-local', r.internal, work);
    return {
      shallow: git('-C', work, 'rev-parse', '--is-shallow-repository'),
      commits: git('-C', work, 'rev-list', '--count', 'HEAD'),
      head: git('-C', work, 'rev-parse', 'HEAD'),
    };
  }

  it('fills an empty internal repo with the full history of GitHub main, in pushes within the limits', async () => {
    const r = repos({ commits: 6, fileBytes: 100 * 1024, empty: true });
    r.addMerge(2, 100 * 1024);
    r.addCommit(100 * 1024);
    // About 900 KB in all against a 250 KB per-push budget; the merge brings two side commits.
    const pushed = r.recordPushes();
    const report = await runSync(r, { bytes: 250 * 1024 });
    expect(pushed()).toHaveLength(report.result!.pushes!);
    for (const size of pushed()) expect(size).toBeLessThanOrEqual(250 * 1024);
    expect(report.state).toBe('completed');
    expect(report.result).toMatchObject({ after: r.commits.at(-1), done: 9, total: 9 });
    expect(report.result?.before).toBeUndefined();
    expect(report.result?.pushes).toBeGreaterThanOrEqual(4);
    // Every push stayed within the budget and moved main forward along GitHub's line.
    const clone = cloneInternal(r);
    expect(clone).toEqual({
      shallow: 'false',
      commits: git('-C', r.upstream, 'rev-list', '--count', 'main'),
      head: r.commits.at(-1),
    });
    expect(r.argv()).not.toMatch(/ push --quiet \S+ \+/);
  });

  it('fills an empty repo by object count as well as size', async () => {
    const r = repos({ commits: 5, empty: true });
    const report = await runSync(r, { objects: 7 });
    expect(report).toMatchObject({ state: 'completed', result: { done: 6, total: 6, pushes: 3 } });
    expect(r.internalHead()).toBe(r.commits[5]);
  });

  it('resumes an interrupted fill from the internal branch, without downloading it', async () => {
    const r = repos({ commits: 6, fileBytes: 100 * 1024, empty: true });
    const restore = refuseAfter(r, 2);
    const stopped = await runSync(r, { bytes: 250 * 1024 });
    expect(stopped).toMatchObject({ state: 'failed', failure: { reason: 'push-rejected' } });
    const reached = stopped.result!.after!;
    expect(r.internalHead()).toBe(reached);
    expect(stopped.result).toMatchObject({ pushes: 2, total: 7 });
    expect(stopped.result!.done).toBeLessThan(7);
    restore();
    const resumed = await runSync(r, { bytes: 250 * 1024 });
    expect(resumed.state).toBe('completed');
    // The second job starts where the first stopped and only pushes what is left.
    expect(resumed.result).toMatchObject({
      before: reached,
      after: r.commits[6],
      total: 7,
      done: 7,
    });
    expect(resumed.result!.pushes).toBeLessThan(3 + 1);
    expect(r.argv()).not.toMatch(new RegExp(`fetch --quiet --no-tags ${r.internal}`));
    expect(cloneInternal(r)).toMatchObject({ shallow: 'false', commits: '7' });
  });
});
