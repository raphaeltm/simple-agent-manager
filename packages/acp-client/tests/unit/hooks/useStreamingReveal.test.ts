import { act,renderHook } from '@testing-library/react';
import { afterEach,beforeEach, describe, expect, it, vi } from 'vitest';

import { useStreamingReveal } from '../../../src/hooks/useStreamingReveal';
import { type RafMockState,setupRafMock } from '../helpers/raf-mock';

describe('useStreamingReveal', () => {
  let raf: RafMockState;

  beforeEach(() => {
    raf = setupRafMock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns full text immediately when not animated', () => {
    const { result } = renderHook(() =>
      useStreamingReveal('Hello world', false)
    );
    expect(result.current.revealedText).toBe('Hello world');
    expect(result.current.isRevealing).toBe(false);
  });

  it('starts with empty string when animated', () => {
    const { result } = renderHook(() =>
      useStreamingReveal('Hello', true, { charDelayMs: 10 })
    );
    expect(result.current.revealedText).toBe('');
    expect(result.current.isRevealing).toBe(true);
  });

  it('reveals characters over time', () => {
    const { result } = renderHook(() =>
      useStreamingReveal('Hello world', true, { charDelayMs: 10 })
    );

    // Text appears in steps of at least 50ms, not on every frame: each step parses the whole
    // reply again. The pace is what counts: by 60ms at 10ms/char, 6 characters are there.
    act(() => { raf.advanceTime(25); });
    expect(result.current.revealedText).toBe('');
    act(() => { raf.advanceTime(35); });
    expect(result.current.revealedText).toBe('Hello ');

    act(() => { raf.advanceTime(100); });
    expect(result.current.revealedText).toBe('Hello world');
    expect(result.current.isRevealing).toBe(false);
  });

  it('shows a large batch within about a second, however long it is', () => {
    const batch = (length: number) => 'x'.repeat(length);
    const { result, rerender } = renderHook(({ text }) => useStreamingReveal(text, true), {
      initialProps: { text: batch(50) },
    });
    act(() => { raf.advanceTime(500); });

    for (const length of [650, 5_650]) {
      const shown = result.current.revealedText.length;
      rerender({ text: batch(length) });
      act(() => { raf.advanceTime(500); });
      // Half way through the second, half of it: still typed, not dumped.
      expect(result.current.revealedText.length).toBe(shown + (length - shown) / 2);
      act(() => { raf.advanceTime(550); });
      expect(result.current.revealedText.length).toBe(length);
    }
  });

  it('keeps typing when batches arrive faster than its steps', () => {
    const { result, rerender } = renderHook(({ text }) => useStreamingReveal(text, true), {
      initialProps: { text: 'x'.repeat(200) },
    });
    for (let length = 210; length <= 500; length += 10) {
      act(() => { raf.advanceTime(20); });
      rerender({ text: 'x'.repeat(length) });
    }
    // 600ms in 20ms slices, each shorter than a step and each restarting the loop.
    expect(result.current.revealedText.length).toBeGreaterThan(100);
  });

  it('makes progress at a pace slower than one character per step', () => {
    const { result } = renderHook(() => useStreamingReveal('abc', true, { charDelayMs: 120 }));
    for (let frame = 0; frame < 30; frame++) {
      act(() => { raf.advanceTime(16); });
    }
    expect(result.current.revealedText).toBe('abc');
  });

  it('rests longer between steps when the reply is slow to render', () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders++;
      // Every render of this reply blocks the main thread for 40ms.
      raf.currentTime += 40;
      return useStreamingReveal('x'.repeat(600), true);
    });
    const before = renders;
    for (let frame = 0; frame < 75 && result.current.isRevealing; frame++) {
      act(() => { raf.advanceTime(16); });
    }
    expect(result.current.revealedText.length).toBe(600);
    // 50ms steps would render it 12 times or more.
    expect(renders - before).toBeLessThanOrEqual(8);
    expect(renders - before).toBeGreaterThan(2);
  });

  it('does not type out a long reply that is mounted again', () => {
    const long = 'x'.repeat(5_000);
    const { result, rerender } = renderHook(({ text }) => useStreamingReveal(text, true), {
      initialProps: { text: long },
    });
    expect(result.current.revealedText).toBe(long);

    // New text is still typed.
    rerender({ text: `${long}yyyy` });
    expect(result.current.revealedText).toBe(long);
    act(() => { raf.advanceTime(100); });
    expect(result.current.revealedText).toBe(`${long}yyyy`);
  });

  it('keeps all text on screen when typing is switched off half way and on again', () => {
    // What a repeated `prompting` report does when it arrives while a batch is being typed.
    const first = 'x'.repeat(900);
    const { result, rerender } = renderHook(
      ({ text, animated }) => useStreamingReveal(text, animated),
      { initialProps: { text: first, animated: true } }
    );
    act(() => { raf.advanceTime(500); });
    expect(result.current.revealedText.length).toBe(450);

    rerender({ text: first, animated: false });
    expect(result.current.revealedText).toBe(first);

    rerender({ text: `${first}yyyy`, animated: true });
    expect(result.current.revealedText).toBe(first);
    act(() => { raf.advanceTime(100); });
    expect(result.current.revealedText).toBe(`${first}yyyy`);
  });

  it('stops rAF loop after full reveal', () => {
    renderHook(() =>
      useStreamingReveal('Hi', true, { charDelayMs: 10 })
    );

    act(() => { raf.advanceTime(100); });
    // After full reveal, no more rAF callbacks should be queued
    expect(raf.rafQueue.length).toBe(0);
  });

  it('extends reveal when text grows', () => {
    const { result, rerender } = renderHook(
      ({ text }) => useStreamingReveal(text, true, { charDelayMs: 10 }),
      { initialProps: { text: 'Hi' } }
    );

    act(() => { raf.advanceTime(100); });
    expect(result.current.revealedText).toBe('Hi');

    rerender({ text: 'Hi there' });

    act(() => { raf.advanceTime(200); });
    expect(result.current.revealedText).toBe('Hi there');
  });

  it('snaps to new text on replacement (shrink)', () => {
    const { result, rerender } = renderHook(
      ({ text }) => useStreamingReveal(text, true, { charDelayMs: 10 }),
      { initialProps: { text: 'Hello' } }
    );

    act(() => { raf.advanceTime(200); });
    expect(result.current.revealedText).toBe('Hello');

    rerender({ text: 'Bye' });
    expect(result.current.revealedText).toBe('Bye');
  });

  it('returns full text immediately when prefers-reduced-motion is set', () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;

    try {
      const { result } = renderHook(() =>
        useStreamingReveal('Hello', true, { charDelayMs: 10 })
      );
      expect(result.current.revealedText).toBe('Hello');
      expect(result.current.isRevealing).toBe(false);
      // No rAF should be queued
      expect(raf.rafQueue.length).toBe(0);
    } finally {
      window.matchMedia = original;
    }
  });

  it('handles empty text with animated=true', () => {
    const { result } = renderHook(() =>
      useStreamingReveal('', true, { charDelayMs: 10 })
    );
    expect(result.current.revealedText).toBe('');
    expect(result.current.isRevealing).toBe(false);
    // No rAF should be queued for empty text
    expect(raf.rafQueue.length).toBe(0);
  });

  it('cleans up rAF on unmount', () => {
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame');
    const { unmount } = renderHook(() =>
      useStreamingReveal('Hello world test', true, { charDelayMs: 50 })
    );

    unmount();
    expect(cancelSpy).toHaveBeenCalled();
  });
});
