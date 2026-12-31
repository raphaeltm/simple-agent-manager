import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { loadWorkflow } from './ci-job-simulator';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function repo() {
  mkdirSync('.tmp', { recursive: true });
  const root = mkdtempSync(resolve('.tmp/pr-guards-'));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(root, 'README.md'), 'base');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  mkdirSync(join(root, 'apps/web'), { recursive: true });
  writeFileSync(join(root, 'apps/web/ui.tsx'), 'export const UI = true;');
  git('add', '.');
  git('commit', '-qm', 'change UI');
  return { root, git, base };
}

const checklist = [
  'Mobile-first layout verified',
  'Accessibility checks completed',
  'Shared UI components used or exception documented',
].join('\n');

function checkUi(root: string, body = checklist) {
  const event = join(root, 'event.json');
  writeFileSync(event, JSON.stringify({ pull_request: { body } }));
  return spawnSync(process.execPath, [resolve('scripts/ci/check-ui-compliance.mjs')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_BASE_REF: 'main',
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: event,
    },
  });
}

describe('UI compliance through the real checker and git', () => {
  it('fails when the base ref is missing even though HEAD~1 exists', () => {
    const { root } = repo();
    const result = checkUi(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cannot list changed files');
  });
  it('lists UI files and passes with complete checklist evidence', () => {
    const { root, git, base } = repo();
    git('update-ref', 'refs/remotes/origin/main', base);
    const result = checkUi(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('apps/web/ui.tsx');
    expect(result.stdout).toContain('checklist evidence found');
    expect(checkUi(root, 'missing evidence').status).toBe(1);
  });
  it('works on the shallow merge checkout after the workflow base fetch', () => {
    const { clone, staleBase } = shallowMergeCheckout({ prFile: 'apps/web/ui.tsx' });
    const fetched = runBaseFetchStep(clone, staleBase);
    expect(fetched.status, fetched.stderr).toBe(0);
    const result = checkUi(clone);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('apps/web/ui.tsx');
    expect(result.stdout).toContain('Changed files inspected: 1');
  });
  it("diffs against the merge's own base when the event base is behind it", () => {
    // The event's base SHA can predate the base GitHub actually merged; diffing
    // against it would count UI files that only landed on main as PR changes.
    const { clone, staleBase } = shallowMergeCheckout({ prFile: 'docs/notes.md' });
    const fetched = runBaseFetchStep(clone, staleBase);
    expect(fetched.status, fetched.stderr).toBe(0);
    const result = checkUi(clone, 'missing evidence');
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('Changed files inspected: 1');
    expect(result.stdout).not.toContain('apps/web/main-ui.tsx');
  });
  it('fails closed when HEAD is not a two-parent merge', () => {
    const { root, base } = repo();
    const clone = join(root, 'clone');
    execFileSync('git', ['clone', '--quiet', '--depth=1', `file://${root}`, clone]);
    const fetched = runBaseFetchStep(clone, base);
    expect(fetched.status).not.toBe(0);
    expect(fetched.stdout + fetched.stderr).toContain('expected the pull request merge commit');
  });
});

// Builds the checkout GitHub gives a pull_request job: a depth-1 clone of the
// synthetic merge whose first parent is the base branch tip and whose second
// parent is the PR head. Main advances with its own UI file after the PR forks,
// so the event base (the fork point) is behind the base actually merged.
function shallowMergeCheckout({ prFile }: { prFile: string }) {
  mkdirSync('.tmp', { recursive: true });
  const root = mkdtempSync(resolve('.tmp/pr-guards-'));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commitFile = (file: string, message: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), message);
    git('add', '.');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  const staleBase = commitFile('README.md', 'base');
  git('checkout', '-qb', 'pr');
  const prHead = commitFile(prFile, 'pr change');
  git('checkout', '-q', 'main');
  commitFile('apps/web/main-ui.tsx', 'main advances');
  git('checkout', '-qb', 'merge-checkout');
  // A message line that looks like a header must not count as a parent.
  git('merge', '--no-ff', '-q', prHead, '-m', 'synthetic merge', '-m', `parent ${staleBase}`);
  const clone = join(root, 'clone');
  git('clone', '--quiet', '--depth=1', '--branch', 'merge-checkout', `file://${root}`, clone);
  return { clone, staleBase };
}

function runBaseFetchStep(cwd: string, eventBaseSha: string) {
  const step = loadWorkflow().jobs['pr-evidence']!.steps!.find(
    (s) => s.name === 'Fetch PR base for UI diff'
  );
  expect(step).toBeDefined();
  // GitHub runs `run:` steps with `bash -e {0}`; the event base is still offered
  // so a step that trusts it is caught by the stale-base test above.
  return spawnSync('bash', ['-e', '-c', step!.run!], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, BASE_SHA: eventBaseSha, BASE_REF: 'main' },
  });
}
