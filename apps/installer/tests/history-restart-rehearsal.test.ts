// Rehearsal of SAM's git history restart on throwaway resources: a real git repository standing
// in for GitHub, the real cut-over script (scripts/deploy/fresh-root-cutover.sh), and the real
// installation service code with staging mode off. GitHub's answers are computed by git from the
// rehearsal repository (history-replaced-github.ts, gitBackedGithub). Nothing leaves the machine.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { gitBackedGithub } from './history-replaced-github';
import { flat, world } from './service-world';
import { lsRefsResponse } from './source-policy-fixture';

const script = new URL('../../../scripts/deploy/fresh-root-cutover.sh', import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), 'sam-history-restart-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Rehearsal',
  GIT_AUTHOR_EMAIL: 'rehearsal@example.test',
  GIT_COMMITTER_NAME: 'Rehearsal',
  GIT_COMMITTER_EMAIL: 'rehearsal@example.test',
  HOME: root,
  GIT_CONFIG_NOSYSTEM: '1',
};
const work = join(root, 'work'),
  github = join(root, 'github.git');
const git = (args: string[], cwd = work) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
const commit = (label: string) => {
  writeFileSync(join(work, 'CHANGES.md'), label + '\n');
  git(['add', '.']);
  git(['commit', '-qm', label]);
  return git(['rev-parse', 'HEAD']);
};
const cutover = (...args: string[]) =>
  spawnSync('bash', [script, ...args, '--no-github', '--state-dir', join(root, 'state')], {
    cwd: work,
    env: { ...env, FRESH_ROOT_DATE: '2026.12.14' },
    encoding: 'utf8',
  });
/** The newest CalVer tag in the rehearsal "GitHub", as the service's release lookup reads it. */
const releases = () =>
  Object.fromEntries(
    git([
      '--git-dir',
      github,
      'for-each-ref',
      '--format=%(refname:short) %(objectname)',
      'refs/tags/v*',
    ])
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [tag] = line.split(' ');
        return [tag!, git(['--git-dir', github, 'rev-parse', tag + '^{commit}'])];
      })
  );

