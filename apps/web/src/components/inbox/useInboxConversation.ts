import type { InboxConversation } from '@simple-agent-manager/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { inboxConversationQueryOptions } from '../../lib/query-options';
import { conversationEntries, nextConversationCursor } from './inbox-conversation-model';

/**
 * Pages read on their own to reach the newest agent response. Response pages run oldest first,
 * so an item with more responses than one page would otherwise put its answer buttons on an old
 * response. Override with VITE_INBOX_RESPONSE_AUTO_PAGES.
 */
const DEFAULT_INBOX_RESPONSE_AUTO_PAGES = 10;
const configuredAutoPages = Number.parseInt(
  import.meta.env.VITE_INBOX_RESPONSE_AUTO_PAGES ?? '',
  10
);
export const INBOX_RESPONSE_AUTO_PAGES =
  Number.isFinite(configuredAutoPages) && configuredAutoPages >= 0
    ? configuredAutoPages
    : DEFAULT_INBOX_RESPONSE_AUTO_PAGES;

/**
 * An item's conversation: the first page comes with the item read (`first`). When that page has
 * later responses, they are read straight away (bounded); each of those pages also brings the
 * next older replies and update notes, and the rest are read when the person asks for more.
 * Background refetches keep the merged turns on screen.
 *
 * A new reply or edit moves the first page, and with it the cursor the later pages start from,
 * so they are a new query. The pages already on screen are kept (`carried`) while the new ones
 * are read again, as far as it takes to cover them, and are dropped once they are.
 */
export function useInboxConversation({
  projectId,
  itemRef,
  first,
}: {
  projectId: string;
  itemRef: string;
  first: InboxConversation | null;
}) {
  const scope = useQueryScope();
  // Per item: the walk keys the item pane by ref, so a new item starts collapsed.
  const [wantMore, setWantMore] = useState(false);
  const from = nextConversationCursor(first);
  const followResponses =
    typeof first?.nextResponseCursor === 'number' && INBOX_RESPONSE_AUTO_PAGES > 0;
  const reading = wantMore || followResponses;
  const more = useInfiniteQuery({
    ...inboxConversationQueryOptions(scope, projectId, itemRef, from ?? {}, nextConversationCursor),
    enabled: Boolean(scope) && reading && from !== null,
  });
  const pages = more.data?.pages;
  const lastPage = pages?.[pages.length - 1];
  const responsesPending =
    followResponses &&
    (pages === undefined ||
      (typeof lastPage?.nextResponseCursor === 'number' &&
        pages.length < INBOX_RESPONSE_AUTO_PAGES));
  const { hasNextPage, isFetching, isFetchingNextPage, isError, fetchNextPage } = more;

  const cursorKey = from === null ? null : JSON.stringify(from);
  const [last, setLast] = useState({ cursorKey, first, pages });
  const [carried, setCarried] = useState<(InboxConversation | null)[] | null>(null);
  // State adjusted while rendering: React restarts the render before anything is committed, so
  // the turns never leave the page in between.
  if (last.cursorKey !== cursorKey || last.first !== first || last.pages !== pages) {
    if (last.cursorKey !== cursorKey && (carried !== null || (last.pages?.length ?? 0) > 0))
      setCarried([...(carried ?? []), ...(last.first ? [last.first] : []), ...(last.pages ?? [])]);
    setLast({ cursorKey, first, pages });
  }

  const live = useMemo(() => [first, ...(pages ?? [])], [first, pages]);
  const liveEntries = useMemo(() => conversationEntries(live), [live]);
  // Carried pages first: where both have a turn, the fresh copy is the one kept.
  const entries = useMemo(
    () => (carried ? conversationEntries([...carried, ...live]) : liveEntries),
    [carried, live, liveEntries]
  );
  const behind = carried !== null && entries.length > liveEntries.length;
  // Covered again, or there is nothing further to read: the carried pages have done their job.
  if (
    carried !== null &&
    (!behind || (pages !== undefined && !hasNextPage && !isFetching && !isError))
  )
    setCarried(null);

  const readNext =
    pages !== undefined &&
    hasNextPage &&
    !isFetchingNextPage &&
    !isError &&
    (responsesPending || behind);
  // `pages` is a dependency on purpose: one page's arrival and the next read's start can land in
  // one render, where `readNext` never turns false in between.
  useEffect(() => {
    if (readNext) void fetchNextPage();
  }, [fetchNextPage, pages, readNext]);
  const hasMore = from !== null && (!reading || isError || hasNextPage === true);
  const loadMore = () => {
    if (!wantMore) setWantMore(true);
    if (isError) void more.refetch();
    else if (reading && hasNextPage && !isFetchingNextPage) void fetchNextPage();
  };
  return {
    entries,
    hasMore,
    loadingMore: reading && (more.isLoading || isFetchingNextPage),
    loadError: more.error,
    loadMore,
    /** The newest response is known: no automatic page is still being read. */
    settled: first !== null && !(responsesPending && !isError),
  };
}
