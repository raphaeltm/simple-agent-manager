import type { InboxItem } from '@simple-agent-manager/shared';
import { Check, Inbox, Minus, Paperclip } from 'lucide-react';
import { memo, type MouseEvent, type ReactNode } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { fileCountLabel, rowReplyHint } from './inbox-conversation-model';
import {
  agentStateShort,
  type InboxRowModel,
  type InboxView,
  isPausedOnItem,
  KIND_META,
  rowAge,
  stackHandledAge,
  timeLeft,
} from './inbox-model';

/** Kind icon. Amber only when the agent is stopped on this ask, or a live deadline runs. */
export function InboxKindIcon({ item, now }: { item: InboxItem; now: number }) {
  const Icon = KIND_META[item.kind].icon;
  const tone =
    item.kind === 'error'
      ? 'bg-danger-tint text-danger-fg'
      : isPausedOnItem(item) || timeLeft(item, now) !== null
        ? 'bg-warning-tint text-warning-fg'
        : 'sam-well text-fg-muted';
  return (
    <span
      aria-hidden="true"
      className={`grid h-8 w-8 shrink-0 place-items-center rounded-full ${tone}`}
    >
      <Icon size={16} strokeWidth={2} />
    </span>
  );
}

interface MetaSegment {
  key: string;
  text: string;
  /** Long, agent- or user-written text that may truncate; short facts never do. */
  flexible?: boolean;
  className?: string;
  /** A small mark before the text (the paperclip of a file count). */
  icon?: ReactNode;
}

/**
 * A wrapping line of facts joined by "·". Each dot trails its fact inside one unbreakable group, so
 * a wrap never strands a dot on a line of its own or starts a line with one.
 */
export function InboxMetaSegments({ segments }: { segments: MetaSegment[] }) {
  return (
    <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1 text-xs text-fg-muted">
      {segments.map((segment, index) => (
        <span
          key={segment.key}
          className={`inline-flex items-center gap-1 ${segment.flexible ? 'min-w-0 max-w-full' : 'shrink-0'}`}
        >
          {segment.icon}
          <span
            className={`${segment.flexible ? 'min-w-0 truncate' : ''} ${segment.className ?? ''}`}
          >
            {segment.text}
          </span>
          {index < segments.length - 1 && <span aria-hidden="true">·</span>}
        </span>
      ))}
    </span>
  );
}

/** Second line: project (cross-project only) · chat · age · agent state or time left. */
export function InboxMetaLine({
  item,
  showProject,
  now,
}: {
  item: InboxItem;
  showProject: boolean;
  now: number;
}) {
  const left = timeLeft(item, now);
  const state = left !== null ? `${left} left` : agentStateShort(item);
  const amber = left !== null || isPausedOnItem(item);
  const segments: MetaSegment[] = [];
  if (showProject && item.projectName)
    segments.push({ key: 'project', text: item.projectName, flexible: true });
  if (item.topic) segments.push({ key: 'topic', text: item.topic, flexible: true });
  segments.push({ key: 'age', text: rowAge(item, now) });
  const files = item.fileCount ?? 0;
  // Shown at zero too when older files were left out of the count (rule 65).
  if (files > 0 || item.filesTruncated)
    segments.push({
      key: 'files',
      // The same number the item's paperclip shows ("3+" when older files are not counted).
      text: `${fileCountLabel(files, item.filesTruncated)} ${files === 1 && !item.filesTruncated ? 'file' : 'files'}`,
      icon: <Paperclip size={11} aria-hidden="true" className="shrink-0" />,
    });
  if (state)
    segments.push({ key: 'state', text: state, className: amber ? 'text-warning-fg' : '' });
  return <InboxMetaSegments segments={segments} />;
}

/**
 * Third line once someone replied: "With the agent" while the agent has the reply (listed under
 * Archived), or a green dot when the agent responded and the item came back.
 */
export function InboxReplyLine({ item, now }: { item: InboxItem; now: number }) {
  const viewerId = useQueryScope();
  const hint = rowReplyHint(item, viewerId, now);
  if (!hint) return null;
  return (
    <span className="mt-1 flex min-w-0 items-center gap-1.5 text-xs" data-testid="inbox-reply-hint">
      {item.withAgent && !['pending', 'failed'].includes(item.latestReply?.deliveryState ?? '') && (
        <span className="sam-raised shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium text-fg-secondary">
          With the agent
        </span>
      )}
      {hint.fresh && (
        <span
          aria-hidden="true"
          className="h-2 w-2 shrink-0 rounded-full bg-[var(--sam-count-active)]"
        />
      )}
      <span
        className={`min-w-0 truncate ${hint.fresh ? 'font-medium text-fg-primary' : 'text-fg-muted'}`}
      >
        {hint.text}
      </span>
    </span>
  );
}

