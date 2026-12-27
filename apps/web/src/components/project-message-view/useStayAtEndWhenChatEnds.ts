import { type RefObject, useCallback, useEffect, useRef } from 'react';

/** The list needs a moment to scroll to a new message; until then it is not "away from the end". */
const STILL_AT_END_MS = 2000;
/** The panes of an ended chat (its composer, its saved work) appear within this time. */
const SETTLE_MS = 3000;

/**
 * Keeps the newest message in view when a chat ends in front of someone who is reading it. The
 * reason is the newest message, and an ended chat leaves less room for the conversation, so the
 * reason would otherwise end up below the edge. A reader who scrolled up keeps their place.
 *
 * `reasonUnseen`: SAM ended the chat, and its reason is the newest message of a reader who never
 * scrolled up. They see it even when the list is away from the end, because a chat can open there
 * when its newest message is taller than the screen.
 *
 * Returns the function that takes the list's own "at the end" reports.
 */
export function useStayAtEndWhenChatEnds(
  ended: boolean,
  reasonUnseen: boolean,
  logRef: RefObject<HTMLElement | null>,
  scrollToEnd: () => void
): (atEnd: boolean) => void {
  const leftEndAt = useRef<number | null>(null);
  const wasEnded = useRef(ended);
  const scroll = useRef(scrollToEnd);
  const showReason = useRef(reasonUnseen);
  useEffect(() => {
    scroll.current = scrollToEnd;
    showReason.current = reasonUnseen;
  }, [scrollToEnd, reasonUnseen]);

  useEffect(() => {
    const endsNow = ended && !wasEnded.current;
    wasEnded.current = ended;
    const log = logRef.current;
    const left = leftEndAt.current;
    const atEnd = left === null || Date.now() - left <= STILL_AT_END_MS;
    if (!endsNow || !log || !(atEnd || showReason.current)) return;

    const observer = new ResizeObserver(() => scroll.current());
    observer.observe(log);
    // The rows can still change their height after the list was scrolled.
    const rows = log.querySelector('[data-testid="virtuoso-item-list"]');
    if (rows) observer.observe(rows);
    const stop = () => observer.disconnect();
    // The reader takes over as soon as they scroll.
    log.addEventListener('wheel', stop, { once: true, passive: true });
    log.addEventListener('touchmove', stop, { once: true, passive: true });
    const timer = setTimeout(stop, SETTLE_MS);
    return () => {
      stop();
      clearTimeout(timer);
      log.removeEventListener('wheel', stop);
      log.removeEventListener('touchmove', stop);
    };
  }, [ended, logRef]);

  return useCallback((atEnd: boolean) => {
    leftEndAt.current = atEnd ? null : Date.now();
  }, []);
}
