import type { InboxItem } from '@simple-agent-manager/shared';
import { Button } from '@simple-agent-manager/ui';
import { Archive, CircleAlert, Info, X } from 'lucide-react';

import {
  type BulkArchivePlan,
  isLiveRequest,
  planBulkArchive,
  TYPE_GROUPS,
  typeGroupOf,
} from './inbox-batch-model';

/**
 * What is selected and what Archive will do with it: a breakdown by project and by type, a note
 * when agents are paused on the selection (archive does not tell them), the opt-in for live
 * requests, and the Archive button. The desktop Inbox shows it in place of the open item; a
 * phone shows it in a sheet from the selection bar.
 */

interface TallyRow {
  key: string;
  label: string;
  count: number;
}

function tally(
  items: readonly InboxItem[],
  keyOf: (item: InboxItem) => string,
  labelOf: (item: InboxItem) => string
): TallyRow[] {
  const rows = new Map<string, TallyRow>();
  for (const item of items) {
    const key = keyOf(item);
    const row = rows.get(key);
    if (row) row.count += 1;
    else rows.set(key, { key, label: labelOf(item), count: 1 });
  }
  return [...rows.values()].sort((a, b) => b.count - a.count);
}

/** Rows shown per breakdown before "and N more". */
const BREAKDOWN_ROWS = 4;

function Breakdown({ title, rows, total }: { title: string; rows: TallyRow[]; total: number }) {
  const shown = rows.slice(0, BREAKDOWN_ROWS);
  const rest = rows.slice(BREAKDOWN_ROWS).reduce((sum, row) => sum + row.count, 0);
  return (
    <section className="flex flex-col gap-1.5" aria-label={title}>
      <h3 className="m-0 text-xs font-semibold tracking-wide text-fg-muted uppercase">{title}</h3>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {shown.map((row) => (
          <li key={row.key} className="flex items-center gap-2 text-sm">
            <span className="min-w-0 flex-1 truncate text-fg-secondary">{row.label}</span>
            <span
              aria-hidden="true"
              className="sam-well relative h-1.5 w-16 shrink-0 overflow-hidden rounded-full"
            >
              <span
                className="absolute inset-y-0 left-0 rounded-full bg-accent"
                style={{ width: `${Math.max(6, (row.count / total) * 100)}%` }}
              />
            </span>
            <span className="w-8 shrink-0 text-right font-mono text-xs text-fg-muted">
              {row.count}
            </span>
          </li>
        ))}
      </ul>
      {rest > 0 && <p className="m-0 text-xs text-fg-muted">and {rest} more</p>}
    </section>
  );
}

export function archiveButtonLabel(plan: BulkArchivePlan): string {
  return plan.send.length === 0 ? 'Archive' : `Archive ${plan.send.length}`;
}

export function InboxSelectionSummary({
  selected,
  showProject,
  includeLive,
  setIncludeLive,
  onArchive,
  onClear,
  hint,
}: {
  selected: readonly InboxItem[];
  showProject: boolean;
  /** Why a row click now selects instead of opening (desktop). */
  hint?: string;
  includeLive: boolean;
  setIncludeLive: (value: boolean) => void;
  onArchive: (plan: BulkArchivePlan) => void;
  onClear: () => void;
}) {
  const plan = planBulkArchive(selected, includeLive);
  const live = selected.filter((item) => item.canAct && isLiveRequest(item)).length;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="inbox-selection-summary">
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
        {hint && <p className="m-0 text-xs text-fg-muted">{hint}</p>}
        {showProject && (
          <Breakdown
            title="By project"
            total={selected.length}
            rows={tally(
              selected,
              (item) => item.projectId,
              (item) => item.projectName ?? 'Unnamed project'
            )}
          />
        )}
        <Breakdown
          title="By type"
          total={selected.length}
          rows={tally(
            selected,
            (item) => typeGroupOf(item.kind),
            (item) => TYPE_GROUPS.find((group) => group.id === typeGroupOf(item.kind))?.label ?? ''
          )}
        />
        {plan.pausedAgents > 0 && (
          <p
            className="m-0 flex gap-2 rounded-xl bg-warning-tint px-3 py-2 text-sm text-warning-fg"
            data-testid="inbox-paused-note"
          >
            <CircleAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
            <span>
              <strong>
                {plan.pausedAgents === 1
                  ? 'An agent is paused'
                  : `${plan.pausedAgents} agents are paused`}
              </strong>{' '}
              waiting on these. Archiving doesn&apos;t tell{' '}
              {plan.pausedAgents === 1 ? 'it' : 'them'}:{' '}
              {plan.pausedAgents === 1 ? 'it stays' : 'they stay'} paused until you write in the
              chat or the request times out.
            </span>
          </p>
        )}
        {live > 0 && (
          <label className="sam-well flex min-h-11 cursor-pointer items-start gap-2.5 rounded-xl px-3 py-2 text-sm text-fg-secondary">
            <input
              type="checkbox"
              checked={includeLive}
              onChange={(event) => setIncludeLive(event.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--sam-color-accent)]"
            />
            <span>
              Also archive {live} permission, secret or approval request{live === 1 ? '' : 's'}
              <span className="mt-0.5 block text-xs text-fg-muted">
                A secret request is declined and an approval denied. A permission leaves your inbox
                but stays answerable in its chat. Left out, they expire on their own.
              </span>
            </span>
          </label>
        )}
        {plan.notYours.length > 0 && (
          <p className="m-0 flex gap-2 text-xs text-fg-muted">
            <Info size={14} aria-hidden="true" className="mt-px shrink-0" />
            {plan.notYours.length === 1
              ? 'One item someone else took is left alone.'
              : `${plan.notYours.length} items someone else took are left alone.`}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-2 border-t border-[var(--sam-hairline)] p-3">
        <Button
          variant="primary"
          disabled={plan.send.length === 0}
          onClick={() => onArchive(plan)}
          className="w-full"
        >
          <Archive size={16} aria-hidden="true" /> {archiveButtonLabel(plan)}
        </Button>
        <p className="m-0 text-center text-xs text-fg-muted">You can undo for a few seconds.</p>
      </div>
    </div>
  );
}

/** Phone: the bar pinned under the list while something is selected. */
export function InboxSelectionBar({
  count,
  plan,
  onReview,
  onArchive,
  onClear,
}: {
  count: number;
  plan: BulkArchivePlan;
  onReview: () => void;
  onArchive: () => void;
  onClear: () => void;
}) {
  return (
    <div
      className="sam-glass sam-glass--slab sam-glass-rim sam-glass-live fixed inset-x-3 bottom-3 z-40 flex items-center gap-1 rounded-[var(--sam-radius-slab)] p-2"
      data-testid="inbox-selection-bar"
    >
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
        <span className="text-sm font-semibold text-fg-primary" aria-live="polite">
          {count} selected
        </span>
        <span className="text-xs text-accent">See what&apos;s in it</span>
      </button>
      <Button variant="primary" disabled={plan.send.length === 0} onClick={onArchive}>
        <Archive size={16} aria-hidden="true" /> {archiveButtonLabel(plan)}
      </Button>
    </div>
  );
}