export type InboxCheckState = 'on' | 'off' | 'some';

/** A solid checkbox mark (the control around it carries the role and label). */
export function InboxCheckMark({ state }: { state: InboxCheckState }) {
  return (
    <span
      aria-hidden="true"
      className={`grid h-5 w-5 shrink-0 place-items-center rounded-[6px] ${
        state === 'off'
          ? // An empty box needs a visible edge (3:1): the muted text colour draws it.
            'sam-well text-fg-muted shadow-[inset_0_0_0_1.5px_currentColor]'
          : 'bg-accent text-fg-on-accent'
      }`}
    >
      {state === 'on' && <Check size={13} strokeWidth={3} />}
      {state === 'some' && <Minus size={13} strokeWidth={3} />}
    </span>
  );
}

/**
 * Batch selection on a row (the Inbox page only). Primitives plus one stable callback, so the
 * row's `memo` holds while the list re-renders.
 */
export interface InboxRowSelection {
  /** For a stack: every member, some, or none. */
  selectionState: InboxCheckState;
  /** Selection mode: a tap on the row toggles it instead of opening it. */
  selecting: boolean;
  /** Toggle these items; `event.shiftKey` asks for a range. */
  onToggleSelect: (members: readonly InboxItem[], event: MouseEvent) => void;
}

/**
 * One inbox row: kind icon, the ask in one sentence, then where it came from and the agent's
 * state. A stack (several items from one chat) shows its first item and "3 from <chat>".
 * Reused by the Inbox page, the quick view and (later) "Needs you" on the Project Overview.
 */
