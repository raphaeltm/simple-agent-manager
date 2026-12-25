import { useEffect, useRef, useState } from 'react';

import { INBOX_RESPONSE_AUTO_PAGES } from './useInboxConversation';

/**
 * While a file of the conversation is open, read the turns not loaded yet, so paging back
 * reaches the files sent with them and "3 of 9" counts them. Bounded as the conversation's
 * other automatic reads are; past the bound, or after a failed read, the count says there may be
 * more ("3 of 9+") and "Show more" stays on the page.
 * Returns what to call when a file opens or closes (`FileGalleryScope`).
 */
export function useInboxGalleryPages(thread: {
  /** Changes when a page arrives. */
  entries: unknown;
  hasMore: boolean;
  loadingMore: boolean;
  loadError: unknown;
  /** False while the conversation is reading pages of its own. */
  settled: boolean;
  loadMore: () => void;
}): (open: boolean) => void {
  const [viewing, setViewing] = useState(false);
  const pages = useRef(0);
  const loadMore = useRef(thread.loadMore);
  useEffect(() => {
    loadMore.current = thread.loadMore;
  });
  const { entries, hasMore, loadingMore, loadError, settled } = thread;
  useEffect(() => {
    if (!viewing || !hasMore || loadingMore || loadError || !settled) return;
    if (pages.current >= INBOX_RESPONSE_AUTO_PAGES) return;
    pages.current += 1;
    loadMore.current();
  }, [viewing, entries, hasMore, loadingMore, loadError, settled]);
  return setViewing;
}
