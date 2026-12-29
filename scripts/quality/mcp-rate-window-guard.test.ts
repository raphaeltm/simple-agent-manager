import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ACTIVATION_WINDOW_SECONDS,
  assertMcpRateWindowMatchesActivation,
} from '../deploy/mcp-rate-window-guard.js';

const MIGRATION = join(
  import.meta.dirname,
  '../../apps/api/src/db/migrations/0288_reliability_storage_activation_default.sql'
);

describe('assertMcpRateWindowMatchesActivation', () => {
  it('accepts every value the Worker resolves to the 60-second default', () => {
    // The Worker reads the window with parsePositiveInt, which falls back to 60 for these.
    for (const vars of [undefined, {}, { MCP_RATE_LIMIT_WINDOW_SECONDS: '60' }]) {
      expect(() => assertMcpRateWindowMatchesActivation(vars)).not.toThrow();
    }
    for (const value of ['', 'abc', '0', '-5']) {
      expect(() =>
        assertMcpRateWindowMatchesActivation({ MCP_RATE_LIMIT_WINDOW_SECONDS: value })
      ).not.toThrow();
    }
  });

  it('refuses a window the Worker would run that differs from the record', () => {
    for (const value of ['30', '61', '3600']) {
      expect(() =>
        assertMcpRateWindowMatchesActivation({ MCP_RATE_LIMIT_WINDOW_SECONDS: value })
      ).toThrow(new RegExp(`MCP_RATE_LIMIT_WINDOW_SECONDS=${value} differs`));
    }
    // The running Worker is exposed between the migration and the Worker switch, so the
    // refusal must name the order that avoids it (normalize the running version first).
    expect(() =>
      assertMcpRateWindowMatchesActivation({ MCP_RATE_LIMIT_WINDOW_SECONDS: '30' })
    ).toThrow(/Worker running now uses 30 seconds, first redeploy the version you run now/);
  });

  it('reads a numeric var as the Worker reads its text, and refuses a structured value', () => {
    expect(() =>
      assertMcpRateWindowMatchesActivation({ MCP_RATE_LIMIT_WINDOW_SECONDS: 60 })
    ).not.toThrow();
    expect(() =>
      assertMcpRateWindowMatchesActivation({ MCP_RATE_LIMIT_WINDOW_SECONDS: 30 })
    ).toThrow(/MCP_RATE_LIMIT_WINDOW_SECONDS=30 differs/);
    for (const value of [{ seconds: 30 }, ['30']]) {
      expect(() =>
        assertMcpRateWindowMatchesActivation({ MCP_RATE_LIMIT_WINDOW_SECONDS: value })
      ).toThrow(/must be a number of seconds, not a structured value/);
    }
  });

  it('matches the window migration 0288 writes and aligns its cutover to', () => {
    // Strip comments: only the executed SQL counts.
    const sql = readFileSync(MIGRATION, 'utf-8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n');
    const written = /'windowSeconds',\s*(\d+)/.exec(sql)?.[1];
    expect(Number(written)).toBe(ACTIVATION_WINDOW_SECONDS);
    const cutovers = [...sql.matchAll(/\(published_at \/ (\d+) \+ 2\) \* (\d+)/g)];
    expect(cutovers).toHaveLength(2);
    for (const [, divisor, multiplier] of cutovers) {
      expect(Number(divisor)).toBe(ACTIVATION_WINDOW_SECONDS);
      expect(Number(multiplier)).toBe(ACTIVATION_WINDOW_SECONDS);
    }
  });
});
