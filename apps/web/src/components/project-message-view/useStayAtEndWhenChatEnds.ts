import { type RefObject, useCallback, useEffect, useRef } from 'react';

/** The list needs a moment to scroll to a new message; until then it is not "away from the end". */
const STILL_AT_END_MS = 2000;
/** The panes of an ended chat (its composer, its saved work) appear within this time. */
const SETTLE_MS = 3000;
/** What a reader does to move the list, or to use what is in it. A scrollbar sends `pointerdown`. */
const READER_INPUT = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;

/**
 * Keeps the newest message in view when a chat ends in front of someone who is reading it. The
 * reason is the newest message, and an ended chat leaves less room for the conversation, so the
 * reason would otherwise end up below the edge. A reader who scrolled up keeps their place.
 *
 * `reasonIsNewest`: SAM ended the chat, and its reason is the newest message. Readers see it even
 * when the list is away from the end, because a chat can open there when its newest message is
 * taller than the screen. After a lost connection it can also arrive later than the end itself.
 *
 * Returns the functions that take the list's own "at the end" reports, and the reader's scrolls up.
 */
export function useStayAtEndWhenChatEnds(
  ended: boolean,
  reasonIsNewest: boolean,
  logRef: RefObject<HTMLElement | null>,
  scrollToEnd: () => void
) {
  const leftEndAt = useRef<number | null>(null);
  const readerLeftEnd = useRef(false);
  const wasEnded = useRef(ended);
  /** The chat ended in front of this reader, who has not used the list since. */
  const watching = useRef(false);
  const scroll = useRef(scrollToEnd);
  useEffect(() => {
    scroll.current = scrollToEnd;
  }, [scrollToEnd]);

  useEffect(() => {
    const endsNow = ended && !wasEnded.current;
    wasEnded.current = ended;
    if (endsNow || !ended) watching.current = endsNow;
    const log = logRef.current;
    if (!watching.current || !log) return;
    const observer = new ResizeObserver(() => scroll.current());
    // Any input counts from the moment the chat ends, also while its reason is still missing.
    const readerTakesOver = () => {
      watching.current = false;
      observer.disconnect();
    };
    for (const type of READER_INPUT) log.addEventListener(type, readerTakesOver, { passive: true });

    const left = leftEndAt.current;
    const onItsWay = endsNow && left !== null && Date.now() - left <= STILL_AT_END_MS;
    const follow = left === null || (!readerLeftEnd.current && (onItsWay || reasonIsNewest));
    if (follow) {
      observer.observe(log);
      // The rows can still change their height after the list was scrolled.
      const rows = log.querySelector('[data-testid="virtuoso-item-list"]');
      if (rows) observer.observe(rows);
    }
    const timer = setTimeout(() => observer.disconnect(), SETTLE_MS);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
      for (const type of READER_INPUT) log.removeEventListener(type, readerTakesOver);
    };
  }, [ended, reasonIsNewest, logRef]);

  const reportAtEnd = useCallback((atEnd: boolean) => {
    leftEndAt.current = atEnd ? null : Date.now();
    if (atEnd) readerLeftEnd.current = false;
  }, []);
  const reportScrollUp = useCallback(() => {
    readerLeftEnd.current = true;
  }, []);
  return { reportAtEnd, reportScrollUp };
}
