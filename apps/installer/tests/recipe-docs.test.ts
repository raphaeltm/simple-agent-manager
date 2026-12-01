import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// The staging workflow runs the documented recipe from the commit under test. That only
// proves the recipe if the documents tell a reader to use the commit they cloned: a line
// that moves them to "the latest release" can land on a release without this command
// (v2026.11.24, the latest when this was written, still needs BASE_DOMAIN to deploy).
const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');
const DOCUMENTS = [
  'apps/www/src/content/docs/docs/guides/installer.mdx',
  'apps/installer/src/pages/self-host.astro',
  'apps/installer/README.md',
];
const DEPLOY = 'pnpm --filter @simple-agent-manager/installer run deploy';

describe('the documented own-account recipe', () => {
  it.each(DOCUMENTS)('%s deploys from the cloned commit, not from the latest tag', (path) => {
    const text = read(path);
    expect(text).toContain(DEPLOY);
    expect(text).not.toMatch(/git describe/);
    expect(text).not.toMatch(/git checkout "\$\(/);
  });
  it('the staging workflow runs the same deploy command the documents give', () => {
    expect(read('.github/workflows/deploy-installer.yml')).toContain(DEPLOY);
  });
  it('the installer page only pins a checkout to the commit it was deployed from', () => {
    expect(read('apps/installer/src/pages/self-host.astro')).toContain(
      '<span id="revision-command"></span>'
    );
    expect(read('apps/installer/public/guide.js')).toContain('`git checkout ${config.sha}\\n`');
  });
});
