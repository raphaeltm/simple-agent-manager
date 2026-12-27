import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// The staging workflow runs the documented recipe from the commit under test. That only
// proves the recipe if the documents send a reader to one fixed commit that contains this
// command. "The latest release" can be a release without it (v2026.11.24, the latest when
// this was written, still needs BASE_DOMAIN to deploy), and a branch name is whatever the
// branch holds that day (project policy: installs use pinned commits, never a mutable branch).
const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');
const GUIDE = 'apps/www/src/content/docs/docs/guides/installer.mdx';
const PAGE = 'apps/installer/src/pages/self-host.astro';
const README = 'apps/installer/README.md';
const DEPLOY = 'pnpm --filter @simple-agent-manager/installer run deploy';
// A checkout that follows a moving name: a branch, HEAD, or a command that picks a tag.
const MOVING_CHECKOUT =
  /git describe|git checkout\s+(?:"?\$\(|(?:origin\/)?(?:main|master|HEAD)\b)|git (?:switch|pull)\b/;

describe('the documented own-account recipe', () => {
  it.each([GUIDE, PAGE, README])('%s gives the deploy command and no moving checkout', (path) => {
    const text = read(path);
    expect(text).toContain(DEPLOY);
    expect(text).not.toMatch(MOVING_CHECKOUT);
  });
  it('control: the moving-checkout pattern catches the forms it exists for', () => {
    for (const line of [
      'git checkout "$(git describe --tags --abbrev=0)"',
      'git checkout main',
      'git checkout origin/main',
      'git pull',
    ])
      expect(line).toMatch(MOVING_CHECKOUT);
    expect(`git checkout ${'a'.repeat(40)}`).not.toMatch(MOVING_CHECKOUT);
    expect('git checkout <full commit ID>').not.toMatch(MOVING_CHECKOUT);
  });
  // A full clone downloads every old branch and tag: 1.6 GB instead of 75 MB.
  it.each([GUIDE, PAGE, README])('%s clones only the main branch', (path) => {
    const clones = read(path).match(
      /(?:git|gh repo) clone\b.*?raphaeltm\/simple-agent-manager[^\s`<]*/g
    );
    expect(clones).toEqual([
      'git clone --single-branch https://github.com/raphaeltm/simple-agent-manager.git',
    ]);
  });
  it('the guide checks out the placeholder that the site build replaces with its commit', () => {
    const checkouts = read(GUIDE).match(/^.*git checkout.*$/gm) ?? [];
    expect(checkouts.map((line) => line.trim())).toEqual(['git checkout <full commit ID>']);
    expect(read('apps/www/src/lib/installer-source.ts')).toContain(
      "export const CHECKOUT_PLACEHOLDER = 'git checkout <full commit ID>';"
    );
    expect(read('apps/www/src/lib/expressive-code.ts')).toContain('pinnedCheckout(process.env)');
  });
  it('the installer page names a commit: a placeholder, replaced by the deployed commit', () => {
    expect(read(PAGE)).toContain(
      '<span id="revision-command">git checkout &lt;full commit ID&gt;\n</span>'
    );
    expect(read('apps/installer/public/guide.js')).toContain('`git checkout ${config.sha}\\n`');
  });
  it('the README names a commit placeholder', () => {
    expect(read(README)).toContain('git checkout <full commit ID>');
  });
  it('the staging workflow runs the same deploy command the documents give', () => {
    expect(read('.github/workflows/deploy-installer.yml')).toContain(DEPLOY);
  });
});
