import type { InboxItem } from '@simple-agent-manager/shared';
import { useCallback, useEffect, useRef, useState } from 'react';

import { archiveInboxItem } from '../../lib/api';
import { inboxEnvInt } from './inbox-env';

/**
 * How long an archive can be undone before it is sent. Archive closes the item (a secret request
 * as declined, an approval as denied), so a slip of the thumb must be recoverable. Override with
 * VITE_INBOX_ARCHIVE_UNDO_MS.
 */
const DEFAULT_INBOX_ARCHIVE_UNDO_MS = 5_000;
export const INBOX_ARCHIVE_UNDO_MS = inboxEnvInt(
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
export const INBOX_ARCHIVE_CONCURRENCY = inboxEnvInt(
  import.meta.env.VITE_INBOX_ARCHIVE_CONCURRENCY,
  DEFAULT_INBOX_ARCHIVE_CONCURRENCY
);

/**
 * How many archives a closing page sends with `keepalive`. Browsers cap the keepalive requests a
 * page may leave behind (Chromium allows a few hundred per frame, and every engine caps the body
 * bytes), so a closing page sends this many with keepalive and starts the rest as ordinary
 * requests, which finish if the page lives long enough. One that never arrives leaves its item
 * open: it shows again next time, nothing is lost. Override with VITE_INBOX_ARCHIVE_KEEPALIVE_MAX.
 */
const DEFAULT_INBOX_ARCHIVE_KEEPALIVE_MAX = 100;
export const INBOX_ARCHIVE_KEEPALIVE_MAX = inboxEnvInt(
  import.meta.env.VITE_INBOX_ARCHIVE_KEEPALIVE_MAX,
  DEFAULT_INBOX_ARCHIVE_KEEPALIVE_MAX
);

interface PendingBatch {
  items: InboxItem[];
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Archive with an Undo window, for one item or a batch. `schedule` hides nothing itself: the
 * caller hides the items and shows the receipt. The requests start when the window ends, when
 * another archive is scheduled, when the page unmounts (navigation), or when the tab is hidden
 * (`visibilitychange`) or closed (`pagehide`).
 *
 * Sending: `INBOX_ARCHIVE_CONCURRENCY` requests in flight, the rest queued. A closing page takes
 * everything not yet started (the pending batch and the queue) and sends the first
 * `INBOX_ARCHIVE_KEEPALIVE_MAX` with `keepalive`. `onSettled` runs once when nothing is left in
 * flight, so a batch of 500 refreshes the inbox once, not 500 times.
 */
export function usePendingArchive({
  onSettled,
  onFailed,
}: {
  /**
   * Every started archive has finished (sent or failed). `stillPending` is the batch still in its
   * Undo window, read at that moment: it has not been sent.
   */
  onSettled: (stillPending: readonly InboxItem[]) => void;
  onFailed: (item: InboxItem, error: unknown) => void;
}) {
  const pendingRef = useRef<PendingBatch | null>(null);
  const [pending, setPending] = useState<readonly InboxItem[] | null>(null);
  const callbacks = useRef({ onSettled, onFailed });
  callbacks.current = { onSettled, onFailed };
  const mountedRef = useRef(true);
  const queueRef = useRef<InboxItem[]>([]);
  /** Every archive in flight, keepalive ones included: settled when it reaches 0. */
  const activeRef = useRef(0);
  /** Pool slots in use: only queued sends count against `INBOX_ARCHIVE_CONCURRENCY`. */
  const poolRef = useRef(0);

  /**
   * Work started since the last settle. Several requests can finish in one tick, and each then
   * sees nothing in flight; the flag makes only the first of them settle.
   */
  const busyRef = useRef(false);
  const settleIfIdle = useCallback(() => {
    if (!busyRef.current || activeRef.current > 0 || queueRef.current.length > 0) return;
    busyRef.current = false;
    callbacks.current.onSettled(pendingRef.current?.items ?? []);
  }, []);

  const sendOne = useCallback(async (item: InboxItem, keepalive: boolean) => {
    busyRef.current = true;
    activeRef.current += 1;
    try {
      await archiveInboxItem(item.projectId, item.ref, { keepalive });
    } catch (error) {
      if (mountedRef.current) callbacks.current.onFailed(item, error);
      else console.error('Inbox archive failed after leaving the page', { ref: item.ref, error });
    } finally {
      activeRef.current -= 1;
    }
  }, []);

  const pump = useCallback(() => {
    while (poolRef.current < INBOX_ARCHIVE_CONCURRENCY && queueRef.current.length > 0) {
      const item = queueRef.current.shift();
      if (!item) break;
      poolRef.current += 1;
      void sendOne(item, false).then(() => {
        poolRef.current -= 1;
        pump();
        settleIfIdle();
      });
    }
  }, [sendOne, settleIfIdle]);

  const flush = useCallback(
    (closing: boolean) => {
      const current = pendingRef.current;
      if (current) {
        clearTimeout(current.timer);
        pendingRef.current = null;
        if (mountedRef.current) setPending(null);
      }
      const items = current?.items ?? [];
      if (!closing) {
        if (items.length === 0) return;
        queueRef.current.push(...items);
        pump();
        return;
      }
      // Closing: nothing may wait for a free slot, so everything not yet started goes now.
      const all = [...items, ...queueRef.current.splice(0)];
      if (all.length === 0) return;
      const kept = all.slice(0, INBOX_ARCHIVE_KEEPALIVE_MAX);
      void Promise.allSettled(kept.map((item) => sendOne(item, true))).then(settleIfIdle);
      queueRef.current.push(...all.slice(INBOX_ARCHIVE_KEEPALIVE_MAX));
      pump();
    },
    [pump, sendOne, settleIfIdle]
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
