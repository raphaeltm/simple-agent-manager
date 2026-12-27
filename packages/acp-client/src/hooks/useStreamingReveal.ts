import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { usePrefersReducedMotion } from './usePrefersReducedMotion';

/** New text is typed at this pace or faster. */
const DEFAULT_CHAR_DELAY_MS = 10;

/**
 * Text that arrives is on screen after about this long, however much of it there is. The VM
 * agent sends a batch at most every 2 s, so one batch is finished before the next arrives.
 */
const CATCH_UP_MS = 1000;

/**
 * Every step parses the whole reply as markdown again, which takes longer in a longer reply and
 * on a slower device. The next step starts this many times as long after the last one as that one
 * took, up to `CATCH_UP_MS`, so typing leaves most of the main thread free unless a single step
 * takes a large part of a second. It then shows more characters per step, not fewer overall.
 */
const REST_PER_STEP = 4;
const MIN_STEP_MS = 50;

/**
 * A reply that first appears with more text than one batch holds is not new to the reader: they
 * scrolled away from it and back, or it arrived in one piece after a dropped connection.
 */
const NEW_REPLY_MAX_CHARS = 1000;

export interface UseStreamingRevealOptions {
  /** Slowest pace, in milliseconds per character. Default: 10. */
  charDelayMs?: number;
}

/**
 * useStreamingReveal — smooths chunky batch text arrivals into a typed reveal.
 *
 * Accepts `fullText` (the complete buffered text so far) and returns the part of it to show.
 * Keep it mounted while `animated` turns on and off: text shown before then stays shown, and
 * only text that arrives while `animated` is on is typed. A large batch is typed faster than the
 * normal pace, so the reveal cannot fall further and further behind the agent.
 *
 * Returns `{ revealedText, isRevealing }`.
 */
export function useStreamingReveal(
  fullText: string,
  animated: boolean,
  options: UseStreamingRevealOptions = {}
): { revealedText: string; isRevealing: boolean } {
  const { charDelayMs = DEFAULT_CHAR_DELAY_MS } = options;
  const prefersReducedMotion = usePrefersReducedMotion();
  const shouldAnimate = animated && !prefersReducedMotion;
  const target = fullText.length;

  const [revealIndex, setRevealIndex] = useState(
    shouldAnimate && target <= NEW_REPLY_MAX_CHARS ? 0 : target
  );
  // Not animating, or the text shrank: all of it counts as shown. Adjusted during render rather
  // than in an effect, so the text is not parsed twice.
  if (shouldAnimate ? revealIndex > target : revealIndex !== target) setRevealIndex(target);

  const revealIndexRef = useRef(revealIndex);
  revealIndexRef.current = revealIndex;
  // Outlives one batch, so batches that arrive faster than the steps cannot hold them back.
  const lastStepRef = useRef<number | null>(null);
  const stepMsRef = useRef(MIN_STEP_MS);
  const isRevealing = shouldAnimate && revealIndex < target;

  useEffect(() => {
    if (!isRevealing) {
      lastStepRef.current = null;
      return;
    }
    let index = revealIndexRef.current;
    let lastStep = (lastStepRef.current ??= performance.now());
    const msPerChar = Math.min(charDelayMs, CATCH_UP_MS / (target - index));

    const tick = (now: number) => {
      const elapsed = now - lastStep;
      const due = elapsed >= stepMsRef.current;
      if (due) {
        const chars = Math.min(Math.floor(elapsed / msPerChar), target - index);
        index += chars;
        // Only the time these characters took: the rest counts toward the next step.
        lastStep += chars * msPerChar;
        lastStepRef.current = lastStep;
      }
      // Before the render below, whose effect cleanup may have to cancel it.
      if (index < target) frame = requestAnimationFrame(tick);
      if (due) {
        const started = performance.now();
        flushSync(() => setRevealIndex(index));
        const rest = REST_PER_STEP * (performance.now() - started);
        stepMsRef.current = Math.min(CATCH_UP_MS, Math.max(MIN_STEP_MS, rest));
      }
    };
    let frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [isRevealing, target, charDelayMs]);

  return { revealedText: isRevealing ? fullText.slice(0, revealIndex) : fullText, isRevealing };
}
