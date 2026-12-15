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
    const { root, git, base } = repo();
    const uiHead = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'base-branch', base);
    writeFileSync(join(root, 'base-only.txt'), 'base advanced');
    git('add', '.');
    git('commit', '-qm', 'advance base');
    const advancedBase = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'merge-checkout', uiHead);
    git('merge', '--no-ff', 'base-branch', '-m', 'synthetic merge');
    const clone = join(root, 'clone');
    git('clone', '--quiet', '--depth=1', `file://${root}`, clone);
    const step = loadWorkflow().jobs['pr-evidence']!.steps!.find(
      (s) => s.name === 'Fetch PR base for UI diff'
    )!;
    expect(step).toBeDefined();
    const fetched = spawnSync('bash', ['-e', '-c', step.run!], {
      cwd: clone,
      encoding: 'utf8',
      env: { ...process.env, BASE_SHA: advancedBase, BASE_REF: 'main' },
    });
    expect(fetched.status, fetched.stderr).toBe(0);
    expect(checkUi(clone).status).toBe(0);
    expect(checkUi(clone).stdout).toContain('apps/web/ui.tsx');
    expect(checkUi(clone).stdout).toContain('Changed files inspected: 1');
  });
});
