import type { InboxItem } from '@simple-agent-manager/shared';
import { Button, useEscapeKey } from '@simple-agent-manager/ui';
import { Archive, CircleAlert, Info, X } from 'lucide-react';

import {
  type BulkPlan,
  liveRequestCount,
  planBulkArchive,
  TYPE_GROUPS,
  typeGroupOf,
} from './model';

/** PROTOTYPE ONLY. What is selected, what archiving will do, and the Archive button. */

function tally(
  items: InboxItem[],
  keyOf: (i: InboxItem) => string,
  labelOf: (key: string) => string
) {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(keyOf(item), (counts.get(keyOf(item)) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key, count]) => ({ key, label: labelOf(key), count }));
}

function Breakdown({
  title,
  rows,
  total,
}: {
  title: string;
  rows: { key: string; label: string; count: number }[];
  total: number;
}) {
  const shown = rows.slice(0, 4);
  const rest = rows.slice(4).reduce((sum, r) => sum + r.count, 0);
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="m-0 text-xs font-semibold tracking-wide text-fg-muted uppercase">{title}</h3>
      {shown.map((row) => (
        <div key={row.key} className="flex items-center gap-2 text-sm">
          <span className="min-w-0 flex-1 truncate text-fg-secondary">{row.label}</span>
          <span className="sam-well relative h-1.5 w-16 shrink-0 overflow-hidden rounded-full">
            <span
              className="absolute inset-y-0 left-0 rounded-full bg-accent"
              style={{ width: `${Math.max(6, (row.count / total) * 100)}%` }}
            />
          </span>
          <span className="w-7 shrink-0 text-right font-mono text-xs text-fg-muted">
            {row.count}
          </span>
        </div>
      ))}
      {rest > 0 && <p className="m-0 text-xs text-fg-muted">and {rest} more elsewhere</p>}
    </section>
  );
}

function Notes({
  plan,
  live,
  includeLive,
  setIncludeLive,
}: {
  plan: BulkPlan;
  live: number;
  includeLive: boolean;
  setIncludeLive: (v: boolean) => void;
}) {
  const cannotAct = plan.skipped.filter((i) => !i.canAct).length;
  return (
    <div className="flex flex-col gap-2">
      {plan.pausedAgents > 0 && (
        <p className="m-0 flex gap-2 rounded-xl bg-warning-tint px-3 py-2 text-sm text-warning-fg">
          <CircleAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span>
            <strong>
              {plan.pausedAgents} agent{plan.pausedAgents === 1 ? ' is' : 's are'} paused
            </strong>{' '}
            waiting on {plan.pausedAgents === 1 ? 'one of these' : 'these'}. Archiving tells{' '}
            {plan.pausedAgents === 1 ? 'it' : 'them'} you won&apos;t act, and they carry on without
            an answer.
          </span>
        </p>
      )}
      {live > 0 && (
        <label className="sam-well flex min-h-11 cursor-pointer items-start gap-2.5 rounded-xl px-3 py-2 text-sm text-fg-secondary">
          <input
            type="checkbox"
            checked={includeLive}
            onChange={(e) => setIncludeLive(e.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--sam-color-accent,currentColor)]"
          />
          <span>
            Also decline {live} permission, secret or approval request{live === 1 ? '' : 's'}
            <span className="block text-xs text-fg-muted">
              These can&apos;t be archived, only declined. Left alone, they stay in your inbox.
            </span>
          </span>
        </label>
      )}
      {cannotAct > 0 && (
        <p className="m-0 flex gap-2 text-xs text-fg-muted">
          <Info size={14} aria-hidden="true" className="mt-px shrink-0" />
          {cannotAct} team task{cannotAct === 1 ? '' : 's'} someone else took will be left alone.
        </p>
      )}
    </div>
  );
}

export function archiveLabel(plan: BulkPlan): string {
  const n = plan.archive.length + plan.decline.length;
  return n === 0 ? 'Nothing to archive' : `Archive ${n}`;
}

