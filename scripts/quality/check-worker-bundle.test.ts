import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import * as TOML from '@iarna/toml';
import { describe, expect, it } from 'vitest';

import {
  findBudgetViolations,
  inspectWorkerBundle,
  readWorkerBundleBudget,
} from './check-worker-bundle';

const budget = { maxBytes: 100, maxWideCharacters: 0 };

describe('worker bundle budget', () => {
  it('counts one byte per character while every character fits in Latin-1', () => {
    const report = inspectWorkerBundle('const a = "é£ÿ";');
    expect(report).toMatchObject({ wideCharacters: 0, sourceHeapBytes: 16, excerpts: [] });
    // UTF-8 on disk is larger than the in-memory copy here, so the two must not be confused.
    expect(report.bytes).toBe(19);
    expect(findBudgetViolations(report, budget)).toEqual([]);
  });

  it('doubles the whole source for a single wide character and says where it is', () => {
    const report = inspectWorkerBundle('const a = 1, price = /[$€]/;');
    expect(report.wideCharacters).toBe(1);
    expect(report.sourceHeapBytes).toBe(2 * 28);
    expect(report.excerpts).toEqual(['const a = 1, price = /[$\\u20ac]/;']);
    const violations = findBudgetViolations(report, budget);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('above U+00FF');
  });

  it('reports neighbouring wide characters in one excerpt', () => {
    const report = inspectWorkerBundle(`/[“”]/;${' '.repeat(80)}/[’]/;`);
    expect(report.wideCharacters).toBe(3);
    expect(report.excerpts).toHaveLength(2);
  });

  it('rejects a bundle over the byte budget and accepts one at it', () => {
    expect(findBudgetViolations(inspectWorkerBundle('x'.repeat(100)), budget)).toEqual([]);
    expect(findBudgetViolations(inspectWorkerBundle('x'.repeat(101)), budget)[0]).toContain(
      '101 bytes'
    );
  });

  it('ships a minified bundle that keeps function and class names', () => {
    const config = TOML.parse(
      readFileSync(resolve(import.meta.dirname, '../../apps/api/wrangler.toml'), 'utf8')
    );
    expect(config.minify).toBe(true);
    // Durable Object class names and stack frames depend on names; wrangler keeps them by default.
    expect(config.keep_names ?? true).toBe(true);
    // The unminified bundle was 36 MB; a budget that admits it would not notice minify going away.
    expect(readWorkerBundleBudget().maxBytes).toBeLessThan(20_000_000);
    // One is enough to double the source, so any allowance above zero protects nothing.
    expect(readWorkerBundleBudget().maxWideCharacters).toBe(0);
  });
});
