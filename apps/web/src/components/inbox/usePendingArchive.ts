import type { InboxItem } from '@simple-agent-manager/shared';
import { useCallback, useEffect, useRef, useState } from 'react';

import { archiveInboxItem } from '../../lib/api';

function envInt(value: string | undefined, fallback: number, min: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

/**
 * How long an archive can be undone before it is sent. Archive closes the item (a secret request
 * as declined, an approval as denied), so a slip of the thumb must be recoverable. Override with
 * VITE_INBOX_ARCHIVE_UNDO_MS.
 */
const DEFAULT_INBOX_ARCHIVE_UNDO_MS = 5_000;
export const INBOX_ARCHIVE_UNDO_MS = envInt(
  import.meta.env.VITE_INBOX_ARCHIVE_UNDO_MS,
  DEFAULT_INBOX_ARCHIVE_UNDO_MS,
  0
);

/**
 * How many archive requests a batch keeps in flight. Each item goes through its own archive route
 * (its own authorization and store), so a batch is many small requests: 4 at a time sends ~500
 * items in well under a minute without flooding the Worker. Override with
 * VITE_INBOX_ARCHIVE_CONCURRENCY.
 */
const DEFAULT_INBOX_ARCHIVE_CONCURRENCY = 4;
export const INBOX_ARCHIVE_CONCURRENCY = envInt(
  import.meta.env.VITE_INBOX_ARCHIVE_CONCURRENCY,
  DEFAULT_INBOX_ARCHIVE_CONCURRENCY,
  1
);

interface PendingBatch {
  items: InboxItem[];
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Archive with an Undo window, for one item or a batch. `schedule` hides nothing itself: the
 * caller hides the items and shows the receipt. The requests are sent when the window ends, when
 * another archive is scheduled, when the page unmounts (navigation), or when the tab is hidden
 * (`visibilitychange`) or closed (`pagehide`). A timed send keeps `INBOX_ARCHIVE_CONCURRENCY`
 * requests in flight; a send from a closing page fires them all at once with `keepalive`, because
 * nothing would be left to start the next one.
 */
export function usePendingArchive({
  onSent,
  onFailed,
}: {
  onSent: (item: InboxItem) => void;
  onFailed: (item: InboxItem, error: unknown) => void;
}) {
  const pendingRef = useRef<PendingBatch | null>(null);
  const [pending, setPending] = useState<readonly InboxItem[] | null>(null);
  const callbacks = useRef({ onSent, onFailed });
  callbacks.current = { onSent, onFailed };
  const mountedRef = useRef(true);

  const sendOne = useCallback(
    (item: InboxItem, keepalive: boolean) =>
      archiveInboxItem(item.projectId, item.ref, { keepalive }).then(
        () => callbacks.current.onSent(item),
        (error: unknown) => {
          if (mountedRef.current) callbacks.current.onFailed(item, error);
          else
            console.error('Inbox archive failed after leaving the page', {
              ref: item.ref,
              error,
            });
        }
      ),
    []
  );

  const send = useCallback(
    (items: readonly InboxItem[], keepalive: boolean) => {
      if (keepalive) {
        for (const item of items) void sendOne(item, true);
        return;
      }
      const queue = [...items];
      const worker = async () => {
        for (let next = queue.shift(); next; next = queue.shift()) await sendOne(next, false);
      };
      for (let i = 0; i < Math.min(INBOX_ARCHIVE_CONCURRENCY, queue.length); i += 1) void worker();
    },
    [sendOne]
  );

  const flush = useCallback(
    (keepalive: boolean) => {
      const current = pendingRef.current;
      if (!current) return;
      clearTimeout(current.timer);
      pendingRef.current = null;
      if (mountedRef.current) setPending(null);
      send(current.items, keepalive);
    },
    [send]
  );

  const schedule = useCallback(
    (items: readonly InboxItem[]) => {
      if (items.length === 0) return;
      flush(false);
      const timer = setTimeout(() => flush(false), INBOX_ARCHIVE_UNDO_MS);
      pendingRef.current = { items: [...items], timer };
      setPending(items);
    },
    [flush]
  );

  /** Cancel the pending archive; returns the items so the caller can show them again. */
  const undo = useCallback((): InboxItem[] | null => {
    const current = pendingRef.current;
    if (!current) return null;
    clearTimeout(current.timer);
    pendingRef.current = null;
    setPending(null);
    return current.items;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const onPageHide = () => flush(true);
    // A phone may kill a backgrounded tab without a pagehide, so a hidden tab sends it too.
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush(true);
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      mountedRef.current = false;
      flush(true);
    };
  }, [flush]);

  return { pending, schedule, undo };
}
