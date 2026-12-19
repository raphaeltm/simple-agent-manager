import type { InboxItem } from '@simple-agent-manager/shared';
import { type MouseEvent, useCallback, useDeferredValue, useMemo, useRef, useState } from 'react';

import {
  type BatchFilters,
  EMPTY_BATCH_FILTERS,
  type GroupBy,
  isFiltering,
  matchesBatchFilters,
} from './inbox-batch-model';

/**
 * The Inbox page's batch state: filters, grouping and the selection. The selection holds refs;
 * the selected items are always derived from what the list shows now, so an item answered or
 * archived elsewhere drops out of the selection by itself.
 *
 * `now` is the page's minute clock, so the age filter moves with it without re-rendering per
 * second.
 */
export function useInboxBatch(now: number) {
  const [filters, setFilters] = useState<BatchFilters>(EMPTY_BATCH_FILTERS);
  const [groupBy, setGroupBy] = useState<GroupBy>('none');
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [selectMode, setSelectMode] = useState(false);
  /** The last row toggled: where a Shift range starts. A ref keeps `toggle` stable. */
  const anchorRef = useRef<string | null>(null);
  const [includeLive, setIncludeLive] = useState(false);

  // Typing in the search box re-filters a deferred copy, so each keystroke stays responsive
  // while the list (up to `INBOX_LIST_MAX_ITEMS` rows) catches up.
  const query = useDeferredValue(filters.query);
  // Stable for a given filter set and minute, so the walk's order is not rebuilt every render.
  const matches = useMemo(() => {
    const applied = { ...filters, query };
    return isFiltering(applied)
      ? (item: InboxItem) => matchesBatchFilters(item, applied, now)
      : undefined;
  }, [filters, query, now]);

  const clearSelection = useCallback(() => {
    setSelected(new Set());
    setSelectMode(false);
    anchorRef.current = null;
    setIncludeLive(false);
  }, []);

  /**
   * Toggle `members` (one item, or a whole stack). With Shift, select everything between the last
   * toggled row and this one in `order`, the list as shown.
   */
  const toggle = useCallback(
    (members: readonly InboxItem[], event: MouseEvent | null, order: readonly InboxItem[]) => {
      const first = members[0];
      if (!first) return;
      // Read before the update: React runs the updater later, after the anchor below moves.
      const anchor = anchorRef.current;
      setSelected((current) => {
        const next = new Set(current);
        const from = anchor ? order.findIndex((item) => item.ref === anchor) : -1;
        const to = order.findIndex((item) => item.ref === first.ref);
        if (event?.shiftKey && from >= 0 && to >= 0) {
          const last = order.findIndex((item) => item.ref === members[members.length - 1]?.ref);
          const [start, end] = from < to ? [from, Math.max(to, last)] : [to, from];
          for (const item of order.slice(start, end + 1)) next.add(item.ref);
          return next;
        }
        const allOn = members.every((item) => next.has(item.ref));
        for (const item of members) {
          if (allOn) next.delete(item.ref);
          else next.add(item.ref);
        }
        return next;
      });
      anchorRef.current = first.ref;
    },
    []
  );

  /** A group's select-all: add or remove all of `items`. */
  const setMany = useCallback((items: readonly InboxItem[], on: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      for (const item of items) {
        if (on) next.add(item.ref);
        else next.delete(item.ref);
      }
      return next;
    });
  }, []);

  /** Every filter and the search: the empty "Nothing matches" state's way out. */
  const clearFilters = useCallback(() => setFilters(EMPTY_BATCH_FILTERS), []);

  const selectOnly = useCallback((items: readonly InboxItem[]) => {
    setSelected(new Set(items.map((item) => item.ref)));
    anchorRef.current = null;
  }, []);

  return {
    filters,
    setFilters,
    groupBy,
    setGroupBy,
    matches,
    selected,
    selectMode,
    setSelectMode,
    includeLive,
    setIncludeLive,
    toggle,
    setMany,
    selectOnly,
    clearSelection,
    clearFilters,
  };
}

export type InboxBatch = ReturnType<typeof useInboxBatch>;
