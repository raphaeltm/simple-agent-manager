import { LIBRARY_DEFAULTS } from '@simple-agent-manager/shared';
import { describe, expect, it } from 'vitest';

import { inlinePreviewCeiling } from '../../../src/services/file-serving-policy';

describe('inlinePreviewCeiling', () => {
  it('uses the configured ceiling, lowered by what the card asks for and never raised', () => {
    const env = { FILE_PREVIEW_MAX_BYTES: '1000' };

    expect(inlinePreviewCeiling(env, undefined)).toBe(1000);
    expect(inlinePreviewCeiling(env, '400')).toBe(400);
    expect(inlinePreviewCeiling(env, '5000')).toBe(1000);
  });

  it.each(['not-a-number', '0', '-5', ''])(
    'keeps the default ceiling when the setting is %j, instead of having none',
    (configured) => {
      const env = { FILE_PREVIEW_MAX_BYTES: configured };

      // NaN compares false with every size, so a ceiling parsed to NaN would refuse nothing.
      expect(inlinePreviewCeiling(env, undefined)).toBe(LIBRARY_DEFAULTS.FILE_PREVIEW_MAX_BYTES);
      expect(inlinePreviewCeiling(env, '400')).toBe(400);
    }
  );

  it('refuses a stated size that is not a positive whole number', () => {
    for (const asked of ['lots', '0', '-1', '1.5', ''])
      expect(() => inlinePreviewCeiling({}, asked)).toThrow('maxBytes must be a positive integer');
  });
});
