import type { InboxItem } from '@simple-agent-manager/shared';
import { Pane, Spinner } from '@simple-agent-manager/ui';
import { ArrowLeft } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';

import {
  buildBatchFacets,
  type BulkArchivePlan,
  planBulkArchive,
} from '../../components/inbox/inbox-batch-model';
import type { InboxView } from '../../components/inbox/inbox-model';
import { InboxBatchFilterSheet } from '../../components/inbox/InboxBatchFilterSheet';
import { InboxBatchSheet } from '../../components/inbox/InboxBatchSheet';
import { InboxFilterBar } from '../../components/inbox/InboxFilterBar';
import { InboxHelpButton } from '../../components/inbox/InboxHelpButton';
import { type InboxReceipt, InboxReceiptRegion } from '../../components/inbox/InboxItemView';
import {
  InboxSelectionBar,
  InboxSelectionSummary,
} from '../../components/inbox/InboxSelectionSummary';
import { useInboxUpdates } from '../../components/inbox/InboxUpdatesList';
import { useInboxCount } from '../../components/inbox/useInbox';
import { useInboxBatch } from '../../components/inbox/useInboxBatch';
import { useInboxWalk } from '../../components/inbox/useInboxWalk';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useMinuteClock } from '../../hooks/useMinuteClock';
import {
  INBOX_FROM_OVERVIEW,
  INBOX_FROM_PARAM,
  OVERVIEW_BEHIND_STATE,
  projectOverviewPath,
} from '../../lib/project-routes';
import { InboxItemPane } from './InboxItemPane';
import { InboxListPane } from './InboxListPane';

/**
 * An item opened from the project Overview's Needs you (`?from=overview`): Back goes to the
 * Overview, in-app, so the page is not reloaded and shows the reduced count from the shared inbox
 * queries. When this history entry sits right on top of the Overview's (`OVERVIEW_BEHIND_STATE`:
 * the Overview pushed it and the walk has only replaced it since), Back pops it; otherwise (a
 * second item opened from the list, a fresh tab) it replaces this entry with the Overview.
 */
function useReturnToOverview(projectId: string | null) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const fromOverview = Boolean(projectId) && params.get(INBOX_FROM_PARAM) === INBOX_FROM_OVERVIEW;
  const overviewBehind =
    (location.state as Record<string, unknown> | null)?.[OVERVIEW_BEHIND_STATE] === true;
  const returnToOverview = useCallback(() => {
    if (!projectId) return;
    if (overviewBehind) navigate(-1);
    else navigate(projectOverviewPath(projectId), { replace: true });
  }, [navigate, overviewBehind, projectId]);
  return { fromOverview, returnToOverview };
}

function NoItemPane({ receipt, loading }: { receipt: InboxReceipt | null; loading: boolean }) {
  return (
    <>
      <InboxReceiptRegion receipt={receipt} />
      <div className="m-auto px-6 text-center text-sm text-fg-muted">
        {loading ? <Spinner size="sm" /> : 'You are all caught up.'}
      </div>
    </>
  );
}

/**
 * The Inbox (spec idea 01M7G03ZCQ6TM6CMEYDRKQ8ST9 section 4.1), across every project
 * (`projectId` null) or for one project. Phone: the list, then an item full screen with previous
 * / next. Desktop: the list beside the open item. One DOM tree arranged by CSS, so crossing the
 * breakpoint never remounts the open item or its half-typed answer.
 */
