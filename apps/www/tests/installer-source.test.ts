import { describe, expect, it } from 'vitest';

import { CHECKOUT_PLACEHOLDER, pinnedCheckout } from '../src/lib/installer-source';

const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

describe('the source commit named by the installer guide', () => {
  it('pins the checkout to the commit the site is built from', () => {
    expect(pinnedCheckout({ GITHUB_ACTIONS: 'true', GITHUB_SHA: COMMIT })).toBe(
      `git checkout ${COMMIT}`
    );
  });
  // A published build that cannot name a commit must fail, not publish an unpinned recipe.
  it.each([
    ['no commit', undefined],
    ['an empty commit', ''],
    ['a branch name', 'main'],
    ['a short commit ID', COMMIT.slice(0, 12)],
    ['a tag', 'v2026.11.24'],
    ['an uppercase commit ID', COMMIT.toUpperCase()],
  ])('refuses to build in CI with %s', (_label, value) => {
    expect(() => pinnedCheckout({ GITHUB_ACTIONS: 'true', GITHUB_SHA: value })).toThrow(
      'cannot name its source commit'
    );
  });
  it('keeps the placeholder, never a branch, in a local build without a commit', () => {
    expect(pinnedCheckout({})).toBe(CHECKOUT_PLACEHOLDER);
    expect(CHECKOUT_PLACEHOLDER).toBe('git checkout <full commit ID>');
  });
});
