import type { InboxItem } from '@simple-agent-manager/shared';
import { Check, ChevronDown, Minus, Sparkles } from 'lucide-react';
import { memo, type MouseEvent } from 'react';

import { KIND_META } from '../../components/inbox/inbox-model';
import { InboxKindIcon, InboxMetaLine } from '../../components/inbox/InboxRow';
import type { ItemGroup, Suggestion } from './model';

/** PROTOTYPE ONLY. The selectable inbox list: group headers, rows, one-tap cleanups. */

export function CheckBox({ state }: { state: 'on' | 'off' | 'some' }) {
  return (
    <span
      aria-hidden="true"
      className={`grid h-5 w-5 shrink-0 place-items-center rounded-[6px] ${state === 'off' ? 'sam-well' : 'bg-accent text-fg-on-accent'}`}
    >
      {state === 'on' && <Check size={13} strokeWidth={3} />}
      {state === 'some' && <Minus size={13} strokeWidth={3} />}
    </span>
  );
}

export const SelectableRow = memo(function SelectableRow({
  item,
  selected,
  selecting,
  open,
  showProject,
  now,
  onToggle,
  onOpen,
}: {
  item: InboxItem;
  selected: boolean;
  /** Selection mode: tapping the row toggles it instead of opening it. */
  selecting: boolean;
  open: boolean;
  showProject: boolean;
  now: number;
  onToggle: (item: InboxItem, event: MouseEvent) => void;
  onOpen: (item: InboxItem) => void;
}) {
  return (
    <li
      className={`group relative flex list-none items-start rounded-xl ${selected ? 'bg-accent-tint' : open ? 'sam-raised' : ''}`}
      data-testid="batch-row"
    >
      {/* The leading slot: the kind icon, which turns into a checkbox on hover, when selecting,
          or once selected. Tapping it always selects, so selection is one tap away on a phone. */}
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        aria-label={`Select: ${item.title}`}
        onClick={(event) => onToggle(item, event)}
        className="grid min-h-11 w-12 shrink-0 cursor-pointer place-items-center self-stretch rounded-l-xl border-0 bg-transparent pl-1 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
      >
        <span className={selecting || selected ? 'hidden' : 'contents group-hover:hidden'}>
          <InboxKindIcon item={item} now={now} />
        </span>
        <span
          className={
            selecting || selected
              ? 'grid h-8 w-8 place-items-center'
              : 'hidden h-8 w-8 place-items-center group-hover:grid'
          }
        >
          <CheckBox state={selected ? 'on' : 'off'} />
        </span>
      </button>
      <button
        type="button"
        onClick={(event) => (selecting ? onToggle(item, event) : onOpen(item))}
        aria-current={open ? 'true' : undefined}
        className="min-w-0 flex-1 cursor-pointer rounded-r-xl border-0 bg-transparent py-2.5 pr-3 pl-1 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
      >
        <span className="line-clamp-2 text-[15px] leading-snug font-medium break-words text-fg-primary [overflow-wrap:anywhere]">
          <span className="sr-only">{KIND_META[item.kind].label}: </span>
          {item.title}
        </span>
        <InboxMetaLine item={item} showProject={showProject} now={now} />
        {!item.canAct && (
          <span className="mt-1 block text-xs text-fg-muted">Someone else took this one</span>
        )}
      </button>
    </li>
  );
});

export function GroupHeader({
  group,
  selectedCount,
  collapsed,
  onToggleCollapsed,
  onToggleAll,
  onArchiveGroup,
}: {
  group: ItemGroup;
  selectedCount: number;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onToggleAll: () => void;
  onArchiveGroup: () => void;
}) {
  const state = selectedCount === 0 ? 'off' : selectedCount === group.items.length ? 'on' : 'some';
  return (
    <div className="sticky top-0 z-10 flex items-center gap-1 rounded-xl bg-[var(--sam-glass-v2-fill-quiet)] px-1 py-1">
      <button
        type="button"
        role="checkbox"
        aria-checked={state === 'some' ? 'mixed' : state === 'on'}
        aria-label={`Select all ${group.items.length} in ${group.label}`}
        onClick={onToggleAll}
        className="grid h-11 w-11 shrink-0 cursor-pointer place-items-center rounded-lg border-0 bg-transparent"
      >
        <CheckBox state={state} />
      </button>
      <button
        type="button"
        onClick={onToggleCollapsed}
        aria-expanded={!collapsed}
        className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent text-left"
      >
        <span className="min-w-0 truncate text-[13px] font-semibold text-fg-primary">
          {group.label}
        </span>
        <span className="shrink-0 font-mono text-[11px] text-fg-muted">{group.items.length}</span>
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={`shrink-0 text-fg-muted transition-transform ${collapsed ? '-rotate-90' : ''}`}
        />
      </button>
      <button
        type="button"
        onClick={onArchiveGroup}
        className="min-h-11 shrink-0 cursor-pointer rounded-lg border-0 bg-transparent px-2.5 text-xs font-medium text-fg-muted hover:text-fg-primary sm:min-h-9"
      >
        Archive all
      </button>
    </div>
  );
}

/** One-tap cleanups above the list: each selects a whole slice of clutter for review. */
export function SuggestionStrip({
  suggestions,
  onPick,
}: {
  suggestions: Suggestion[];
  onPick: (suggestion: Suggestion) => void;
}) {
  if (suggestions.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 px-2 pt-2">
      <p className="m-0 flex items-center gap-1.5 px-1 text-xs font-medium text-fg-muted">
        <Sparkles size={13} aria-hidden="true" /> Quick cleanups
      </p>
      <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]">
        {suggestions.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => onPick(s)}
            className="sam-raised flex w-[220px] shrink-0 cursor-pointer flex-col items-start gap-0.5 rounded-xl border-0 px-3 py-2.5 text-left hover:brightness-110"
          >
            <span className="flex w-full items-baseline gap-1.5">
              <span className="font-mono text-base font-semibold text-fg-primary">
                {s.items.length}
              </span>
              <span className="min-w-0 text-[13px] leading-snug font-medium text-fg-primary">
                {s.label}
              </span>
            </span>
            <span className="text-xs text-fg-muted">{s.detail}</span>
            <span className="mt-1 text-xs font-medium text-accent">Select these</span>
          </button>
        ))}
      </div>
    </div>
  );
}
