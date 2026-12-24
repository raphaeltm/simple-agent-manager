import { useCallback, useEffect, useRef, useState } from 'react';

/** How far off screen a card starts reading, so its picture is there on arrival. */
const NEAR_VIEWPORT_MARGIN = '200px';

/**
 * `rootMargin` widens the viewport only. A card inside a scrolling pane (the inbox thread, the
 * chat) is clipped by that pane first, and `scrollMargin` is what widens it. A browser without
 * `scrollMargin` ignores it: there a card starts reading as it enters the pane.
 */
const NEAR_SCREEN: IntersectionObserverInit & { scrollMargin: string } = {
  rootMargin: NEAR_VIEWPORT_MARGIN,
  scrollMargin: NEAR_VIEWPORT_MARGIN,
};

/**
 * Whether an element has been on screen (or close to it). It latches: a card that has started
 * reading its file keeps what it read when it scrolls away again.
 *
 * Returns a ref callback for the element and the flag. A browser without IntersectionObserver
 * counts every element as on screen.
 */
export function useInView<T extends Element>(): [(node: T | null) => void, boolean] {
  const [node, setNode] = useState<T | null>(null);
  const [seen, setSeen] = useState(false);
  const seenRef = useRef(false);

  useEffect(() => {
    if (!node || seenRef.current) return;
    if (typeof IntersectionObserver === 'undefined') {
      seenRef.current = true;
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seenRef.current = true;
      setSeen(true);
      observer.disconnect();
    }, NEAR_SCREEN);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);

  const ref = useCallback((next: T | null) => setNode(next), []);
  return [ref, seen];
}
