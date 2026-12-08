import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { namedStep, namedStepRun, parsedWorkflow } from './workflow-test-helpers.js';

/**
 * Runs the real "Find the release commit" step of release.yml against a real git repository,
 * with `gh` replaced by a stub that answers only the two calls the step is allowed to make.
 *
 * History on main, oldest first: A (old release), B, C, D (tip). `side` is a commit that exists
 * locally but is not on main.
 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sam-release-source-'));
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  for (const dir of [repo, home, bin]) mkdirSync(dir);
  const identity = {
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.test',
  };
  const env = { ...process.env, ...identity, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (args: string[], cwd = repo) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const commit = (label: string) => {
    writeFileSync(join(repo, 'README.md'), `${label}\n`);
    git(['add', '.']);
    git(['commit', '-m', label]);
    return git(['rev-parse', 'HEAD']);
  };

  git(['init', '--bare', '--initial-branch=main', origin], root);
  git(['init', '--initial-branch=main', repo], root);
  git(['remote', 'add', 'origin', origin]);
  const a = commit('a');
  const b = commit('b');
  git(['checkout', '-q', '-b', 'side']);
  const side = commit('side');
  git(['checkout', '-q', 'main']);
  const c = commit('c');
  const d = commit('d');
  git(['push', '-q', 'origin', 'main']);
  // A runner checks out the dispatched ref; origin/main must come from the step's own fetch.
  git(['update-ref', '-d', 'refs/remotes/origin/main']);

  const ghLog = join(root, 'gh.log');
  writeFileSync(
    join(bin, 'gh'),
    [
      '#!/usr/bin/env bash',
      'set -eu',
      `printf '%s\\n' "$*" >> "$STUB_GH_LOG"`,
      'if [ "${1:-}" = "api" ]; then',
      '  [ "${STUB_API_FAILS:-}" = "1" ] && { echo "HTTP 502" >&2; exit 1; }',
      `  printf '%s' "$STUB_HEAD_SHAS"`,
      '  exit 0',
      'fi',
      'if [ "${1:-}" = "release" ] && [ "${2:-}" = "list" ]; then',
      `  printf '%s' "$STUB_PREVIOUS_TAG"`,
      '  exit 0',
      'fi',
      'echo "unexpected gh invocation: $*" >&2',
      'exit 64',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'gh'), 0o755);

  const script = namedStepRun(parsedWorkflow('release.yml'), 'Find the release commit');
  function run(options: {
    green: string[];
    previousTag?: string;
    ref?: string;
    dryRun?: string;
    lookback?: string;
    apiFails?: boolean;
  }) {
    const outputFile = join(root, `output-${Math.random().toString(36).slice(2)}`);
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        GITHUB_OUTPUT: outputFile,
        GITHUB_REF: options.ref ?? 'refs/heads/main',
        GH_TOKEN: 'fixture-token',
        GH_REPOSITORY: 'raphaeltm/simple-agent-manager',
        DRY_RUN: options.dryRun ?? '',
        RELEASE_CI_RUN_LOOKBACK: options.lookback ?? '30',
        STUB_GH_LOG: ghLog,
        STUB_HEAD_SHAS: options.green.join('\n'),
        STUB_PREVIOUS_TAG: options.previousTag ?? '',
        STUB_API_FAILS: options.apiFails ? '1' : '',
      },
    });
    const outputs = existsSync(outputFile) ? readFileSync(outputFile, 'utf8') : '';
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      outputs,
      sha: /^sha=(.*)$/m.exec(outputs)?.[1],
      skip: /^skip=(.*)$/m.exec(outputs)?.[1],
    };
  }
  return {
    run,
    git,
    commits: { a, b, c, d, side },
    ghCalls: () => (existsSync(ghLog) ? readFileSync(ghLog, 'utf8') : ''),
  };
}

describe('release.yml release commit', () => {
  it('releases the green main commit closest to the tip, whatever order the API lists runs in', () => {
    const f = fixture();
    const { b, c, d } = f.commits;
    for (const green of [
      [b, c],
      [c, b],
    ]) {
      const run = f.run({ green });
      expect(run.status, run.stderr).toBe(0);
      expect(run.sha).toBe(c);
      expect(run.skip).toBe('false');
    }
    // The tip itself is released once its own CI run is green.
    expect(f.run({ green: [b, d, c] }).sha).toBe(d);
    // The source is main's own successful CI runs, not production deployments.
    const calls = f.ghCalls();
    expect(calls).toContain(
      'repos/raphaeltm/simple-agent-manager/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=30'
    );
    expect(calls).not.toContain('deployments');
  });

  it('ignores a green run for a commit that is not on main, is unknown, or is not a commit id', () => {
    const f = fixture();
    const { b, side } = f.commits;
    const unknown = 'f'.repeat(40);
    const run = f.run({ green: [side, unknown, 'main', '$(touch pwned)', b] });
    expect(run.status, run.stderr).toBe(0);
    expect(run.sha).toBe(b);
    // Only side-branch, unknown or malformed candidates: nothing to release.
    const none = f.run({ green: [side, unknown, 'HEAD'] });
    expect(none.status).toBe(0);
    expect(none.skip).toBe('true');
    expect(none.sha).toBeUndefined();
    expect(none.stdout).toContain('No main commit with a successful CI run found');
  });

  it('skips when no main CI run has succeeded', () => {
    const run = fixture().run({ green: [] });
    expect(run.status).toBe(0);
    expect(run.skip).toBe('true');
    expect(run.sha).toBeUndefined();
  });

  it('skips when the last release already covers the newest green commit', () => {
    const f = fixture();
    const { b, c } = f.commits;
    f.git(['tag', '-a', 'v2026.12.07', c, '-m', 'release']);
    const run = f.run({ green: [b, c], previousTag: 'v2026.12.07' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.skip).toBe('true');
    expect(run.sha).toBeUndefined();
    expect(run.stdout).toContain('Release v2026.12.07 already covers');
  });

  it('releases forward from an older release', () => {
    const f = fixture();
    const { a, b, c } = f.commits;
    f.git(['tag', '-a', 'v2026.11.24', a, '-m', 'release']);
    const run = f.run({ green: [b, c], previousTag: 'v2026.11.24' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.sha).toBe(c);
    expect(run.skip).toBe('false');
  });

  it('never releases a commit that does not contain the last release', () => {
    const f = fixture();
    const { b, c, d, side } = f.commits;
    // Last release is ahead of the newest green commit.
    f.git(['tag', '-a', 'v2026.12.07', d, '-m', 'release']);
    const behind = f.run({ green: [b, c], previousTag: 'v2026.12.07' });
    expect(behind.status, behind.stderr).toBe(0);
    expect(behind.skip).toBe('true');
    expect(behind.sha).toBeUndefined();
    expect(behind.stdout).toContain('::warning::');
    // Last release is on a line main does not contain.
    f.git(['tag', '-a', 'v2026.12.06', side, '-m', 'release']);
    const diverged = f.run({ green: [b, c], previousTag: 'v2026.12.06' });
    expect(diverged.skip).toBe('true');
    expect(diverged.sha).toBeUndefined();
  });

  it('releases when the last release tag is not known locally', () => {
    const f = fixture();
    const run = f.run({ green: [f.commits.c], previousTag: 'v2020.01.01' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.sha).toBe(f.commits.c);
  });

  it('refuses to create a release from another ref, and allows a dry run there', () => {
    const f = fixture();
    const refused = f.run({ green: [f.commits.c], ref: 'refs/heads/sam/some-branch' });
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain('Releases are created from main only');
    expect(refused.outputs).toBe('');
    const dry = f.run({ green: [f.commits.c], ref: 'refs/heads/sam/some-branch', dryRun: 'true' });
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.sha).toBe(f.commits.c);
  });

  it('fails instead of skipping when the CI runs cannot be read', () => {
    const run = fixture().run({ green: [], apiFails: true });
    expect(run.status).not.toBe(0);
    expect(run.outputs).toBe('');
  });

  it.each(['0', '101', 'abc', '1.5', '-1'])('rejects a lookback of %s', (lookback) => {
    const f = fixture();
    const run = f.run({ green: [f.commits.c], lookback });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('RELEASE_CI_RUN_LOOKBACK must be a whole number from 1 to 100');
    expect(f.ghCalls()).toBe('');
  });
});

describe('release.yml dry run', () => {
  const release = parsedWorkflow('release.yml');

  it('creates nothing on a dry run and does not start the artifact or latest jobs', () => {
    const create = namedStep(release, 'Create tag and release');
    const report = namedStep(release, 'Report dry run');
    expect(create.if).toContain('inputs.dry_run != true');
    expect(report.if).toContain('inputs.dry_run == true');
    expect(report.run).not.toMatch(/git (tag|push)|gh release/);
    // Downstream jobs run only when the create step reports a created release.
    const jobs = release.jobs as Record<string, { if?: string; outputs?: Record<string, string> }>;
    expect(jobs.release.outputs?.created).toBe('${{ steps.create.outputs.created }}');
    expect(jobs['installer-artifacts'].if).toBe("needs.release.outputs.created == 'true'");
    expect(jobs['mark-latest'].if).toContain("needs.release.outputs.created == 'true'");
  });

  it('reads workflow runs and writes tags, and no longer reads deployments', () => {
    const jobs = release.jobs as Record<string, { permissions?: Record<string, string> }>;
    expect(jobs.release.permissions).toEqual({ contents: 'write', actions: 'read' });
  });
});
