import { afterEach, describe, expect, it, vi } from 'vitest';

import { getFeatureFlags } from '../../../src/config/features';

describe('getFeatureFlags', () => {
  afterEach(() => vi.unstubAllEnvs());

  // Installer-built deployments set no VITE_FEATURE_* variables, so the defaults are what ships.
  it('enables multi-terminal when the variable is unset', () => {
    vi.stubEnv('VITE_FEATURE_MULTI_TERMINAL', undefined);
    expect(getFeatureFlags().multiTerminal).toBe(true);
  });

  it('turns multi-terminal off only when set to false', () => {
    vi.stubEnv('VITE_FEATURE_MULTI_TERMINAL', 'false');
    expect(getFeatureFlags().multiTerminal).toBe(false);
    vi.stubEnv('VITE_FEATURE_MULTI_TERMINAL', 'true');
    expect(getFeatureFlags().multiTerminal).toBe(true);
  });
});
