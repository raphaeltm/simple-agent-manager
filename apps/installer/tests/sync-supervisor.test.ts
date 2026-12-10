// The internal repo sync job's container program (sync-supervisor.ts), run for real with
// node and git against local repositories standing in for GitHub and the internal repo.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
function repos(options: { commits: number; fileBytes?: number }) {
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
  git('clone', '--quiet', '--bare', upstream, internal);
  git('-C', internal, 'update-ref', 'refs/heads/main', commits[0]!);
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
    argv: () => readFileSync(argv, 'utf8'),
    auth: () => readFileSync(auth, 'utf8'),
    addCommit: (bytes: number) => commit(commits.length, bytes),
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
      result: { before: r.commits[0], upstream: r.commits[3], after: r.commits[3], pushes: 1 },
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

  it('refuses to move an internal main that is not an ancestor of GitHub main', async () => {
    const r = repos({ commits: 2 });
    // The internal repo gained a commit GitHub does not have.
    const work = join(r.root, 'diverged');
    git('clone', '--quiet', r.internal, work);
    git('-C', work, 'config', 'user.email', 'test@example.com');
    git('-C', work, 'config', 'user.name', 'Test');
    writeFileSync(join(work, 'local-only'), 'x');
    git('-C', work, 'add', '.');
    git('-C', work, 'commit', '--quiet', '-m', 'internal only');
    git('-C', work, 'push', '--quiet', 'origin', 'HEAD:main');
    const diverged = git('-C', work, 'rev-parse', 'HEAD');
    const report = await runSync(r);
    expect(report.state).toBe('failed');
    expect(report.failure).toEqual({ reason: 'not-fast-forward' });
    expect(r.internalHead()).toBe(diverged);
    expect(r.argv()).not.toMatch(/^-C .* push /m);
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

  it('fails clearly, leaving the internal repo unchanged, when one commit is larger than a push allows', async () => {
    const r = repos({ commits: 1, fileBytes: 16 });
    r.addCommit(600 * 1024);
    const report = await runSync(r, { bytes: 450 * 1024 });
    // The small first commit went through; the oversized one cannot be split.
    expect(report).toMatchObject({ state: 'failed', failure: { reason: 'commit-too-large' } });
    expect(report.result?.after).toBe(r.commits[1]);
    expect(r.internalHead()).toBe(r.commits[1]);
  });
});
