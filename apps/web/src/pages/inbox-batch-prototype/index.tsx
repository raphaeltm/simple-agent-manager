import type { InboxItem } from '@simple-agent-manager/shared';
import { Button, Pane } from '@simple-agent-manager/ui';
import { Archive, ArrowLeft, CheckSquare, Inbox as InboxIcon } from 'lucide-react';
import { type MouseEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';

import { type InboxView, KIND_META } from '../../components/inbox/inbox-model';
import { InboxFilterBar } from '../../components/inbox/InboxFilterBar';
import { InboxHelpButton } from '../../components/inbox/InboxHelpButton';
import { InboxKindIcon, InboxMetaLine } from '../../components/inbox/InboxRow';
import { useIsMobile } from '../../hooks/useIsMobile';
import { GroupHeader, SelectableRow, SuggestionStrip } from './BatchList';
import { buildFacets, FilterControls, FilterSheet } from './FilterControls';
import { buildMockInbox, PROJECTS } from './mock-data';
import {
  activeFilterCount,
  type BatchFilters,
  buildSuggestions,
  type BulkPlan,
  EMPTY_FILTERS,
  type GroupBy,
  groupItems,
  matchesFilters,
  matchesView,
  planBulkArchive,
} from './model';
import { MobileSelectionBar, SelectionSheet, SelectionSummary, UndoBar } from './SelectionPanel';

/**
 * PROTOTYPE ONLY — never merge to main (`.claude/rules/37-prototype-development.md`).
 * `/prototype/inbox-batch`: the Inbox with batch triage. Filter by project, type, agent state and
 * age; group by project, type or chat; select many (tap the icon, shift-click a range, a whole
 * group, every match, or a one-tap cleanup) and archive them together with an undo.
 *
 * Query params for screenshots: `?group=project|type|chat`, `?demo=selected`, `?empty=1`.
 */

const NOW = Date.now();
const PROJECT_NAMES = new Map<string, string>(PROJECTS.map((p) => [p.id, p.name]));
const UNDO_MS = 8000;

function ItemPreview({
  item,
  onArchive,
  onBack,
}: {
  item: InboxItem;
  onArchive: () => void;
  onBack?: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-[var(--sam-hairline)] px-3 py-2">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to list"
            className="grid h-11 w-11 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-fg-muted"
          >
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
        )}
        <span className="flex-1 text-sm text-fg-muted">{KIND_META[item.kind].label}</span>
        <Button
          variant="raised"
          size="sm"
          onClick={onArchive}
          disabled={!item.canAct || item.store !== 'ask'}
        >
          <Archive size={15} aria-hidden="true" /> Archive
        </Button>
      </div>
      <div className="flex flex-col gap-3 overflow-y-auto p-5">
        <div className="flex items-start gap-3">
          <InboxKindIcon item={item} now={NOW} />
          <div className="min-w-0">
            <h2 className="m-0 text-lg leading-snug font-semibold break-words text-fg-primary [overflow-wrap:anywhere]">
              {item.title}
            </h2>
            <InboxMetaLine item={item} showProject now={NOW} />
          </div>
        </div>
        <p className="m-0 rounded-xl bg-[var(--sam-glass-v2-fill-quiet)] p-4 text-sm text-fg-muted">
          The item opens here exactly as it does in today&apos;s inbox (answer controls, reply box,
          context). This prototype is about finding and clearing many items at once.
        </p>
      </div>
    </div>
  );
}

