/**
 * The deploy guard (`scripts/deploy/mcp-rate-window-guard.ts`) repeats the Worker's integer
 * parser because the deploy-script checks cannot import worker-core. This suite proves the copy
 * resolves every input exactly as the Worker does, so the guard refuses precisely the windows
 * the Worker would run.
 */
import { describe, expect, it } from 'vitest';

import {
  ACTIVATION_WINDOW_SECONDS,
  assertMcpRateWindowMatchesActivation,
  parseWorkerPositiveInt,
} from '../../../../../scripts/deploy/mcp-rate-window-guard';
import { parsePositiveInt } from '../../../src/lib/route-helpers';

const INPUTS: Array<string | undefined> = [
  undefined,
  '',
  ' ',
  'abc',
  '0',
  '-5',
  '60',
  ' 60',
  '60abc',
  '60.9',
  '1e3',
  '30',
  '61',
  '3600',
  'Infinity',
  '0x3c',
];

describe('MCP rate window deploy guard', () => {
  it('parses every input exactly as the Worker does', () => {
    for (const value of INPUTS) {
      expect(parseWorkerPositiveInt(value, ACTIVATION_WINDOW_SECONDS)).toBe(
        parsePositiveInt(value, ACTIVATION_WINDOW_SECONDS)
      );
    }
  });

  it('refuses exactly the windows the Worker would run that differ from the record', () => {
    for (const value of INPUTS) {
      const workerWindow = parsePositiveInt(value, ACTIVATION_WINDOW_SECONDS);
      const check = () =>
        assertMcpRateWindowMatchesActivation({ MCP_RATE_LIMIT_WINDOW_SECONDS: value });
      if (workerWindow === ACTIVATION_WINDOW_SECONDS) {
        expect(check, `value ${JSON.stringify(value)}`).not.toThrow();
      } else {
        expect(check, `value ${JSON.stringify(value)}`).toThrow(
          /differs from the 60-second window/
        );
      }
    }
  });
});
