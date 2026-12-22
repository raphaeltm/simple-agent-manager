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

import { namedStepRun, parsedWorkflow, workflowSource } from './workflow-test-helpers.js';

/**
 * Runs the real steps of edge.yml and cut-version.yml against a real git repository whose
 * `origin` is a bare repository, so pushes meet git's own fast-forward and tag rules. `gh` is a
 * stub that answers only the calls the steps are allowed to make, and logs them.
 *
 * Main, oldest first: A, B, C, D (tip). `side` exists in origin but is not on main.
 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sam-release-channels-'));
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  for (const dir of [repo, home, bin]) mkdirSync(dir);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.test',
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (args: string[], cwd = repo) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const commit = (label: string) => {
    writeFileSync(join(repo, 'README.md'), `${label}\n`);
    git(['add', '.']);
    git(['commit', '-qm', label]);
    return git(['rev-parse', 'HEAD']);
  };
  git(['init', '-q', '--bare', '--initial-branch=main', origin], root);
  git(['init', '-q', '--initial-branch=main', repo], root);
  git(['remote', 'add', 'origin', origin]);
  const a = commit('a');
  const b = commit('b');
  git(['checkout', '-q', '-b', 'side']);
  const side = commit('side');
  git(['push', '-q', 'origin', 'side']);
  git(['checkout', '-q', 'main']);
  const c = commit('c');
  const d = commit('d');
  git(['push', '-q', 'origin', 'main']);
  git(['update-ref', '-d', 'refs/remotes/origin/main']);

  const ghLog = join(root, 'gh.log');
  writeFileSync(
    join(bin, 'gh'),
    [
      '#!/usr/bin/env bash',
      'set -eu',
      'printf "%s\\n" "$*" >> "$STUB_GH_LOG"',
      'case "$*" in',
      '  "api repos/"*"/runs?branch=main&event=push&status=success"*)',
      '    printf "%s" "$STUB_GREEN"; exit 0 ;;',
      '  "api repos/"*"/runs?head_sha="*)',
      '    sha=$(printf "%s" "$*" | sed -E "s/.*head_sha=([0-9a-f]+).*/\\1/")',
      '    if printf "%s\\n" "$STUB_GREEN" | grep -qx "$sha"; then echo 1; else echo 0; fi; exit 0 ;;',
      '  "api --method POST repos/"*"/releases/generate-notes"*)',
      '    echo "notes"; exit 0 ;;',
      '  "release view "*)',
      '    tag=$3; printf "%s\\n" "${STUB_RELEASED:-}" | grep -qx "$tag" && exit 0; exit 1 ;;',
      '  "release create "*) exit 0 ;;',
      'esac',
      'echo "unexpected gh invocation: $*" >&2',
      'exit 64',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'gh'), 0o755);

  function run(
    script: string,
    options: { env?: Record<string, string>; green?: string[]; released?: string[] } = {}
  ) {
    const outputFile = join(root, `output-${Math.random().toString(36).slice(2)}`);
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: join(root, 'summary.md'),
        GITHUB_REF: 'refs/heads/main',
        GH_TOKEN: 'fixture-token',
        GH_REPOSITORY: 'raphaeltm/simple-agent-manager',
        GH_SERVER_URL: 'https://github.com',
        STUB_GH_LOG: ghLog,
        STUB_GREEN: (options.green ?? []).join('\n'),
        STUB_RELEASED: (options.released ?? []).join('\n'),
        ...options.env,
      },
    });
    const outputs = existsSync(outputFile) ? readFileSync(outputFile, 'utf8') : '';
    const output = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(outputs)?.[1];
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, output };
  }
  const remote = (ref: string) => {
    const line = git(['ls-remote', origin, ref]);
    return line ? line.split(/\s+/)[0] : undefined;
  };
  return {
    run,
    git,
    remote,
    origin,
    commits: { a, b, c, d, side },
    ghCalls: () => (existsSync(ghLog) ? readFileSync(ghLog, 'utf8') : ''),
  };
}