export const InboxRow = memo(function InboxRow({
  row,
  selectedRef,
  showProject,
  now,
  onOpen,
  selectionState,
  selecting = false,
  onToggleSelect,
  children,
}: {
  row: InboxRowModel;
  selectedRef?: string | null;
  showProject: boolean;
  now: number;
  onOpen: (item: InboxItem) => void;
  /**
   * With selection the kind icon becomes a checkbox you can tap (always shown once selecting or
   * selected, on hover or keyboard focus otherwise), so selection is one tap away on a phone.
   */
  selectionState?: InboxRowSelection['selectionState'];
  selecting?: boolean;
  onToggleSelect?: InboxRowSelection['onToggleSelect'];
  /** Extra content under the row (the quick view's one-tap answers). */
  children?: ReactNode;
}) {
  const first = row.type === 'item' ? row.item : row.items[0];
  if (!first) return null;
  const stack = row.type === 'stack' ? row.items : null;
  // Under Archived a stack says when its newest member was handled.
  const stackAge = stack ? stackHandledAge(stack, now) : null;
  const selected =
    !selecting &&
    (stack ? stack.some((item) => item.ref === selectedRef) : first.ref === selectedRef);
  const selectable = selectionState !== undefined && onToggleSelect !== undefined;
  const members = stack ?? [first];
  const checked = selectable && selectionState !== 'off';
  const showCheck = selectable && (selecting || checked);
  return (
    <li className={`relative list-none ${stack ? 'pb-1.5' : ''}`} data-testid="inbox-row">
      {/* The cards behind the first one. The front card is translucent, so each back card is
          clipped to the 3px it shows below the card in front of it: unclipped, its outline and
          fill showed through the front card. */}
      {stack && (
        <>
          <span
            aria-hidden="true"
            className="absolute inset-x-5 bottom-0 h-3 rounded-b-xl border-x border-b border-[var(--sam-hairline)] bg-[var(--sam-glass-v2-fill-quiet)] [clip-path:inset(9px_0_0_0)]"
          />
          <span
            aria-hidden="true"
            className="absolute inset-x-3 bottom-[3px] h-3 rounded-b-xl border-x border-b border-[var(--sam-hairline)] bg-[var(--sam-glass-v2-fill-quiet)] [clip-path:inset(9px_0_0_0)]"
          />
        </>
      )}
      <div
        className={`group/row relative rounded-xl ${checked ? 'bg-accent-tint' : selected ? 'sam-raised' : stack ? 'bg-[var(--sam-glass-v2-fill-quiet)]' : ''}`}
      >
        <div className="flex items-start">
          {selectable && (
            <button
              type="button"
              role="checkbox"
              aria-checked={selectionState === 'some' ? 'mixed' : selectionState === 'on'}
              aria-label={
                stack
                  ? `Select ${stack.length} from ${first.topic ?? 'one chat'}`
                  : `Select: ${first.title}`
              }
              onClick={(event) => onToggleSelect(members, event)}
              className="grid min-h-11 w-12 shrink-0 cursor-pointer place-items-center self-stretch rounded-l-xl border-0 bg-transparent pl-1 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
            >
              <span
                className={
                  showCheck
                    ? 'hidden'
                    : 'contents group-focus-within/row:hidden group-hover/row:hidden'
                }
              >
                <InboxKindIcon item={first} now={now} />
              </span>
              <span
                className={`h-8 w-8 place-items-center ${showCheck ? 'grid' : 'hidden group-focus-within/row:grid group-hover/row:grid'}`}
              >
                <InboxCheckMark state={selectionState} />
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={(event) =>
              selecting && onToggleSelect ? onToggleSelect(members, event) : onOpen(first)
            }
            // While selecting, the row toggles like its checkbox, so say so.
            aria-pressed={selecting && selectable ? checked : undefined}
            aria-current={selected ? 'true' : undefined}
            data-inbox-refs={(stack ?? [first]).map((member) => member.ref).join(' ')}
            className={`flex w-full min-w-0 cursor-pointer items-start gap-3 border-0 bg-transparent py-2.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring ${selectable ? 'rounded-r-xl pr-3 pl-1' : 'rounded-xl px-3'}`}
          >
            {!selectable && <InboxKindIcon item={first} now={now} />}
            <span className="min-w-0 flex-1">
              <span className="line-clamp-3 text-[15px] leading-snug font-medium break-words text-fg-primary [overflow-wrap:anywhere]">
                <span className="sr-only">{KIND_META[first.kind].label}: </span>
                {first.title}
              </span>
              {stack ? (
                <InboxMetaSegments
                  segments={[
                    {
                      key: 'count',
                      text: `${stack.length} from ${first.topic ?? 'one chat'}`,
                      flexible: true,
                      className: 'font-medium text-fg-secondary',
                    },
                    ...(showProject && first.projectName
                      ? [{ key: 'project', text: first.projectName, flexible: true }]
                      : []),
                    ...(stackAge ? [{ key: 'age', text: stackAge }] : []),
                    ...(stack.some(isPausedOnItem)
                      ? [{ key: 'paused', text: 'paused', className: 'text-warning-fg' }]
                      : []),
                  ]}
                />
              ) : (
                <InboxMetaLine item={first} showProject={showProject} now={now} />
              )}
              <InboxReplyLine item={first} now={now} />
            </span>
          </button>
        </div>
        {children}
      </div>
    </li>
  );
});

const EMPTY_COPY: Record<InboxView, { title: string; body: string }> = {
  needs_you: {
    title: 'Nothing needs you',
    body: 'Questions, approvals, reviews and results from your agents land here.',
  },
  blocking: { title: 'No agent is waiting on you', body: 'Asks an agent is stopped on show here.' },
  tasks: { title: 'No tasks for you', body: 'Tasks agents assign to you show here.' },
  reviews: { title: 'Nothing to review', body: 'Work an agent asks you to check shows here.' },
  updates: {
    title: 'No updates',
    body: 'Finished tasks, pull requests and mentions show up here.',
  },
  archived: {
    title: 'Nothing archived',
    body: 'Items you answer or archive, and replies still with the agent, are listed here.',
  },
};

export function InboxEmptyState({
  view = 'needs_you',
  onShowUpdates,
}: {
  view?: InboxView;
  onShowUpdates?: () => void;
}) {
  const copy = EMPTY_COPY[view];
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-14 text-center" role="status">
      <span className="sam-well grid h-12 w-12 place-items-center rounded-full text-fg-muted">
        <Inbox size={22} aria-hidden="true" />
      </span>
      <p className="m-0 text-[15px] font-semibold text-fg-primary">{copy.title}</p>
      <p className="m-0 max-w-[280px] text-sm text-fg-muted">{copy.body}</p>
      {onShowUpdates && (
        <button
          type="button"
          onClick={onShowUpdates}
          className="mt-1 min-h-11 cursor-pointer border-0 bg-transparent px-2 text-sm text-accent"
        >
          See updates
        </button>
      )}
    </div>
  );
}