export function SelectionSummary({
  selected,
  includeLive,
  setIncludeLive,
  onArchive,
  onClear,
}: {
  selected: InboxItem[];
  includeLive: boolean;
  setIncludeLive: (v: boolean) => void;
  onArchive: (plan: BulkPlan) => void;
  onClear: () => void;
}) {
  const plan = planBulkArchive(selected, includeLive);
  const live = liveRequestCount(selected);
  const n = plan.archive.length + plan.decline.length;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="selection-summary">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--sam-hairline)] px-4 py-3">
        <h2 className="m-0 text-lg font-semibold text-fg-primary">{selected.length} selected</h2>
        <button
          type="button"
          onClick={onClear}
          className="min-h-11 cursor-pointer border-0 bg-transparent px-2 text-sm text-fg-muted hover:text-fg-primary sm:min-h-9"
        >
          Clear
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 py-4">
        <Breakdown
          title="By project"
          total={selected.length}
          rows={tally(
            selected,
            (i) => i.projectId,
            (key) => selected.find((i) => i.projectId === key)?.projectName ?? key
          )}
        />
        <Breakdown
          title="By type"
          total={selected.length}
          rows={tally(
            selected,
            (i) => typeGroupOf(i.kind),
            (key) => TYPE_GROUPS.find((g) => g.id === key)?.label ?? key
          )}
        />
        <Notes plan={plan} live={live} includeLive={includeLive} setIncludeLive={setIncludeLive} />
      </div>
      <div className="flex flex-col gap-2 border-t border-[var(--sam-hairline)] p-3">
        <Button
          variant="primary"
          disabled={n === 0}
          onClick={() => onArchive(plan)}
          className="w-full"
        >
          <Archive size={16} aria-hidden="true" /> {archiveLabel(plan)}
        </Button>
        <p className="m-0 text-center text-xs text-fg-muted">You can undo for a few seconds.</p>
      </div>
    </div>
  );
}

/** Phone: the bar pinned under the list while something is selected. */
export function MobileSelectionBar({
  count,
  plan,
  onReview,
  onArchive,
  onClear,
}: {
  count: number;
  plan: BulkPlan;
  onReview: () => void;
  onArchive: () => void;
  onClear: () => void;
}) {
  const n = plan.archive.length + plan.decline.length;
  return (
    <div
      className="sam-glass sam-glass--slab sam-glass-rim sam-glass-live fixed inset-x-3 bottom-3 z-40 flex flex-col gap-1 rounded-[var(--sam-radius-slab)] p-2"
      data-testid="mobile-selection-bar"
    >
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-label="Clear selection"
          onClick={onClear}
          className="grid h-11 w-11 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-fg-muted"
        >
          <X size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onReview}
          className="flex min-h-11 min-w-0 flex-1 cursor-pointer flex-col items-start justify-center border-0 bg-transparent text-left"
        >
          <span className="text-sm font-semibold text-fg-primary">{count} selected</span>
          <span className="text-xs text-accent">See what&apos;s in it</span>
        </button>
        <Button variant="primary" disabled={n === 0} onClick={onArchive}>
          <Archive size={16} aria-hidden="true" /> {n === 0 ? 'Archive' : `Archive ${n}`}
        </Button>
      </div>
    </div>
  );
}

/** Phone: the selection summary as a bottom sheet. */
export function SelectionSheet({
  open,
  onClose,
  children,
}: {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  useEscapeKey(onClose, open);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end">
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 border-0 bg-black/50"
      />
      <div
        role="dialog"
        aria-label="Selection"
        className="sam-glass sam-glass-rim sam-glass-live relative flex max-h-[85vh] flex-col rounded-t-[var(--sam-radius-pane)]"
      >
        {children}
      </div>
    </div>
  );
}

/** "Archived 23 · Undo", for a few seconds after a bulk archive. */
export function UndoBar({
  text,
  onUndo,
  onDismiss,
  raised,
}: {
  text: string;
  onUndo: () => void;
  onDismiss: () => void;
  raised: boolean;
}) {
  return (
    <div
      role="status"
      className={`sam-glass sam-glass--slab sam-glass-rim sam-glass-live fixed inset-x-3 z-50 mx-auto flex max-w-[420px] items-center gap-2 rounded-[var(--sam-radius-slab)] py-1.5 pr-1.5 pl-4 ${raised ? 'bottom-28' : 'bottom-4'}`}
    >
      <span className="min-w-0 flex-1 text-sm text-fg-primary">{text}</span>
      <Button variant="raised" size="sm" onClick={onUndo}>
        Undo
      </Button>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={onDismiss}
        className="grid h-9 w-9 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-fg-muted"
      >
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
