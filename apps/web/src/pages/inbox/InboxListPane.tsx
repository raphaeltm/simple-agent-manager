import type { InboxItem } from '@simple-agent-manager/shared';
import { Button, Spinner } from '@simple-agent-manager/ui';
import { CheckSquare } from 'lucide-react';
import { useMemo } from 'react';

import {
  type BatchFacets,
  buildCleanupSuggestions,
  isFiltering,
} from '../../components/inbox/inbox-batch-model';
import { InboxBatchFilters } from '../../components/inbox/InboxBatchFilters';
import { InboxBatchList, InboxCleanupStrip } from '../../components/inbox/InboxBatchList';
import { InboxEmptyState } from '../../components/inbox/InboxRow';
import { InboxUpdatesList } from '../../components/inbox/InboxUpdatesList';
import type { InboxBatch } from '../../components/inbox/useInboxBatch';
import type { InboxWalk } from './InboxItemPane';

/**
 * The Inbox list pane: batch filters, the count with Select all, one-tap cleanups and the list
 * (task 2026-12-07-inbox-batch-triage). Updates keeps its own list.
 */
export function InboxListPane({
  walk,
  batch,
  facets,
  showProject,
  projectId,
  now,
  isMobile,
  selectable,
  selecting,
  selectedCount,
  onOpenFilters,
  onArchiveGroup,
}: {
  walk: InboxWalk;
  batch: InboxBatch;
  facets: BatchFacets;
  showProject: boolean;
  projectId: string | null;
  now: number;
  isMobile: boolean;
  selectable: boolean;
  selecting: boolean;
  selectedCount: number;
  onOpenFilters: () => void;
  onArchiveGroup: (items: readonly InboxItem[]) => void;
}) {
  const filtering = isFiltering(batch.filters);
  const suggestions = useMemo(
    () =>
      selectable && !filtering && walk.view === 'needs_you'
        ? buildCleanupSuggestions(walk.order, now)
        : [],
    [selectable, filtering, walk.view, walk.order, now]
  );

  if (walk.view === 'updates')
    return <InboxUpdatesList projectId={projectId} showProject={showProject} now={now} />;
  const { list } = walk;
  if (!list.loaded) {
    return list.error ? (
      <div role="alert" className="flex flex-col items-start gap-2 px-4 py-6">
        <p className="m-0 text-sm text-danger-fg [overflow-wrap:anywhere]">
          Could not load the inbox: {list.error.message}
        </p>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => void list.refetch()}
          className="min-h-11"
        >
          Retry
        </Button>
      </div>
    ) : (
      <div className="flex justify-center py-10" role="status" aria-label="Loading inbox">
        <Spinner size="sm" />
      </div>
    );
  }

  const shown = walk.order;
  const allSelected = shown.length > 0 && selectedCount === shown.length;
  const empty = shown.length === 0;
  return (
    <>
      {(walk.available.length > 0 || filtering) && (
        <div className="flex shrink-0 flex-col gap-1 border-b border-[var(--sam-hairline)] p-3 pb-1">
          <InboxBatchFilters
            filters={batch.filters}
            setFilters={batch.setFilters}
            facets={facets}
            groupBy={batch.groupBy}
            setGroupBy={batch.setGroupBy}
            showProject={showProject}
            isMobile={isMobile}
            onOpenSheet={onOpenFilters}
          />
          <div className="flex min-h-11 items-center justify-between gap-2 px-1 text-xs text-fg-muted sm:min-h-9">
            <span aria-live="polite">
              {/* Under Archived the view is otherwise named only by the pressed icon chip below lg. */}
              {walk.view === 'archived' && 'Archived · '}
              {filtering
                ? `${shown.length} of ${walk.available.length} match`
                : `${shown.length} item${shown.length === 1 ? '' : 's'}`}
              {walk.capped && ` · first ${walk.itemLimit} loaded`}
            </span>
            {selectable && !empty && (
              <span className="flex items-center gap-1">
                {(selecting || !isMobile) && (
                  <button
                    type="button"
                    onClick={() => (allSelected ? batch.clearSelection() : batch.selectOnly(shown))}
                    className="min-h-11 cursor-pointer border-0 bg-transparent px-2 font-medium text-accent sm:min-h-9"
                  >
                    {allSelected ? 'Select none' : `Select all ${shown.length}`}
                  </button>
                )}
                {isMobile && (
                  <button
                    type="button"
                    aria-pressed={selecting}
                    onClick={() => (selecting ? batch.clearSelection() : batch.setSelectMode(true))}
                    className={`flex h-11 cursor-pointer items-center gap-1.5 rounded-full border-0 px-3 text-[13px] ${selecting ? 'sam-raised font-medium text-fg-primary' : 'sam-well text-fg-muted'}`}
                  >
                    <CheckSquare size={14} aria-hidden="true" /> {selecting ? 'Done' : 'Select'}
                  </button>
                )}
              </span>
            )}
          </div>
        </div>
      )}
      <div
        className={`relative flex min-h-0 flex-1 flex-col overflow-y-auto ${isMobile && selecting ? 'pb-24' : ''}`}
      >
        {/* Stays while selecting: removing it would pull the rows up under the thumb. */}
        <InboxCleanupStrip
          suggestions={suggestions}
          onPick={(suggestion) => batch.selectOnly(suggestion.items)}
        />
        {empty ? (
          filtering ? (
            <div className="flex flex-col items-center gap-2 px-6 py-14 text-center" role="status">
              <p className="m-0 text-[15px] font-semibold text-fg-primary">
                Nothing matches these filters
              </p>
              <button
                type="button"
                onClick={() => batch.clearFilters()}
                className="min-h-11 cursor-pointer border-0 bg-transparent px-2 text-sm text-accent"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <InboxEmptyState
              view={walk.view}
              onShowUpdates={walk.view === 'needs_you' ? () => walk.setView('updates') : undefined}
            />
          )
        ) : (
          <InboxBatchList
            order={shown}
            groupBy={batch.groupBy}
            selectable={selectable}
            selected={batch.selected}
            selecting={selecting}
            openRef={walk.selectedRef}
            showProject={showProject}
            now={now}
            onOpen={walk.open}
            onToggle={batch.toggle}
            onSetMany={batch.setMany}
            onArchiveGroup={onArchiveGroup}
          />
        )}
        {(walk.capped || (list.hasNextPage && list.isFetchNextPageError)) && (
          <div className="flex justify-center pb-3">
            <button
              type="button"
              onClick={() => (walk.capped ? walk.loadMore() : void list.fetchNextPage())}
              disabled={list.isFetchingNextPage}
              className="min-h-11 cursor-pointer border-0 bg-transparent px-3 text-sm text-accent disabled:opacity-60"
            >
              {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
            </button>
          </div>
        )}
      </div>
    </>
  );
}
