import { useCallback, useEffect, useRef, useState } from 'react';

/** How far outside the viewport a card starts reading, so its picture is there on arrival. */
const NEAR_VIEWPORT_MARGIN = '200px';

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
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        seenRef.current = true;
        setSeen(true);
        observer.disconnect();
      },
      { rootMargin: NEAR_VIEWPORT_MARGIN }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);

  const ref = useCallback((next: T | null) => setNode(next), []);
  return [ref, seen];
}
