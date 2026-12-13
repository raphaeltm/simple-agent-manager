import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  collectBinaryChanges,
  findLargeBinaryViolations,
  globToRegExp,
  type LargeBinaryPolicy,
  main,
  parsePolicy,
} from './check-large-binaries';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const committedPolicy = JSON.parse(
  readFileSync(join(repoRoot, 'scripts/quality/large-binaries.json'), 'utf8')
);

const KIB = 1024;

/** PNG-shaped bytes: a NUL in the first bytes makes git classify the file as binary. */
function binary(bytes: number, seed = 1): Buffer {
  const buffer = Buffer.alloc(bytes);
  buffer.write('\x89PNG\r\n\x1a\n\0', 0, 'binary');
  for (let i = 16; i < bytes; i++) buffer[i] = (i * 31 + seed * 17) % 251;
  return buffer;
}

let repo: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

function write(path: string, contents: Buffer | string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), contents);
}

function commit(message: string): void {
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'sam-large-binaries-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(repo, 'scripts/quality'), { recursive: true });
  writeFileSync(join(repo, 'scripts/quality/large-binaries.json'), JSON.stringify(committedPolicy));
  write('README.md', '# fixture\n');
  write('apps/www/public/images/features/existing.webp', binary(700 * KIB));
  write('apps/www/public/images/blog/post/shot.png', binary(300 * KIB));
  commit('base');
  git('checkout', '-q', '-b', 'pr');
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function runCheck(): { status: number; stderr: string; stdout: string } {
  const errors: string[] = [];
  const logs: string[] = [];
  const error = vi
    .spyOn(console, 'error')
    .mockImplementation((line: string) => void errors.push(line));
  const log = vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
  try {
    const status = main(['--base', 'main', '--head', 'HEAD'], repo);
    return { status, stderr: errors.join('\n'), stdout: logs.join('\n') };
  } finally {
    error.mockRestore();
    log.mockRestore();
  }
}

describe('check-large-binaries (real git repository)', () => {
  it('fails the incident shape: a PR committing Playwright evidence screenshots', () => {
    // The incident: tasks committed full-page screenshots to tasks/evidence (226 MB by
    // 2026-12-13), including small ones well under any size threshold.
    write(
      'tasks/evidence/2026-10-24-ideas-list/ideas-list-stress-desktop-1280x800.png',
      binary(2900 * KIB)
    );
    write('tasks/evidence/2026-10-24-ideas-list/ideas-list-phone-375x667.png', binary(90 * KIB, 2));
    write('.pr-evidence/2889/admin-logs-mobile.png', binary(400 * KIB, 3));
    write('tasks/evidence/2026-10-24-ideas-list/README.md', '# evidence\n');
    commit('evidence');

    const result = runCheck();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ideas-list-stress-desktop-1280x800.png');
    expect(result.stderr).toContain('ideas-list-phone-375x667.png');
    expect(result.stderr).toContain('.pr-evidence/2889/admin-logs-mobile.png');
    expect(result.stderr).toContain('SAM project Library');
    expect(result.stderr).not.toContain('README.md');
  });

  it('fails a large website image added outside the evidence paths', () => {
    write('apps/www/public/images/features/sam-new-feature.png', binary(1200 * KIB));
    commit('feature shot');

    const result = runCheck();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('apps/www/public/images/features/sam-new-feature.png');
    expect(result.stderr).toContain('recompress or resize');
  });

  it('fails a binary grown past the threshold in place', () => {
    write('apps/www/public/images/blog/post/shot.png', binary(900 * KIB, 4));
    commit('grow');

    const result = runCheck();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('grown from 300 KiB');
  });

  it('passes the controls: compressed images, text, renames, shrinks, deletions and allowlisted assets', () => {
    write('apps/www/public/images/blog/new-post/ui-dark.webp', binary(180 * KIB, 5));
    write('apps/api/tests/fixtures/large-sample.bin', binary(3000 * KIB, 6));
    write('assets/fonts/chillax/fonts/Chillax-Next.ttf', binary(900 * KIB, 7));
    write('apps/api/src/generated/huge.ts', `export const data = '${'x'.repeat(900 * KIB)}';\n`);
    renameSync(
      join(repo, 'apps/www/public/images/features/existing.webp'),
      join(repo, 'apps/www/public/images/features/renamed.webp')
    );
    write('apps/www/public/images/blog/post/shot.png', binary(120 * KIB, 8));
    commit('controls');

    const result = runCheck();

    expect(result.stdout).toContain('no large or evidence binaries added');
    expect(result.stdout).toContain('examined 5 added or changed binary file(s)');
    expect(result.status).toBe(0);
  });

  it('only examines the PR side of the merge base', () => {
    git('checkout', '-q', 'main');
    write('apps/www/public/images/features/on-main.png', binary(1500 * KIB, 9));
    commit('main moved on');
    git('checkout', '-q', 'pr');
    write('notes.md', 'pr change\n');
    commit('pr');

    const result = runCheck();

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('examined 0 added or changed binary file(s)');
  });

  it('honours SAM_LARGE_BINARY_MAX_BYTES and fails closed on an unusable value', () => {
    write('apps/www/public/images/blog/new-post/ui-dark.webp', binary(180 * KIB, 5));
    commit('image');

    vi.stubEnv('SAM_LARGE_BINARY_MAX_BYTES', String(100 * KIB));
    expect(runCheck().status).toBe(1);

    vi.stubEnv('SAM_LARGE_BINARY_MAX_BYTES', 'not-a-number');
    expect(() => runCheck()).toThrow(/maxBytes must be a positive integer/);
  });
});

describe('check-large-binaries (moves and unusual paths)', () => {
  it('fails a large binary whose name contains a tab', () => {
    write('apps/www/public/images/tab\tname.png', binary(900 * KIB, 10));
    commit('tab');

    const result = runCheck();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('tab\tname.png');
  });

  it('fails an existing binary moved into an evidence path', () => {
    mkdirSync(join(repo, 'tasks/evidence/x'), { recursive: true });
    git('mv', 'apps/www/public/images/blog/post/shot.png', 'tasks/evidence/x/shot.png');
    commit('move into evidence');

    const result = runCheck();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('tasks/evidence/x/shot.png');
  });

  it('fails a large allowlisted binary moved out of its allowed path', () => {
    git('checkout', '-q', 'main');
    write('assets/fonts/big.ttf', binary(900 * KIB, 11));
    commit('font on main');
    git('checkout', '-q', '-B', 'pr');
    mkdirSync(join(repo, 'apps/api/src'), { recursive: true });
    git('mv', 'assets/fonts/big.ttf', 'apps/api/src/big.ttf');
    commit('move out of allowlist');

    const result = runCheck();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('apps/api/src/big.ttf');
  });

  it('passes deleting binaries, including evidence', () => {
    git('rm', '-q', 'apps/www/public/images/features/existing.webp');
    commit('delete');

    const result = runCheck();

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('examined 0 added or changed binary file(s)');
  });
});

describe('collectBinaryChanges', () => {
  it('reports the rename source size so a moved file is not growth', () => {
    renameSync(
      join(repo, 'apps/www/public/images/features/existing.webp'),
      join(repo, 'apps/www/public/images/features/renamed.webp')
    );
    commit('rename');

    expect(collectBinaryChanges(repo, 'main', 'HEAD')).toEqual([
      {
        path: 'apps/www/public/images/features/renamed.webp',
        oldPath: 'apps/www/public/images/features/existing.webp',
        newBytes: 700 * KIB,
        oldBytes: 700 * KIB,
      },
    ]);
  });
});

describe('policy', () => {
  const policy: LargeBinaryPolicy = parsePolicy(committedPolicy, {});

  it('keeps every legitimate binary in the current tree within policy', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
      .split('\0')
      .filter((path) =>
        /\.(png|jpe?g|webp|gif|avif|ico|ttf|otf|eot|woff2?|pdf|mp4|webm)$/i.test(path)
      );
    const sizes = tracked.map((path) => ({
      path,
      oldPath: null,
      newBytes: readFileSync(join(repoRoot, path)).length,
      oldBytes: null,
    }));
    expect(findLargeBinaryViolations(sizes, policy)).toEqual([]);
  });

  it('never lets an allowlist glob reopen an evidence path', () => {
    expect(
      findLargeBinaryViolations(
        [{ path: 'tasks/fixtures/sample.png', oldPath: null, newBytes: 10, oldBytes: null }],
        policy
      )
    ).toEqual([
      expect.objectContaining({ path: 'tasks/fixtures/sample.png', reason: 'evidence-path' }),
    ]);
  });

  it('matches globs by segment', () => {
    expect(globToRegExp('**/evidence/**').test('experiments/tunnel/evidence/a.png')).toBe(true);
    expect(globToRegExp('**/evidence/**').test('apps/evidence-viewer/a.png')).toBe(false);
    expect(globToRegExp('tasks/**').test('tasks/evidence/x/y.png')).toBe(true);
    expect(globToRegExp('assets/fonts/**').test('assets/fontsx/a.ttf')).toBe(false);
  });
});
