import { type RefObject, useEffect, useRef, useState } from 'react';

import { inboxEnvInt } from './inbox-env';
import { findConversationTurn, holdOpeningTurn } from './inbox-opening-scroll';
import { INBOX_RESPONSE_AUTO_PAGES } from './useInboxConversation';

/** A request to bring one turn of the conversation into view ("Files in this item"). */
export interface InboxEntryJump {
  /** The turn's key (`data-entry-key`); null is the ask at the top. */
  key: string | null;
  /** Changes with every request, so the same turn can be asked for twice. */
  seq: number;
  /** What is being shown, for the announcement ("the message with Report.pdf"). */
  label: string;
}

const DEFAULT_INBOX_JUMP_HIGHLIGHT_MS = 2_500;
/** How long the turn a reader jumped to stays marked. */
const JUMP_HIGHLIGHT_MS = inboxEnvInt(
  import.meta.env.VITE_INBOX_JUMP_HIGHLIGHT_MS,
  DEFAULT_INBOX_JUMP_HIGHLIGHT_MS
);

/** What `highlight` holds when the turn jumped to is the ask; turn keys are `kind:id`. */
export const ASK_JUMP_HIGHLIGHT = 'ask';

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Bring the turn of `jump` into view, mark it for a moment and move focus to it, so the next
 * Tab continues from the message and a screen reader reads it.
 *
 * A turn that is not on the page yet is waited for while a page is being read, then more pages
 * are read for it: at most `INBOX_RESPONSE_AUTO_PAGES` for one jump, the bound the conversation
 * already uses to reach its newest response. Past that, or when a page cannot be read, the jump
 * ends at "Show more of the conversation" and says why, instead of reading without end or
 * waiting on a page that never comes.
 *
 * `hold` is the conversation's one scroll hold (`holdOpeningTurn`): a jump takes it over from
 * the opening turn, so two turns are never held at once.
 */
export function useInboxEntryJump(
  threadRef: RefObject<HTMLElement | null>,
  jump: InboxEntryJump | null,
  thread: {
    /** Changes when a page arrives: the turn is looked for again. */
    entries: unknown;
    hasMore: boolean;
    loadingMore: boolean;
    /** Set when the last page read failed. */
    loadError: unknown;
    /** False while a page that may hold the turn is still being read. */
    settled: boolean;
    loadMore: () => void;
  },
  hold: RefObject<(() => void) | null>
): { highlight: string | null; announcement: string } {
  const handled = useRef(0);
  const reading = useRef({ seq: 0, pages: 0 });
  const [highlight, setHighlight] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const pendingAnnouncement = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(pendingAnnouncement.current), []);
  // The newest `loadMore` without making its identity a reason to look again.
  const loadMore = useRef(thread.loadMore);
  useEffect(() => {
    loadMore.current = thread.loadMore;
  });
  const { entries, hasMore, loadingMore, loadError, settled } = thread;
  useEffect(() => {
    if (!jump || handled.current === jump.seq) return;
    const root = threadRef.current;
    if (!root) return;
    if (reading.current.seq !== jump.seq) reading.current = { seq: jump.seq, pages: 0 };
    const finish = (target: HTMLElement | null, found: boolean, said: string) => {
      handled.current = jump.seq;
      hold.current?.();
      hold.current = null;
      if (target && found) hold.current = holdOpeningTurn(root, target);
      else target?.scrollIntoView?.({ block: 'start' });
      target?.focus({ preventScroll: true });
      setHighlight(found ? (jump.key ?? ASK_JUMP_HIGHLIGHT) : null);
      // A status region is read out when its text changes: empty it first, so showing the same
      // message twice is announced twice.
      setAnnouncement('');
      clearTimeout(pendingAnnouncement.current);
      pendingAnnouncement.current = setTimeout(() => setAnnouncement(said), 0);
    };
    const turn = findConversationTurn(root, jump.key);
    if (turn) return finish(turn, true, `Showing ${jump.label}.`);
    const showMore = root.querySelector<HTMLElement>('[data-show-more]');
    if (loadError)
      return finish(
        showMore,
        false,
        `Could not load more of the conversation to reach ${jump.label}.`
      );
    // A page is on its way: look again when it lands.
    if (loadingMore || !settled) return;
    if (hasMore && reading.current.pages < INBOX_RESPONSE_AUTO_PAGES) {
      reading.current.pages += 1;
      loadMore.current();
      return;
    }
    finish(
      showMore,
      false,
      hasMore
        ? `${sentence(jump.label)} is further back. Show more of the conversation to reach it.`
        : `Could not find ${jump.label} in the conversation.`
    );
  }, [jump, entries, hasMore, loadingMore, loadError, settled, threadRef, hold]);
  useEffect(() => {
    if (highlight === null) return;
    const timer = setTimeout(() => setHighlight(null), JUMP_HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [highlight, jump?.seq]);
  return { highlight, announcement };
}
