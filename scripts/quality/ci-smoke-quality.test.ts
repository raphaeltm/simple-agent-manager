import { readFileSync } from 'node:fs';

import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

describe('deployment smoke lint coverage', () => {
  it('root lint invokes the smoke directory outside workspace tasks', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    );
    expect(manifest.scripts.lint).toBe('turbo run lint && eslint tests/smoke');
  });
  it.each(['tests/smoke/deploy-check.ts', 'tests/smoke/regression.spec.ts'])(
    'rejects the incident cast at %s and accepts an unknown boundary',
    async (filePath) => {
      const lint = new ESLint();
      const [bad] = await lint.lintText(
        "export const payload = JSON.parse('{}') as { type: string };",
        { filePath }
      );
      expect(bad?.messages.map((m) => m.ruleId)).toContain('sam/no-unsafe-json-parse-assertion');
      const [good] = await lint.lintText("export const payload: unknown = JSON.parse('{}');", {
        filePath,
      });
      expect(good?.errorCount).toBe(0);
    }
  );
});
