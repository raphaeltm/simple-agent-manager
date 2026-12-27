import {
  type KeyboardEvent,
  type PointerEvent,
  type TouchEvent,
  type UIEvent,
  useMemo,
  useRef,
  useState,
  type WheelEvent,
} from 'react';

/** Keys that scroll a focused conversation toward older messages. */
const SCROLL_UP_KEYS: ReadonlySet<string> = new Set(['ArrowUp', 'PageUp', 'Home']);
/** Finger travel toward the bottom of the screen that counts as swiping back through history. */
const SWIPE_UP_THRESHOLD_PX = 10;

/**
 * Whether the reader has scrolled toward older messages in this chat: a wheel or trackpad scroll
 * up, a swipe down, a key that scrolls up, or the scrollbar pulled up. Only the reader's own input
 * counts. The list's position does not, because a chat can open away from the bottom when its
 * newest message is taller than the screen.
 *
 * `onScrollUp` hears of every such scroll, and must keep its identity.
 */
export function useReaderScrolledUp(onScrollUp: () => void) {
  const [scrolledUp, setScrolledUp] = useState(false);
  const touchStartY = useRef<number | null>(null);
  /** The list's position while the reader holds its scrollbar. */
  const heldAt = useRef<number | null>(null);
  const handlers = useMemo(() => {
    const up = () => {
      setScrolledUp(true);
      onScrollUp();
    };
    const release = () => {
      heldAt.current = null;
    };
    return {
      onWheel: (event: WheelEvent<HTMLDivElement>) => {
        if (event.deltaY < 0) up();
      },
      onTouchStart: (event: TouchEvent<HTMLDivElement>) => {
        touchStartY.current = event.touches[0]?.clientY ?? null;
      },
      onTouchMove: (event: TouchEvent<HTMLDivElement>) => {
        const startY = touchStartY.current;
        const y = event.touches[0]?.clientY;
        if (startY !== null && y !== undefined && y - startY > SWIPE_UP_THRESHOLD_PX) up();
      },
      onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
        if (SCROLL_UP_KEYS.has(event.key)) up();
      },
      // A press on the scrollbar is a press on the scroller itself: its rows cover the rest.
      onPointerDown: ({ target }: PointerEvent<HTMLDivElement>) => {
        const onScrollbar =
          target instanceof HTMLElement && target.hasAttribute('data-virtuoso-scroller');
        heldAt.current = onScrollbar ? target.scrollTop : null;
      },
      onPointerUp: release,
      // Not every browser reports the release of a scrollbar.
      onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
        if (event.buttons === 0) release();
      },
      onScrollCapture: ({ target }: UIEvent<HTMLDivElement>) => {
        if (heldAt.current === null || !(target instanceof HTMLElement)) return;
        if (target.scrollTop < heldAt.current) up();
        heldAt.current = target.scrollTop;
      },
    };
  }, [onScrollUp]);
  return [scrolledUp, handlers] as const;
}
