import type { InboxItem } from '@simple-agent-manager/shared';
import { ChevronDown, Sparkles } from 'lucide-react';
import { type MouseEvent, useCallback, useMemo, useRef, useState } from 'react';

import { type CleanupSuggestion, type GroupBy, groupInboxItems } from './inbox-batch-model';
import { buildRows, type InboxRowModel } from './inbox-model';
import { InboxCheckMark, type InboxCheckState, InboxRow } from './InboxRow';

/**
 * The Inbox list with batch selection: rows (stacks kept together) or groups with their own
 * select-all, Archive all and collapse, under an optional strip of one-tap cleanups.
 */

function checkState(items: readonly InboxItem[], selected: ReadonlySet<string>): InboxCheckState {
  const on = items.filter((item) => selected.has(item.ref)).length;
  return on === 0 ? 'off' : on === items.length ? 'on' : 'some';
}

function membersOf(row: InboxRowModel): InboxItem[] {
  return row.type === 'item' ? [row.item] : row.items;
}

export function InboxCleanupStrip({
  suggestions,
  onPick,
}: {
  suggestions: readonly CleanupSuggestion[];
  onPick: (suggestion: CleanupSuggestion) => void;
}) {
  if (suggestions.length === 0) return null;
  return (
    <section className="flex flex-col gap-1.5 px-2 pt-2" aria-label="Quick cleanups">
      <p className="m-0 flex items-center gap-1.5 px-1 text-xs font-medium text-fg-muted">
        <Sparkles size={13} aria-hidden="true" /> Quick cleanups
      </p>
      {/* Scrolls sideways on a phone; each card keeps its width so its text stays readable. */}
      <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]">
        {suggestions.map((suggestion) => (
          <button
            key={suggestion.id}
            type="button"
            onClick={() => onPick(suggestion)}
            aria-label={`Select ${suggestion.items.length}: ${suggestion.label}`}
            className="sam-raised flex w-[220px] shrink-0 cursor-pointer flex-col items-start gap-0.5 rounded-xl border-0 px-3 py-2.5 text-left hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
          >
            <span className="flex w-full items-baseline gap-1.5">
              <span className="font-mono text-base font-semibold text-fg-primary">
                {suggestion.items.length}
              </span>
              <span className="min-w-0 text-[13px] leading-snug font-medium text-fg-primary">
                {suggestion.label}
              </span>
            </span>
            <span className="text-xs text-fg-muted">{suggestion.detail}</span>
            <span className="mt-1 text-xs font-medium text-accent">Select these</span>
          </button>
        ))}
      </div>
    </section>
  );
}

function GroupHeader({
  selectable,
  label,
  items,
  state,
  collapsed,
  onToggleCollapsed,
  onToggleAll,
  onArchiveAll,
}: {
  selectable: boolean;
  label: string;
  items: readonly InboxItem[];
  state: InboxCheckState;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onToggleAll: () => void;
  onArchiveAll: () => void;
}) {
  return (
    <div className="sam-raised sticky top-0 z-10 flex items-center gap-1 rounded-xl px-1 py-0.5">
      {selectable && (
        <button
          type="button"
          role="checkbox"
          aria-checked={state === 'some' ? 'mixed' : state === 'on'}
          aria-label={`Select all ${items.length} in ${label}`}
          onClick={onToggleAll}
          className="grid h-11 w-11 shrink-0 cursor-pointer place-items-center rounded-lg border-0 bg-transparent focus-visible:outline-2 focus-visible:outline-focus-ring"
        >
          <InboxCheckMark state={state} />
        </button>
      )}
      <button
        type="button"
        onClick={onToggleCollapsed}
        aria-expanded={!collapsed}
        className={`flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent text-left ${selectable ? '' : 'px-2'} focus-visible:outline-2 focus-visible:outline-focus-ring`}
      >
        <span className="min-w-0 truncate text-[13px] font-semibold text-fg-primary">{label}</span>
        <span className="shrink-0 font-mono text-[11px] text-fg-muted">{items.length}</span>
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={`shrink-0 text-fg-muted transition-transform motion-reduce:transition-none ${collapsed ? '-rotate-90' : ''}`}
        />
      </button>
      {selectable && (
        <button
          type="button"
          onClick={onArchiveAll}
          aria-label={`Archive all ${items.length} in ${label}`}
          className="min-h-11 shrink-0 cursor-pointer rounded-lg border-0 bg-transparent px-2.5 text-xs font-medium text-fg-muted hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-focus-ring sm:min-h-9"
        >
          Archive all
        </button>
      )}
    </div>
  );
}

