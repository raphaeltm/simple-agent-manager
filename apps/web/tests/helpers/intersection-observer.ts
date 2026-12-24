import { act } from '@testing-library/react';
import { vi } from 'vitest';

type Callback = (
  entries: { isIntersecting: boolean; target: Element }[],
  observer: unknown
) => void;

/**
 * Replaces IntersectionObserver with one the test drives. jsdom has none, and without one every
 * element counts as on screen, so a test of "nothing is read until the card is on screen" needs
 * this to say when that is. Undone by `vi.unstubAllGlobals()`.
 */
export function installIntersectionObserver() {
  const observers = new Set<FakeObserver>();
  class FakeObserver {
    readonly elements = new Set<Element>();
    constructor(readonly callback: Callback) {
      observers.add(this);
    }
    observe(element: Element) {
      this.elements.add(element);
    }
    unobserve(element: Element) {
      this.elements.delete(element);
    }
    disconnect() {
      this.elements.clear();
      observers.delete(this);
    }
    takeRecords() {
      return [];
    }
  }
  vi.stubGlobal('IntersectionObserver', FakeObserver);
  return {
    /** How many elements are waiting to come on screen. */
    watching: () => [...observers].reduce((sum, observer) => sum + observer.elements.size, 0),
    /** Scrolls every watched element (inside `within`, when given) onto the screen. */
    reveal(within?: Element) {
      act(() => {
        for (const observer of [...observers]) {
          const targets = [...observer.elements].filter(
            (element) => !within || within.contains(element)
          );
          if (targets.length > 0)
            observer.callback(
              targets.map((target) => ({ isIntersecting: true, target })),
              observer
            );
        }
      });
    },
    /** Reports the watched elements as still off screen. */
    reportOffScreen() {
      act(() => {
        for (const observer of [...observers])
          observer.callback(
            [...observer.elements].map((target) => ({ isIntersecting: false, target })),
            observer
          );
      });
    },
  };
}
