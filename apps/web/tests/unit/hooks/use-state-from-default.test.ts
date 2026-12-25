import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useStateFromDefault } from '../../../src/hooks/useStateFromDefault';

describe('useStateFromDefault', () => {
  const render = () =>
    renderHook(({ fallback }) => useStateFromDefault(fallback), {
      initialProps: { fallback: 'saved' },
    });

  it('follows the default until somebody chooses', () => {
    const { result, rerender } = render();
    rerender({ fallback: 'loaded' });
    expect(result.current[0]).toBe('loaded');
  });

  it('keeps a choice when the default changes', () => {
    const { result, rerender } = render();
    act(() => result.current[1]('chosen'));
    rerender({ fallback: 'loaded' });
    expect(result.current[0]).toBe('chosen');
  });
});