export interface InboxBatchListProps {
  /** The walk order: what the list shows, filters applied. */
  order: readonly InboxItem[];
  groupBy: GroupBy;
  /** False in Archived: the rows open items but select nothing. */
  selectable: boolean;
  selected: ReadonlySet<string>;
  selecting: boolean;
  /** The open item. */
  openRef: string | null;
  showProject: boolean;
  now: number;
  onOpen: (item: InboxItem) => void;
  onToggle: (
    members: readonly InboxItem[],
    event: MouseEvent | null,
    order: readonly InboxItem[]
  ) => void;
  /** Select (or clear) a group's items at once. */
  onSetMany: (items: readonly InboxItem[], on: boolean) => void;
  /** A group's Archive all: the caller plans it like a selection. */
  onArchiveGroup: (items: readonly InboxItem[]) => void;
}

export function InboxBatchList({
  order,
  groupBy,
  selectable,
  selected,
  selecting,
  openRef,
  showProject,
  now,
  onOpen,
  onToggle,
  onSetMany,
  onArchiveGroup,
}: InboxBatchListProps) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const groups = useMemo(
    () => (groupBy === 'none' ? null : groupInboxItems(order, groupBy)),
    [order, groupBy]
  );
  // The order a Shift range runs over: as shown, collapsed groups left out.
  const shown = useMemo(
    () =>
      groups
        ? groups.flatMap((group) => (collapsed.has(group.key) ? [] : group.items))
        : [...order],
    [groups, collapsed, order]
  );

  // One stable toggle for every row, reading the shown order at click time, so rows stay memoized.
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const onToggleSelect = useCallback(
    (members: readonly InboxItem[], event: MouseEvent) =>
      onToggle(members, event, shownRef.current),
    [onToggle]
  );

  const renderRows = (rows: InboxRowModel[], projectOnRow: boolean) => (
    <ul className="m-0 flex flex-col gap-1 p-0" aria-label="Items">
      {rows.map((row) => {
        const members = membersOf(row);
        return (
          <InboxRow
            key={row.key}
            row={row}
            selectedRef={openRef}
            showProject={projectOnRow}
            now={now}
            onOpen={onOpen}
            selectionState={selectable ? checkState(members, selected) : undefined}
            selecting={selecting}
            onToggleSelect={selectable ? onToggleSelect : undefined}
          />
        );
      })}
    </ul>
  );

  if (!groups) return <div className="p-2">{renderRows(buildRows([...order]), showProject)}</div>;
  return (
    <div className="flex flex-col gap-2 p-2">
      {groups.map((group) => {
        const state = checkState(group.items, selected);
        const isCollapsed = collapsed.has(group.key);
        return (
          <section key={group.key} aria-label={group.label}>
            <GroupHeader
              selectable={selectable}
              label={group.label}
              items={group.items}
              state={state}
              collapsed={isCollapsed}
              onToggleCollapsed={() =>
                setCollapsed((current) => {
                  const next = new Set(current);
                  if (next.has(group.key)) next.delete(group.key);
                  else next.add(group.key);
                  return next;
                })
              }
              onToggleAll={() => onSetMany(group.items, state !== 'on')}
              onArchiveAll={() => onArchiveGroup(group.items)}
            />
            {!isCollapsed &&
              renderRows(
                group.items.map((item) => ({ type: 'item', key: item.ref, item })),
                showProject && groupBy !== 'project'
              )}
          </section>
        );
      })}
    </div>
  );
}