describe('rehearsal: restart the git history, then update an installation across it', () => {
  it('archives, replaces, re-tags, and the service updates once with the owner’s approval', async () => {
    // --- The old history, as GitHub has it today ---
    mkdirSync(work);
    git(['init', '-q', '--bare', '--initial-branch=main', github], root);
    git(['init', '-q', '--initial-branch=main', work], root);
    git(['remote', 'add', 'origin', github]);
    commit('one');
    const released = commit('two');
    const oldMain = commit('three');
    git(['tag', '-a', 'v2026.12.10', released, '-m', 'release']);
    git(['push', '-q', 'origin', 'main', 'v2026.12.10']);
    const tree = git(['rev-parse', oldMain + '^{tree}']);

    // --- An installation deployed from the old release, staging mode off ---
    const gh = gitBackedGithub(github, (args) => git(args, root));
    const w = await world({
      fetch: (url, init) =>
        url.endsWith('.git/git-upload-pack') ? lsRefsResponse(releases()) : gh.answer(url, init),
    });
    const config = JSON.parse(String(w.env.INSTALLATION_CONFIG));
    w.env.INSTALLATION_CONFIG = JSON.stringify({ ...config, sourceCommit: released });
    expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
    w.deploy.report({ state: 'completed' });
    await w.deploy.builder.alarm();
    await w.page();
    const manifest = () =>
      w.coordinatorMemory.values.get('installation') as Record<string, unknown>;
    expect(manifest().lastSuccessfulCommit).toBe(released);
    expect(flat(await (await w.request('/update-preview', {})).text())).toContain(
      'You are up to date'
    );

    // --- The cut-over: plan changes nothing; run refuses without its confirmation ---
    const plan = cutover('plan');
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.stdout).toContain(
      'Archive tag:       archive/pre-fresh-root-2026-12 -> ' + oldMain
    );
    const refused = cutover('run');
    expect(refused.status).toBe(3);
    expect(refused.stderr).toContain('refusing to rewrite main');
    expect(git(['--git-dir', github, 'rev-parse', 'refs/heads/main'])).toBe(oldMain);

    const ran = cutover('run', '--confirm-rewrite-main=raphaeltm/simple-agent-manager');
    expect(ran.status, ran.stderr).toBe(0);
    const newMain = git(['--git-dir', github, 'rev-parse', 'refs/heads/main']);
    // One root commit, the same tree, the old main archived and the old release tag untouched.
    expect(git(['--git-dir', github, 'rev-list', '--count', newMain])).toBe('1');
    expect(git(['--git-dir', github, 'rev-parse', newMain + '^{tree}'])).toBe(tree);
    expect(git(['--git-dir', github, 'rev-parse', 'archive/pre-fresh-root-2026-12^{commit}'])).toBe(
      oldMain
    );
    expect(releases()).toEqual({ 'v2026.12.10': released, 'v2026.12.14': newMain });

    // --- The service: refusal, the owner's approval, a successful update ---
    const preview = await (await w.request('/update-preview', {})).text();
    expect(flat(preview)).toContain('GitHub history was replaced');
    expect((await w.request('/update', { approval: 'not-the-approval' })).status).toBe(409);
    expect(w.deploy.starts).toHaveLength(1);
    const approval = /name="approval" value="([a-f0-9]{64})"/.exec(preview)![1]!;
    expect((await w.request('/update', { approval })).status).toBe(303);
    const job = JSON.parse(w.deploy.starts.at(-1)!.env.SAM_ENGINE_CONFIG!);
    expect(job).toMatchObject({
      sourceCommit: newMain,
      previousSourceCommit: released,
      historyReplaced: true,
    });
    w.deploy.report({ state: 'completed' });
    await w.deploy.builder.alarm();
    await w.page();
    expect(manifest().lastSuccessfulCommit).toBe(newMain);

    // --- Afterwards, the ordinary forward-only order ---
    git(['fetch', '-q', 'origin']);
    git(['reset', '-q', '--hard', 'origin/main']);
    const next = commit('four');
    git(['tag', '-a', 'v2026.12.15', next, '-m', 'release']);
    git(['push', '-q', 'origin', 'main', 'v2026.12.15']);
    const forward = flat(await (await w.request('/update-preview', {})).text());
    expect(forward).toContain('Review your update');
    expect(forward).not.toContain('GitHub history was replaced');
    // A "release" on the archived history is refused, and not offered as a replaced history.
    git(['tag', '-a', 'v2026.12.16', oldMain, '-m', 'stray']);
    git(['push', '-q', 'origin', 'v2026.12.16']);
    const stray = await w.request('/update-preview', {});
    expect(stray.status).toBe(409);
    expect(flat(await stray.text())).not.toContain('GitHub history was replaced');
  });

  it('the cut-over refuses while the VM agent release still comes from git history', () => {
    const repo = join(root, 'guard'),
      bare = join(root, 'guard.git');
    mkdirSync(repo);
    git(['init', '-q', '--bare', '--initial-branch=main', bare], root);
    git(['init', '-q', '--initial-branch=main', repo], root);
    mkdirSync(join(repo, 'scripts/deploy'), { recursive: true });
    writeFileSync(
      join(repo, 'scripts/deploy/resolve-vm-agent-release.sh'),
      'release="$(git rev-list -1 "$DEPLOY_SHA" -- packages/vm-agent)"\n'
    );
    git(['add', '.'], repo);
    git(['commit', '-qm', 'old resolver'], repo);
    git(['remote', 'add', 'origin', bare], repo);
    git(['push', '-q', 'origin', 'main'], repo);
    const before = git(['--git-dir', bare, 'rev-parse', 'refs/heads/main'], root);
    const result = spawnSync(
      'bash',
      [script, 'run', '--no-github', '--confirm-rewrite-main=raphaeltm/simple-agent-manager'],
      { cwd: repo, env: { ...env, FRESH_ROOT_DATE: '2026.12.14' }, encoding: 'utf8' }
    );
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('VM agent release from git history');
    expect(git(['--git-dir', bare, 'rev-parse', 'refs/heads/main'], root)).toBe(before);
  });
});
