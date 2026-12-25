import { describe, expect, it } from 'vitest';

import { positiveIntEnv } from '../../../src/lib/positive-int-env';

describe('positiveIntEnv', () => {
  it('takes a positive whole number', () => {
    expect(positiveIntEnv('3145728', 10)).toBe(3145728);
  });

  // A ceiling read from a mistyped setting must stay a ceiling: NaN compares false with
  // everything, so `size > NaN` would let every file through.
  it.each([undefined, '', 'abc', '0', '-5', '1.5', 'NaN', 'Infinity', '9'.repeat(30)])(
    'falls back for %s instead of lifting the limit',
    (raw) => {
      expect(positiveIntEnv(raw, 10)).toBe(10);
    }
  );
});
