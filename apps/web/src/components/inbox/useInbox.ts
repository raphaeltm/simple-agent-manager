import type { InboxFilter, InboxItem } from '@simple-agent-manager/shared';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import {
  inboxCountQueryOptions,
  inboxItemQueryOptions,
  inboxListQueryOptions,
  inboxQueryKeys,
  projectOverviewQueryKeys,
} from '../../lib/query-options';
import { isRenderableInboxItem } from './inbox-model';

/**
 * Reusable inbox hooks (slice C). A later slice puts "Needs you" on the Project Overview with
 * `useInboxList(projectId, 'needs_you')` and `useInboxCount(projectId)`.
 */

/** Badge counts: `projectId` null counts every project. */
export function useInboxCount(projectId: string | null) {
  const scope = useQueryScope();
  const queryClient = useQueryClient();
  const query = useQuery(inboxCountQueryOptions(scope, projectId));
  const nextReplyCheckInMs = query.data?.nextReplyCheckInMs;
  // One deadline-driven refresh, even when the pending item is hidden from the open list.
  // The server supplies a duration so browser clock skew cannot fire early or postpone it.
  // A fresh response re-arms even when its duration repeats; elapsed deadlines are omitted.
  useEffect(() => {
    if (typeof nextReplyCheckInMs !== 'number' || !Number.isFinite(nextReplyCheckInMs)) return;
    const timer = setTimeout(
      () => {
        void queryClient.invalidateQueries({ queryKey: inboxQueryKeys.all(scope) });
      },
      nextReplyCheckInMs > 0
        ? nextReplyCheckInMs
        : INBOX_WITH_AGENT_REFRESH_MS || DEFAULT_INBOX_WITH_AGENT_REFRESH_MS
    );
    return () => clearTimeout(timer);
  }, [nextReplyCheckInMs, query.dataUpdatedAt, queryClient, scope]);
  return query;
}

/** One list, every loaded page flattened. Refetches keep the previous items on screen. */
export function useInboxList(
  projectId: string | null,
  filter: InboxFilter,
  enabled = true,
  pageSize?: number
) {
  const scope = useQueryScope();
  const query = useInfiniteQuery({
    ...inboxListQueryOptions(scope, projectId, filter, pageSize),
    enabled: Boolean(scope) && enabled,
  });
  const items = useMemo<InboxItem[]>(() => {
    const seen = new Set<string>();
    const out: InboxItem[] = [];
    for (const page of query.data?.pages ?? []) {
      // A malformed page (proxy error body, API drift) reads as empty instead of crashing the shell.
      const pageItems: unknown = page?.items;
      if (!Array.isArray(pageItems)) continue;
      for (const item of pageItems) {
        if (!isRenderableInboxItem(item)) {
          console.warn('Dropping a malformed inbox row', {
            ref: (item as { ref?: unknown } | null)?.ref,
          });
          continue;
        }
        if (seen.has(item.ref)) continue;
        seen.add(item.ref);
        out.push(item);
      }
    }
    return out;
  }, [query.data]);
  return { ...query, items, loaded: query.data !== undefined };
}

/**
 * How often an open item that is with the agent re-reads its conversation, so the agent's
 * response shows without a reload even when no notification reaches this tab. Only while the
 * tab is visible (TanStack pauses intervals in the background). Override with
 * VITE_INBOX_WITH_AGENT_REFRESH_MS; 0 turns it off.
 */
const DEFAULT_INBOX_WITH_AGENT_REFRESH_MS = 30_000;
const configuredWithAgentMs = Number.parseInt(
  import.meta.env.VITE_INBOX_WITH_AGENT_REFRESH_MS ?? '',
  10
);
export const INBOX_WITH_AGENT_REFRESH_MS =
  Number.isFinite(configuredWithAgentMs) && configuredWithAgentMs >= 0
    ? configuredWithAgentMs
    : DEFAULT_INBOX_WITH_AGENT_REFRESH_MS;

/** One item with its transcript context. */
export function useInboxItem(projectId: string | null, ref: string | null) {
  const scope = useQueryScope();
  return useQuery({
    ...inboxItemQueryOptions(scope, projectId ?? '', ref ?? ''),
    enabled: Boolean(scope && projectId && ref),
    refetchInterval: (query) =>
      (query.state.data?.item.withAgent === true ||
        query.state.data?.item.latestReply?.deliveryState === 'pending') &&
      INBOX_WITH_AGENT_REFRESH_MS > 0
        ? INBOX_WITH_AGENT_REFRESH_MS
        : false,
  });
}

/**
 * Refetch every inbox list and count (after an answer or an archive), and the Project Overview's
 * read: whether a chat is paused on its person is part of it (Running now's "Paused on this"), so
 * coming back to the Overview after answering must not show the chat still waiting (slice F2).
 */
export function useInvalidateInbox() {
  const scope = useQueryScope();
  const queryClient = useQueryClient();
  return useCallback(() => {
    if (!scope) return;
    void queryClient.invalidateQueries({ queryKey: inboxQueryKeys.all(scope) });
    void queryClient.invalidateQueries({ queryKey: projectOverviewQueryKeys.all(scope) });
  }, [queryClient, scope]);
}

export { INBOX_ARCHIVE_UNDO_MS, usePendingArchive } from './usePendingArchive';
