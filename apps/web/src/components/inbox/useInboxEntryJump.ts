import { type RefObject, useEffect, useRef, useState } from 'react';

import { inboxEnvInt } from './inbox-env';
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

/** The control that reads more of the conversation; where a jump stops when it finds nothing. */
export const SHOW_MORE_TEST_ID = 'inbox-show-more';

function findTurn(thread: HTMLElement, key: string | null): HTMLElement | null {
  if (key === null) return thread.querySelector<HTMLElement>('[data-testid="inbox-ask"]');
  for (const turn of thread.querySelectorAll<HTMLElement>('[data-entry-key]'))
    if (turn.dataset.entryKey === key) return turn;
  return null;
}

/**
 * Bring the turn of `jump` into view. A turn that is not on the page yet is waited for while a
 * page is being read, then more pages are read for it: at most `INBOX_RESPONSE_AUTO_PAGES`, the
 * bound the conversation already uses to reach its newest response. Past that the view stops at
 * "Show more of the conversation" instead of reading without end.
 *
 * Returns the key of the turn to mark for a moment (`ASK_JUMP_HIGHLIGHT` for the ask), and a
 * line for the status region.
 */
export function useInboxEntryJump(
  threadRef: RefObject<HTMLElement | null>,
  jump: InboxEntryJump | null,
  thread: {
    /** Changes when a page arrives: the turn is looked for again. */
    entries: unknown;
    hasMore: boolean;
    loadingMore: boolean;
    settled: boolean;
    loadMore: () => void;
  }
): { highlight: string | null; announcement: string } {
  const handled = useRef(0);
  const attempts = useRef(0);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  // The newest `loadMore` without making its identity a reason to look again.
  const loadMore = useRef(thread.loadMore);
  useEffect(() => {
    loadMore.current = thread.loadMore;
  });
  const { entries, hasMore, loadingMore, settled } = thread;
  useEffect(() => {
    if (!jump || handled.current === jump.seq) return;
    const root = threadRef.current;
    if (!root) return;
    const finish = (target: HTMLElement | null, found: boolean) => {
      handled.current = jump.seq;
      attempts.current = 0;
      target?.scrollIntoView?.({ block: 'start' });
      setHighlight(found ? (jump.key ?? ASK_JUMP_HIGHLIGHT) : null);
      setAnnouncement(
        found
          ? `Showing ${jump.label}.`
          : `${jump.label} is further back. Show more of the conversation to reach it.`
      );
    };
    const turn = findTurn(root, jump.key);
    if (turn) return finish(turn, true);
    // A page is on its way: look again when it lands.
    if (loadingMore || !settled) return;
    if (hasMore && attempts.current < INBOX_RESPONSE_AUTO_PAGES) {
      attempts.current += 1;
      loadMore.current();
      return;
    }
    finish(root.querySelector<HTMLElement>(`[data-testid="${SHOW_MORE_TEST_ID}"]`), false);
  }, [jump, entries, hasMore, loadingMore, settled, threadRef]);
  useEffect(() => {
    if (highlight === null) return;
    const timer = setTimeout(() => setHighlight(null), JUMP_HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [highlight, jump?.seq]);
  return { highlight, announcement };
}
