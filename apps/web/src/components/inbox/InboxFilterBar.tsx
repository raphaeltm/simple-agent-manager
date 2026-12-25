import { Archive } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { INBOX_CHIPS, type InboxView } from './inbox-model';

/** Views whose count means "waiting on you" (amber); Updates stays neutral. */
const ATTENTION_VIEWS: ReadonlySet<InboxView> = new Set(['needs_you', 'blocking']);

const CHIP =
  'flex h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border-0 text-[13px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:h-9';
const CURRENT = 'sam-raised font-medium text-fg-primary';
const RESTING = 'sam-well text-fg-muted hover:text-fg-primary';

/**
 * The inbox filters: Needs you, Blocking, Tasks, Reviews and Updates scroll in one row, and
 * Archived is pinned after them. The inbox works like email (Raphaël, 2026-12-24): a handled item
 * leaves the list, and Archived, newest first, is where you go back to check on it, so it must be
 * one tap away at every width. In the scrolling row it started off-screen on phones and tablets
 * (the row's scrollbar is hidden), so it sits outside the row instead, icon-only below `lg` with
 * its name in `aria-label`. The active scrolling chip scrolls into view, so a filter chosen
 * off-screen at 375px is never hidden. The chips are toggle buttons (`aria-pressed`): each one
 * filters the same list, so they are not tabs over separate panels.
 */
export function InboxFilterBar({
  value,
  onChange,
  counts,
}: {
  value: InboxView;
  onChange: (view: InboxView) => void;
  counts: Partial<Record<InboxView, number>>;
}) {
  const currentRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    currentRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [value]);

  const archived = value === 'archived';
  return (
    <div role="group" aria-label="Inbox filters" className="flex min-w-0 items-center gap-1.5">
      {/* p-1 leaves room for the 2px focus ring and its 2px offset inside the scroller. The fade at
          the end hints that more chips scroll in; pr-5 lets the last chip scroll clear of it. */}
      <div className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto p-1 pr-5 [mask-image:linear-gradient(to_right,black_calc(100%-20px),transparent)] [scrollbar-width:none]">
        {INBOX_CHIPS.filter((chip) => chip.value !== 'archived').map((chip) => {
          const current = chip.value === value;
          const count = counts[chip.value];
          return (
            <button
              key={chip.value}
              ref={current ? currentRef : undefined}
              type="button"
              aria-pressed={current}
              aria-label={count ? `${chip.label}, ${count}` : undefined}
              onClick={() => onChange(chip.value)}
              className={`${CHIP} px-3 ${current ? CURRENT : RESTING}`}
            >
              {chip.label}
              {count !== undefined && count > 0 && (
                <span
                  aria-hidden="true"
                  className={`font-mono text-[11px] ${ATTENTION_VIEWS.has(chip.value) ? 'text-warning-fg' : ''}`}
                >
                  {count > 99 ? '99+' : count}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <button
        type="button"
        aria-pressed={archived}
        aria-label="Archived"
        title="Archived"
        onClick={() => onChange('archived')}
        className={`${CHIP} mr-1 min-w-11 justify-center px-0 sm:min-w-9 lg:px-3 ${archived ? CURRENT : RESTING}`}
      >
        <Archive size={15} aria-hidden="true" />
        <span className="hidden lg:inline">Archived</span>
      </button>
    </div>
  );
}