export function InboxPage({
  projectId,
  projectName,
}: {
  projectId: string | null;
  projectName?: string;
}) {
  const isMobile = useIsMobile();
  const now = useMinuteClock();
  const batch = useInboxBatch(now);
  const walk = useInboxWalk({ projectId, isMobile, matches: batch.matches });
  const [filterSheet, setFilterSheet] = useState(false);
  const [selectionSheet, setSelectionSheet] = useState(false);
  const { fromOverview, returnToOverview } = useReturnToOverview(projectId);
  const count = useInboxCount(projectId);
  const { unread } = useInboxUpdates(projectId);
  const showProject = projectId === null;
  const itemOpenOnPhone = walk.itemParam !== null;
  const updates = walk.view === 'updates';
  // Batch selection works on what is listed and still open: not in Updates or Archived.
  const selectable = walk.view !== 'updates' && walk.view !== 'archived';
  const selectedItems = useMemo(
    () => (selectable ? walk.order.filter((item) => batch.selected.has(item.ref)) : []),
    [selectable, walk.order, batch.selected]
  );
  const selecting = selectable && (selectedItems.length > 0 || batch.selectMode);
  const plan = planBulkArchive(selectedItems, batch.includeLive);
  const { archiveMany, setView: setWalkView } = walk;
  const { clearSelection } = batch;
  const runArchive = useCallback(
    (toArchive: BulkArchivePlan) => {
      archiveMany(toArchive.send);
      clearSelection();
      setSelectionSheet(false);
    },
    [archiveMany, clearSelection]
  );
  const { selectOnly } = batch;
  /**
   * A group's Archive all goes straight through only when nothing in it needs a look. If an agent
   * is paused on it, or it holds live requests or items someone else took, it becomes the
   * selection instead, so the summary's note and opt-in are seen first (phone: in the sheet).
   */
  const archiveGroup = useCallback(
    (items: readonly InboxItem[]) => {
      const groupPlan = planBulkArchive(items, false);
      if (
        groupPlan.pausedAgents === 0 &&
        groupPlan.liveLeftOut.length === 0 &&
        groupPlan.notYours.length === 0
      ) {
        archiveMany(groupPlan.send);
        return;
      }
      selectOnly(items);
      if (isMobile) setSelectionSheet(true);
    },
    [archiveMany, isMobile, selectOnly]
  );
  const setView = useCallback(
    (next: InboxView) => {
      clearSelection();
      setWalkView(next);
    },
    [clearSelection, setWalkView]
  );
  const showSummary = selectedItems.length > 0 && !isMobile;
  const facets = useMemo(
    () => buildBatchFacets(walk.available, batch.filters, now),
    [walk.available, batch.filters, now]
  );
  const summary = (
    <InboxSelectionSummary
      selected={selectedItems}
      showProject={showProject}
      includeLive={batch.includeLive}
      setIncludeLive={batch.setIncludeLive}
      onArchive={runArchive}
      onClear={clearSelection}
      hint={
        isMobile
          ? undefined
          : 'Click rows to add or remove them. Clear the selection to open an item again.'
      }
    />
  );
  const counts = {
    needs_you: count.data?.needsYou,
    blocking: count.data?.blocking,
    updates: unread,
  };

  return (
    <div
      className="flex min-h-0 w-full min-w-0 flex-1 flex-col gap-[var(--sam-space-gutter)]"
      data-testid="inbox-page"
    >
      <Pane
        as="header"
        variant="slab"
        // relative z-20: the ⋯ menu and the ? note drop out of this pane and must paint over the
        // panes below. Desktop keeps everything on one row (title, ?, chips, ⋯) so the header
        // does not spend lines on chrome; the page's purpose sits behind the ?.
        className={`relative z-20 shrink-0 flex-col gap-3 px-3 py-3 md:flex md:flex-row md:items-center md:gap-3 md:px-5 ${itemOpenOnPhone ? 'hidden' : 'flex'}`}
      >
        {fromOverview && (
          <button
            type="button"
            onClick={returnToOverview}
            className="-my-1 -ml-1 flex min-h-11 w-fit shrink-0 cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1 text-sm text-fg-muted hover:text-fg-primary"
          >
            <ArrowLeft size={16} aria-hidden="true" />
            {/* Icon-only between md and lg, so the one-row header leaves the chips room. */}
            <span className="md:max-lg:sr-only">Back to Overview</span>
          </button>
        )}
        <div className="hidden shrink-0 items-center gap-0.5 md:flex">
          <h1 className="m-0 text-2xl font-bold text-fg-primary">Inbox</h1>
          <InboxHelpButton
            text={
              projectId
                ? `What your agents need from you in ${projectName ?? 'this project'}.`
                : 'Everything your agents need from you, across projects.'
            }
          />
        </div>
        <h1 className="sr-only md:hidden">Inbox</h1>
        <div className="min-w-0 md:flex-1">
          <InboxFilterBar value={walk.view} onChange={setView} counts={counts} />
        </div>
      </Pane>
      <div
        className={`grid min-h-0 flex-1 gap-[var(--sam-space-gutter)] ${
          updates
            ? 'grid-cols-1'
            : 'md:grid-cols-[minmax(0,320px)_minmax(0,1fr)] xl:grid-cols-[400px_minmax(0,1fr)]'
        }`}
      >
        {/* The pane is the frame, the inner div scrolls: a pane that scrolls itself carries its
            rim and blur away with the content (sam-glass-design-system.md, "Scrolling panes"). */}
        <Pane
          className={`min-h-0 min-w-0 flex-col overflow-hidden md:flex ${itemOpenOnPhone && !updates ? 'hidden' : 'flex'}`}
          aria-label="Inbox list"
        >
          <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
            {/* On a phone with nothing open the receipt shows above the list; on desktop the
                item pane shows it. */}
            {isMobile && <InboxReceiptRegion receipt={walk.itemParam ? null : walk.receipt} />}
            <InboxListPane
              walk={walk}
              batch={batch}
              facets={facets}
              showProject={showProject}
              projectId={projectId}
              now={now}
              isMobile={isMobile}
              selectable={selectable}
              selecting={selecting}
              selectedCount={selectedItems.length}
              onOpenFilters={() => setFilterSheet(true)}
              onArchiveGroup={archiveGroup}
            />
          </div>
        </Pane>
        {!updates && (
          <Pane
            className={`min-h-0 min-w-0 flex-col md:flex ${itemOpenOnPhone ? 'flex' : 'hidden'}`}
            aria-label={showSummary ? 'Selection' : 'Inbox item'}
          >
            {showSummary && summary}
            {/* Hidden, not unmounted, while the selection shows: a half-typed answer survives. */}
            <div className={`min-h-0 flex-1 flex-col ${showSummary ? 'hidden' : 'flex'}`}>
              {walk.selected ? (
                <InboxItemPane
                  walk={walk}
                  item={walk.selected}
                  now={now}
                  focusOnMount={walk.itemParam !== null}
                  onBackToOverview={fromOverview ? returnToOverview : null}
                />
              ) : (
                <NoItemPane
                  receipt={isMobile ? null : walk.receipt}
                  loading={Boolean(walk.itemParam) && walk.detail.isLoading}
                />
              )}
            </div>
          </Pane>
        )}
      </div>
      {isMobile && selecting && (
        <InboxSelectionBar
          count={selectedItems.length}
          plan={plan}
          onReview={() => setSelectionSheet(true)}
          onClear={clearSelection}
          // Archive goes straight through unless something needs a look first.
          onArchive={() =>
            plan.pausedAgents > 0 || plan.liveLeftOut.length > 0 || plan.notYours.length > 0
              ? setSelectionSheet(true)
              : runArchive(plan)
          }
        />
      )}
      <InboxBatchSheet
        open={isMobile && selectionSheet && selectedItems.length > 0}
        onClose={() => setSelectionSheet(false)}
        label="Selection"
      >
        {summary}
      </InboxBatchSheet>
      <InboxBatchFilterSheet
        open={isMobile && filterSheet}
        onClose={() => setFilterSheet(false)}
        filters={batch.filters}
        setFilters={batch.setFilters}
        facets={facets}
        groupBy={batch.groupBy}
        setGroupBy={batch.setGroupBy}
        showProject={showProject}
        resultCount={walk.order.length}
      />
    </div>
  );
}