describe('Advance Edge (edge.yml)', () => {
  const script = namedStepRun(parsedWorkflow('edge.yml'), 'Advance edge');
  const advance = (
    f: ReturnType<typeof fixture>,
    green: string[],
    env: Record<string, string> = {}
  ) => f.run(script, { green, env: { EDGE_CI_RUN_LOOKBACK: '30', TRIGGER_SHA: '', ...env } });

  it('runs only after a successful CI push run on the canonical repository, one at a time', () => {
    const workflow = workflowSource('edge.yml');
    expect(workflow).toMatch(
      /workflow_run:\n\s+workflows: \[CI\]\n\s+types: \[completed\]\n\s+branches: \[main\]/
    );
    expect(workflow).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(workflow).toContain("github.event.workflow_run.event == 'push'");
    expect(workflow).toContain(
      'github.event.workflow_run.head_repository.full_name == github.repository'
    );
    expect(workflow).toContain('cancel-in-progress: false');
    // The one write: a plain push, which git refuses unless it fast-forwards the ref.
    const pushes = script.split('\n').filter((line) => /^\s*git push/.test(line));
    expect(pushes).toEqual(['git push --quiet origin "${EDGE_SHA}:refs/heads/edge"']);
  });

  it('creates edge at the green commit closest to main, ignoring commits off main', () => {
    const f = fixture();
    const result = advance(f, [f.commits.b, f.commits.side, f.commits.c]);
    expect(result.status, result.stderr).toBe(0);
    expect(f.remote('refs/heads/edge')).toBe(f.commits.c);
  });

  it('fast-forwards, and a re-run or a late older run changes nothing', () => {
    const f = fixture();
    advance(f, [f.commits.b]);
    expect(f.remote('refs/heads/edge')).toBe(f.commits.b);
    const forward = advance(f, [f.commits.b], { TRIGGER_SHA: f.commits.d });
    expect(forward.status, forward.stderr).toBe(0);
    expect(f.remote('refs/heads/edge')).toBe(f.commits.d);
    expect(advance(f, [f.commits.d]).stdout).toContain('already at');
    // An older CI run finishing late: edge never moves back.
    const late = advance(f, [f.commits.b], { TRIGGER_SHA: f.commits.b });
    expect(late.status).toBe(0);
    expect(late.stdout).toContain('already contains');
    expect(f.remote('refs/heads/edge')).toBe(f.commits.d);
  });

  it('refuses to move an edge that is not an ancestor of main', () => {
    const f = fixture();
    f.git(['push', '-q', 'origin', `${f.commits.side}:refs/heads/edge`]);
    const result = advance(f, [f.commits.d]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('cannot be fast-forwarded');
    expect(f.remote('refs/heads/edge')).toBe(f.commits.side);
  });

  it('leaves edge alone when no green commit is found, and refuses other refs and bad lookbacks', () => {
    const f = fixture();
    expect(advance(f, []).stdout).toContain('Edge is unchanged');
    expect(f.remote('refs/heads/edge')).toBeUndefined();
    expect(advance(f, [f.commits.d], { GITHUB_REF: 'refs/heads/feature' }).status).toBe(1);
    expect(advance(f, [f.commits.d], { EDGE_CI_RUN_LOOKBACK: '0' }).status).toBe(1);
    expect(f.remote('refs/heads/edge')).toBeUndefined();
  });
});

describe('Cut Version (cut-version.yml)', () => {
  const workflow = parsedWorkflow('cut-version.yml');
  const resolveScript = namedStepRun(workflow, 'Resolve the version');
  const createScript = namedStepRun(workflow, 'Create tag and release');
  const resolve = (
    f: ReturnType<typeof fixture>,
    version: string,
    options: {
      commit?: string;
      green?: string[];
      released?: string[];
      env?: Record<string, string>;
    } = {}
  ) =>
    f.run(resolveScript, {
      green: options.green,
      released: options.released,
      env: {
        VERSION_INPUT: version,
        COMMIT_INPUT: options.commit ?? '',
        DRY_RUN: '',
        ...options.env,
      },
    });
  const create = (f: ReturnType<typeof fixture>, resolved: ReturnType<typeof resolve>) =>
    f.run(createScript, {
      env: {
        TAG: resolved.output('tag')!,
        SHA: resolved.output('sha')!,
        TAG_EXISTS: resolved.output('tag_exists')!,
        PREVIOUS_TAG: resolved.output('previous_tag') ?? '',
        RELEASE_NOTES_MAX_BYTES: '120000',
      },
    });
  /** Daily tags on origin: B at v2026.12.20, C at v2026.12.21.2 (the newest), A at v2026.12.21. */
  const withDailies = () => {
    const f = fixture();
    for (const [tag, sha] of [
      ['v2026.12.20', f.commits.b],
      ['v2026.12.21', f.commits.a],
      ['v2026.12.21.2', f.commits.c],
      ['v2026.12.21.10-rc', f.commits.d],
    ] as const) {
      f.git(['tag', tag, sha]);
      f.git(['push', '-q', 'origin', `refs/tags/${tag}`]);
      f.git(['tag', '-d', tag]);
    }
    return f;
  };

  it('defaults to the newest Daily release and creates the tag and a release that is not latest', () => {
    const f = withDailies();
    const resolved = resolve(f, 'v1.0.0');
    expect(resolved.status, resolved.stderr).toBe(0);
    expect(resolved.output('sha')).toBe(f.commits.c);
    expect(resolved.output('tag')).toBe('v1.0.0');
    const created = create(f, resolved);
    expect(created.status, created.stderr).toBe(0);
    expect(f.git(['ls-remote', f.origin, 'refs/tags/v1.0.0^{}']).split(/\s+/)[0]).toBe(f.commits.c);
    const release = f
      .ghCalls()
      .split('\n')
      .find((line) => line.startsWith('release create'))!;
    expect(release).toContain('--latest=false');
    expect(release).toContain(`--target ${f.commits.c}`);
    expect(release).toContain('--verify-tag');
  });

  it('refuses versions that are not MAJOR.MINOR.PATCH or could read as a Daily tag', () => {
    const f = withDailies();
    for (const bad of [
      '2026.12.22',
      'v2026.12.22',
      '1.2',
      '01.2.3',
      '1.2.3-rc.1',
      'v1000.0.0',
      '1.2.3.4',
      '',
    ])
      expect(resolve(f, bad).status, bad).toBe(1);
    expect(resolve(f, '999.999.999').status).toBe(0);
  });

  it('takes a named commit only when it is on main with a green CI run', () => {
    const f = withDailies();
    expect(resolve(f, '1.0.0', { commit: f.commits.side, green: [f.commits.side] }).status).toBe(1);
    expect(resolve(f, '1.0.0', { commit: f.commits.d }).status).toBe(1);
    expect(
      resolve(f, '1.0.0', { commit: f.commits.d.slice(0, 12), green: [f.commits.d] }).status
    ).toBe(1);
    const named = resolve(f, '1.0.0', { commit: f.commits.d, green: [f.commits.d] });
    expect(named.status, named.stderr).toBe(0);
    expect(named.output('sha')).toBe(f.commits.d);
  });

  it('only moves forward: higher than every version, containing the previous one', () => {
    const f = withDailies();
    const first = resolve(f, '1.2.0', { commit: f.commits.c, green: [f.commits.c] });
    expect(create(f, first).status).toBe(0);
    expect(resolve(f, '1.1.9', { commit: f.commits.d, green: [f.commits.d] }).status).toBe(1);
    // Higher number, but an older commit that does not contain v1.2.0.
    const back = resolve(f, '1.3.0', { commit: f.commits.b, green: [f.commits.b] });
    expect(back.status).toBe(1);
    expect(back.stdout).toContain('versions only move forward');
    const next = resolve(f, '1.10.0', { commit: f.commits.d, green: [f.commits.d] });
    expect(next.status, next.stderr).toBe(0);
    expect(next.output('previous_tag')).toBe('v1.2.0');
  });

  it('is safe to re-run: same tag and commit resumes or skips, another commit is refused', () => {
    const f = withDailies();
    const first = resolve(f, '1.0.0');
    // The tag was pushed but the release was not created (a failed run).
    f.git(['tag', '-a', 'v1.0.0', first.output('sha')!, '-m', 'SAM v1.0.0']);
    f.git(['push', '-q', 'origin', 'refs/tags/v1.0.0']);
    f.git(['tag', '-d', 'v1.0.0']);
    const resumed = resolve(f, '1.0.0');
    expect(resumed.output('tag_exists')).toBe('true');
    expect(create(f, resumed).status).toBe(0);
    const done = resolve(f, '1.0.0', { released: ['v1.0.0'] });
    expect(done.output('skip')).toBe('true');
    const moved = resolve(f, '1.0.0', { commit: f.commits.d, green: [f.commits.d] });
    expect(moved.status).toBe(1);
    expect(moved.stdout).toContain('already exists');
  });

  it('cuts nothing from another ref unless it is a dry run', () => {
    const f = withDailies();
    expect(resolve(f, '1.0.0', { env: { GITHUB_REF: 'refs/heads/feature' } }).status).toBe(1);
    expect(
      resolve(f, '1.0.0', { env: { GITHUB_REF: 'refs/heads/feature', DRY_RUN: 'true' } }).status
    ).toBe(0);
    expect(f.remote('refs/tags/v1.0.0')).toBeUndefined();
  });
});
