/**
 * SAM's Cloudflare registry credential covers every image in the installation's account, so no code
 * that serves machines, workspaces or people may create one. Boundary tests prove today's responses
 * carry none; this keeps a new caller of the endpoint from appearing somewhere they do not look.
 * The installer's own use lives in `scripts/deploy/`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { collectSourceFiles, SRC_ROOT } from '../helpers/source-tree';

const PACKAGES = path.resolve(SRC_ROOT, '../../../packages');

describe('Cloudflare registry credentials', () => {
  it('are never created by the Worker or a package it uses', () => {
    const roots = [
      SRC_ROOT,
      ...readdirSync(PACKAGES)
        .map((name) => path.join(PACKAGES, name))
        .filter((dir) => readdirSync(dir).includes('src'))
        .map((dir) => path.join(dir, 'src')),
    ];
    const files = roots.flatMap((root) => collectSourceFiles(root));
    expect(files).toContain(path.join(SRC_ROOT, 'index.ts'));
    expect(files.some((file) => file.includes('/app-deployment/src/'))).toBe(true);

    expect(files.filter((f) => readFileSync(f, 'utf8').includes('containers/registries'))).toEqual(
      []
    );
  });
});