export function InboxBatchPrototype() {
  const [params] = useSearchParams();
  const isMobile = useIsMobile();
  const [items, setItems] = useState<InboxItem[]>(() =>
    params.get('empty') ? [] : buildMockInbox(NOW)
  );
  const [archived, setArchived] = useState<InboxItem[]>([]);
  const [view, setView] = useState<InboxView>('needs_you');
  const [filters, setFilters] = useState<BatchFilters>(EMPTY_FILTERS);
  const [groupBy, setGroupBy] = useState<GroupBy>(
    () => (params.get('group') as GroupBy | null) ?? 'none'
  );
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [openRef, setOpenRef] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [includeLive, setIncludeLive] = useState(false);
  const [undo, setUndo] = useState<{ text: string; items: InboxItem[] } | null>(null);
  const [filterSheet, setFilterSheet] = useState(false);
  const [selectionSheet, setSelectionSheet] = useState(false);

  const inView = useMemo(() => items.filter((i) => matchesView(i, view)), [items, view]);
  const visible = useMemo(
    () => inView.filter((i) => matchesFilters(i, filters, NOW)),
    [inView, filters]
  );
  const groups = useMemo(() => groupItems(visible, groupBy), [visible, groupBy]);
  const flatOrder = useMemo(
    () => groups.flatMap((g) => (collapsed.has(g.key) ? [] : g.items)),
    [groups, collapsed]
  );
  const facets = useMemo(() => buildFacets(inView, filters, NOW, PROJECT_NAMES), [inView, filters]);
  const suggestions = useMemo(() => buildSuggestions(inView, NOW), [inView]);
  const selectedItems = useMemo(() => items.filter((i) => selected.has(i.ref)), [items, selected]);
  const openItem = items.find((i) => i.ref === openRef) ?? null;
  const selecting = selected.size > 0 || selectMode;
  const filtered = activeFilterCount(filters) > 0 || filters.query.trim() !== '';

  // Screenshot state: a cleanup already picked.
  useEffect(() => {
    if (params.get('demo') === 'selected' && suggestions[0])
      setSelected(new Set(suggestions[0].items.map((i) => i.ref)));
    // Run once on load only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(null), UNDO_MS);
    return () => clearTimeout(timer);
  }, [undo]);

  const toggle = useCallback(
    (item: InboxItem, event: MouseEvent) => {
      setSelected((prev) => {
        const next = new Set(prev);
        const from = anchor ? flatOrder.findIndex((i) => i.ref === anchor) : -1;
        const to = flatOrder.findIndex((i) => i.ref === item.ref);
        if (event.shiftKey && from >= 0 && to >= 0) {
          // Shift-click: select the whole range from the last clicked row.
          const [a, b] = from < to ? [from, to] : [to, from];
          for (const member of flatOrder.slice(a, b + 1)) next.add(member.ref);
        } else if (next.has(item.ref)) next.delete(item.ref);
        else next.add(item.ref);
        return next;
      });
      setAnchor(item.ref);
    },
    [anchor, flatOrder]
  );

  const clearSelection = useCallback(() => {
    setSelected(new Set());
    setSelectMode(false);
    setSelectionSheet(false);
  }, []);

  const runArchive = useCallback(
    (plan: BulkPlan) => {
      const gone = [...plan.archive, ...plan.decline];
      if (gone.length === 0) return;
      const refs = new Set(gone.map((i) => i.ref));
      setItems((prev) => prev.filter((i) => !refs.has(i.ref)));
      setArchived((prev) => [...gone, ...prev]);
      const declined = plan.decline.length ? `, declined ${plan.decline.length}` : '';
      setUndo({ text: `Archived ${plan.archive.length}${declined}`, items: gone });
      if (openRef && refs.has(openRef)) setOpenRef(null);
      clearSelection();
    },
    [clearSelection, openRef]
  );

  const undoArchive = useCallback(() => {
    if (!undo) return;
    const refs = new Set(undo.items.map((i) => i.ref));
    setArchived((prev) => prev.filter((i) => !refs.has(i.ref)));
    setItems((prev) =>
      [...prev, ...undo.items].sort((a, b) =>
        a.ref.localeCompare(b.ref, undefined, { numeric: true })
      )
    );
    setUndo(null);
  }, [undo]);

  const counts = {
    needs_you: items.length,
    blocking: items.filter((i) => matchesView(i, 'blocking')).length,
    tasks: items.filter((i) => i.kind === 'task').length,
    reviews: items.filter((i) => i.kind === 'review').length,
  };
  const plan = planBulkArchive(selectedItems, includeLive);
  const itemOpenOnPhone = isMobile && openItem !== null && !selecting;

  const summary = (
    <SelectionSummary
      selected={selectedItems}
      includeLive={includeLive}
      setIncludeLive={setIncludeLive}
      onArchive={runArchive}
      onClear={clearSelection}
    />
  );

  return (
    <div
      className="sam-void flex flex-col gap-[var(--sam-space-gutter)] p-[var(--sam-shell-frame,16px)]"
      style={{ height: '100vh', overflow: 'auto' }}
      data-testid="inbox-batch-prototype"
    >
      <Pane
        as="header"
        variant="slab"
        className={`relative z-20 shrink-0 flex-col gap-3 px-3 py-3 md:flex md:flex-row md:items-center md:px-5 ${itemOpenOnPhone ? 'hidden' : 'flex'}`}
      >
        <div className="flex shrink-0 items-center gap-0.5">
          <h1 className="m-0 text-2xl font-bold text-fg-primary">Inbox</h1>
          <InboxHelpButton text="Everything your agents need from you, across projects." />
          <span className="ml-2 rounded-full bg-warning-tint px-2 py-0.5 text-[11px] font-medium text-warning-fg">
            Prototype
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-2 md:flex-1">
          <div className="min-w-0 flex-1">
            <InboxFilterBar
              value={view}
              onChange={(next) => {
                setView(next);
                clearSelection();
              }}
              counts={counts}
            />
          </div>
        </div>
      </Pane>

      <div className="grid min-h-0 flex-1 gap-[var(--sam-space-gutter)] md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,620px)_minmax(0,1fr)]">
        <Pane
          className={`min-h-0 min-w-0 flex-col overflow-hidden md:flex ${itemOpenOnPhone ? 'hidden' : 'flex'}`}
          aria-label="Inbox list"
        >
          {view === 'archived' ? (
            <ArchivedList items={archived} />
          ) : (
            <>
              <div className="flex shrink-0 flex-col gap-2 border-b border-[var(--sam-hairline)] p-3">
                <FilterControls
                  filters={filters}
                  setFilters={setFilters}
                  facets={facets}
                  groupBy={groupBy}
                  setGroupBy={setGroupBy}
                  isMobile={isMobile}
                  onOpenSheet={() => setFilterSheet(true)}
                />
                <div className="-mb-1 flex min-h-9 items-center justify-between gap-2 px-1 text-xs text-fg-muted">
                  <span>
                    {filtered
                      ? `${visible.length} of ${inView.length} match`
                      : `${visible.length} items`}
                  </span>
                  <span className="flex items-center gap-1">
                    {(selecting || !isMobile) && visible.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          selected.size === visible.length
                            ? setSelected(new Set())
                            : setSelected(new Set(visible.map((i) => i.ref)))
                        }
                        className="min-h-11 cursor-pointer border-0 bg-transparent px-2 font-medium text-accent sm:min-h-9"
                      >
                        {selected.size === visible.length
                          ? 'Select none'
                          : `Select all ${visible.length}`}
                      </button>
                    )}
                    {isMobile && visible.length > 0 && (
                      <button
                        type="button"
                        aria-pressed={selecting}
                        onClick={() => (selecting ? clearSelection() : setSelectMode(true))}
                        className={`flex h-9 cursor-pointer items-center gap-1.5 rounded-full border-0 px-3 text-[13px] ${selecting ? 'sam-raised font-medium text-fg-primary' : 'sam-well text-fg-muted'}`}
                      >
                        <CheckSquare size={14} aria-hidden="true" /> {selecting ? 'Done' : 'Select'}
                      </button>
                    )}
                  </span>
                </div>
              </div>
              <div
                className={`relative flex min-h-0 flex-1 flex-col overflow-y-auto ${isMobile && selecting ? 'pb-32' : ''}`}
              >
                {!filtered && !selecting && view === 'needs_you' && (
                  <SuggestionStrip
                    suggestions={suggestions}
                    onPick={(s) => {
                      setSelected(new Set(s.items.map((i) => i.ref)));
                      setAnchor(null);
                    }}
                  />
                )}
                {visible.length === 0 ? (
                  <EmptyList filtered={filtered} onClear={() => setFilters(EMPTY_FILTERS)} />
                ) : (
                  <div className="flex flex-col gap-2 p-2">
                    {groups.map((group) => {
                      const selectedInGroup = group.items.filter((i) => selected.has(i.ref)).length;
                      return (
                        <section key={group.key} aria-label={group.label || 'Items'}>
                          {groupBy !== 'none' && (
                            <GroupHeader
                              group={group}
                              selectedCount={selectedInGroup}
                              collapsed={collapsed.has(group.key)}
                              onToggleCollapsed={() =>
                                setCollapsed((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(group.key)) next.delete(group.key);
                                  else next.add(group.key);
                                  return next;
                                })
                              }
                              onToggleAll={() =>
                                setSelected((prev) => {
                                  const next = new Set(prev);
                                  const all = selectedInGroup === group.items.length;
                                  for (const i of group.items) {
                                    if (all) next.delete(i.ref);
                                    else next.add(i.ref);
                                  }
                                  return next;
                                })
                              }
                              onArchiveGroup={() => runArchive(planBulkArchive(group.items, false))}
                            />
                          )}
                          {!collapsed.has(group.key) && (
                            <ul className="m-0 flex flex-col gap-0.5 p-0">
                              {group.items.map((item) => (
                                <SelectableRow
                                  key={item.ref}
                                  item={item}
                                  selected={selected.has(item.ref)}
                                  selecting={selecting}
                                  open={item.ref === openRef && !selecting}
                                  showProject={groupBy !== 'project'}
                                  now={NOW}
                                  onToggle={toggle}
                                  onOpen={(i) => setOpenRef(i.ref)}
                                />
                              ))}
                            </ul>
                          )}
                        </section>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </Pane>

        <Pane
          className={`min-h-0 min-w-0 flex-col md:flex ${itemOpenOnPhone ? 'flex' : 'hidden'}`}
          aria-label={selected.size > 0 ? 'Selection' : 'Inbox item'}
        >
          {selected.size > 0 && !isMobile ? (
            summary
          ) : openItem ? (
            <ItemPreview
              item={openItem}
              onBack={isMobile ? () => setOpenRef(null) : undefined}
              onArchive={() => runArchive(planBulkArchive([openItem], false))}
            />
          ) : (
            <div className="m-auto flex max-w-[300px] flex-col items-center gap-2 px-6 text-center">
              <span className="sam-well grid h-12 w-12 place-items-center rounded-full text-fg-muted">
                <CheckSquare size={22} aria-hidden="true" />
              </span>
              <p className="m-0 text-[15px] font-semibold text-fg-primary">
                Open one, or clear many
              </p>
              <p className="m-0 text-sm text-fg-muted">
                Tap an icon to select it, shift-click for a range, or narrow the list with filters
                and select them all.
              </p>
            </div>
          )}
        </Pane>
      </div>

      {isMobile && selecting && view !== 'archived' && (
        <MobileSelectionBar
          count={selected.size}
          plan={plan}
          onReview={() => setSelectionSheet(true)}
          onArchive={() =>
            plan.pausedAgents > 0 || plan.skipped.length > 0
              ? setSelectionSheet(true)
              : runArchive(plan)
          }
          onClear={clearSelection}
        />
      )}
      <SelectionSheet
        open={isMobile && selectionSheet && selected.size > 0}
        onClose={() => setSelectionSheet(false)}
      >
        {summary}
      </SelectionSheet>
      <FilterSheet
        open={isMobile && filterSheet}
        onClose={() => setFilterSheet(false)}
        filters={filters}
        setFilters={setFilters}
        facets={facets}
        groupBy={groupBy}
        setGroupBy={setGroupBy}
        resultCount={visible.length}
      />
      {undo && (
        <UndoBar
          text={undo.text}
          onUndo={undoArchive}
          onDismiss={() => setUndo(null)}
          raised={isMobile && selecting}
        />
      )}
    </div>
  );
}

function EmptyList({ filtered, onClear }: { filtered: boolean; onClear: () => void }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-14 text-center" role="status">
      <span className="sam-well grid h-12 w-12 place-items-center rounded-full text-fg-muted">
        <InboxIcon size={22} aria-hidden="true" />
      </span>
      <p className="m-0 text-[15px] font-semibold text-fg-primary">
        {filtered ? 'Nothing matches these filters' : 'Nothing needs you'}
      </p>
      {filtered && (
        <button
          type="button"
          onClick={onClear}
          className="min-h-11 cursor-pointer border-0 bg-transparent px-2 text-sm text-accent"
        >
          Clear filters
        </button>
      )}
    </div>
  );
}

function ArchivedList({ items }: { items: InboxItem[] }) {
  if (items.length === 0)
    return (
      <div className="m-auto px-6 py-14 text-center text-sm text-fg-muted" role="status">
        Archive something and it shows up here.
      </div>
    );
  return (
    <ul className="m-0 flex flex-col gap-0.5 overflow-y-auto p-2">
      {items.map((item) => (
        <li key={item.ref} className="flex list-none items-start gap-3 px-3 py-2.5 opacity-100">
          <InboxKindIcon item={item} now={NOW} />
          <span className="min-w-0 flex-1">
            <span className="line-clamp-2 text-[15px] leading-snug break-words text-fg-secondary [overflow-wrap:anywhere]">
              {item.title}
            </span>
            <InboxMetaLine item={item} showProject now={NOW} />
          </span>
        </li>
      ))}
    </ul>
  );
}
