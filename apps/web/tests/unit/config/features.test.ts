import { describe, expect, it } from 'vitest';

import { getFeatureFlags } from '../../../src/config/features';

describe('getFeatureFlags', () => {
  it('keeps only supported feature flags', () => {
    expect(Object.keys(getFeatureFlags()).sort()).toEqual(['conversationView', 'debugMode', 'mobileOptimized']);
  });
});
