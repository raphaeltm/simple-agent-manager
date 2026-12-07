import { SearchField, useClickOutside, useEscapeKey } from '@simple-agent-manager/ui';
import { Check, ChevronDown, Layers, SlidersHorizontal, X } from 'lucide-react';
import { type ReactNode, useCallback, useRef, useState } from 'react';

import {
  activeFilterCount,
  AGE_OPTIONS,
  type AgeId,
  type BatchFacets,
  type BatchFilters,
  EMPTY_BATCH_FILTERS,
  GROUP_BY_OPTIONS,
  type GroupBy,
  STATE_OPTIONS,
  type StateId,
  TYPE_GROUPS,
  type TypeGroupId,
} from './inbox-batch-model';

/**
 * The Inbox's batch filters: search, then Project (cross-project Inbox only), Type, Agent, Age
 * and Group. Desktop shows each as a chip with a menu; a phone shows one Filters button that opens
 * `InboxBatchFilterSheet`, and lists the active filters as removable pills.
 */

const PILL =
  'flex h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border-0 px-3 text-[13px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:h-9';

export interface FilterOption {
  id: string;
  label: string;
  count?: number;
}

export function toggleInSet<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

function OptionList({
  options,
  isOn,
  onToggle,
  single,
}: {
  options: readonly FilterOption[];
  isOn: (id: string) => boolean;
  onToggle: (id: string) => void;
  single?: boolean;
}) {
  return (
    <>
      {options.map((option) => {
        const on = isOn(option.id);
        return (
          <button
            key={option.id}
            type="button"
            role={single ? 'menuitemradio' : 'menuitemcheckbox'}
            aria-checked={on}
            onClick={() => onToggle(option.id)}
            className="flex min-h-11 w-full shrink-0 cursor-pointer items-center gap-2.5 rounded-[10px] border-0 bg-transparent px-2.5 text-left text-sm text-fg-primary hover:bg-[var(--sam-glass-v2-raised)] focus-visible:outline-2 focus-visible:outline-focus-ring sm:min-h-9"
          >
            <span
              aria-hidden="true"
              className={`grid h-[18px] w-[18px] shrink-0 place-items-center ${single ? 'rounded-full' : 'rounded-[5px]'} ${on ? 'bg-accent text-fg-on-accent' : 'sam-well'}`}
            >
              {on && <Check size={12} strokeWidth={3} />}
            </span>
            <span className="min-w-0 flex-1 truncate">{option.label}</span>
            {option.count !== undefined && (
              <span className="shrink-0 font-mono text-[11px] text-fg-muted">{option.count}</span>
            )}
          </button>
        );
      })}
    </>
  );
}

function FacetMenu({
  label,
  activeLabel,
  icon,
  children,
}: {
  label: string;
  /** Shown instead of `label` while this facet narrows the list. */
  activeLabel: string | null;
  icon?: ReactNode;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useClickOutside(ref, close, open);
  useEscapeKey(close, open);
  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((value) => !value)}
        className={`${PILL} ${activeLabel ? 'sam-raised font-medium text-fg-primary' : 'sam-well text-fg-muted hover:text-fg-primary'}`}
      >
        {icon}
        <span className="max-w-[160px] truncate">{activeLabel ?? label}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={label}
          className="sam-glass sam-glass-rim sam-glass-live absolute top-full left-0 z-50 mt-1 flex max-h-[360px] w-64 flex-col overflow-y-auto rounded-[14px] p-1"
        >
          {children(close)}
        </div>
      )}
    </div>
  );
}

function summary(
  options: readonly FilterOption[],
  selected: ReadonlySet<string>,
  noun: string
): string | null {
  if (selected.size === 0) return null;
  if (selected.size === 1)
    return options.find((option) => selected.has(option.id))?.label ?? `1 ${noun}`;
  return `${selected.size} ${noun}`;
}

const AGE_FILTER_OPTIONS: FilterOption[] = AGE_OPTIONS.map(({ id, label }) => ({ id, label }));
const GROUP_FILTER_OPTIONS: FilterOption[] = GROUP_BY_OPTIONS.map(({ id, label }) => ({
  id,
  label,
}));

export interface InboxBatchFiltersProps {
  filters: BatchFilters;
  setFilters: (next: BatchFilters) => void;
  facets: BatchFacets;
  groupBy: GroupBy;
  setGroupBy: (next: GroupBy) => void;
  /** The cross-project Inbox filters by project; one project's Inbox does not. */
  showProject: boolean;
  isMobile: boolean;
  onOpenSheet: () => void;
}

export function InboxBatchFilters({
  filters,
  setFilters,
  facets,
  groupBy,
  setGroupBy,
  showProject,
  isMobile,
  onOpenSheet,
}: InboxBatchFiltersProps) {
  const count = activeFilterCount(filters);
  const age = AGE_OPTIONS.find((option) => option.id === filters.age);
  const groupLabel = GROUP_BY_OPTIONS.find((option) => option.id === groupBy)?.label;
  return (
    <div className="flex flex-col gap-2" data-testid="inbox-batch-filters">
      <div className="flex items-center gap-2">
        <SearchField
          value={filters.query}
          onValueChange={(query) => setFilters({ ...filters, query })}
          placeholder={showProject ? 'Search titles, chats, projects' : 'Search titles and chats'}
          label="Search the inbox"
          className="min-w-0 flex-1"
        />
        {isMobile && (
          <button
            type="button"
            onClick={onOpenSheet}
            aria-label={count ? `Filters, ${count} on` : 'Filters'}
            className={`${PILL} ${count || groupBy !== 'none' ? 'sam-raised font-medium text-fg-primary' : 'sam-well text-fg-muted'}`}
          >
            <SlidersHorizontal size={15} aria-hidden="true" />
            {count > 0 && <span className="font-mono text-[11px]">{count}</span>}
          </button>
        )}
      </div>
      {isMobile ? (
        <ActiveFilterPills filters={filters} setFilters={setFilters} facets={facets} />
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          {showProject && (
            <FacetMenu
              label="Project"
              activeLabel={summary(facets.projects, filters.projects, 'projects')}
            >
              {() => (
                <OptionList
                  options={facets.projects}
                  isOn={(id) => filters.projects.has(id)}
                  onToggle={(id) =>
                    setFilters({ ...filters, projects: toggleInSet(filters.projects, id) })
                  }
                />
              )}
            </FacetMenu>
          )}
          <FacetMenu label="Type" activeLabel={summary(facets.types, filters.types, 'types')}>
            {() => (
              <OptionList
                options={facets.types}
                isOn={(id) => filters.types.has(id as TypeGroupId)}
                onToggle={(id) =>
                  setFilters({ ...filters, types: toggleInSet(filters.types, id as TypeGroupId) })
                }
              />
            )}
          </FacetMenu>
          <FacetMenu label="Agent" activeLabel={summary(facets.states, filters.states, 'states')}>
            {() => (
              <OptionList
                options={facets.states}
                isOn={(id) => filters.states.has(id as StateId)}
                onToggle={(id) =>
                  setFilters({ ...filters, states: toggleInSet(filters.states, id as StateId) })
                }
              />
            )}
          </FacetMenu>
          <FacetMenu label="Age" activeLabel={filters.age === 'any' ? null : (age?.label ?? null)}>
            {(close) => (
              <OptionList
                single
                options={AGE_FILTER_OPTIONS}
                isOn={(id) => filters.age === id}
                onToggle={(id) => {
                  setFilters({ ...filters, age: id as AgeId });
                  close();
                }}
              />
            )}
          </FacetMenu>
          <span aria-hidden="true" className="mx-1 h-5 w-px bg-[var(--sam-hairline)]" />
          <FacetMenu
            label="Group"
            icon={<Layers size={14} aria-hidden="true" />}
            activeLabel={groupBy === 'none' ? null : `By ${groupLabel?.toLowerCase()}`}
          >
            {(close) => (
              <OptionList
                single
                options={GROUP_FILTER_OPTIONS}
                isOn={(id) => groupBy === id}
                onToggle={(id) => {
                  setGroupBy(id as GroupBy);
                  close();
                }}
              />
            )}
          </FacetMenu>
          {count > 0 && (
            <button
              type="button"
              onClick={() => setFilters({ ...EMPTY_BATCH_FILTERS, query: filters.query })}
              className="min-h-9 cursor-pointer border-0 bg-transparent px-2 text-xs text-fg-muted hover:text-fg-primary"
            >
              Clear filters
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Phone: every active filter as a removable pill, plus Clear all. */
function ActiveFilterPills({
  filters,
  setFilters,
  facets,
}: {
  filters: BatchFilters;
  setFilters: (next: BatchFilters) => void;
  facets: BatchFacets;
}) {
  const pills: { key: string; label: string; remove: () => void }[] = [];
  for (const id of filters.projects)
    pills.push({
      key: `project:${id}`,
      label: facets.projects.find((option) => option.id === id)?.label ?? 'Project',
      remove: () => setFilters({ ...filters, projects: toggleInSet(filters.projects, id) }),
    });
  for (const id of filters.types)
    pills.push({
      key: `type:${id}`,
      label: TYPE_GROUPS.find((group) => group.id === id)?.label ?? id,
      remove: () => setFilters({ ...filters, types: toggleInSet(filters.types, id) }),
    });
  for (const id of filters.states)
    pills.push({
      key: `state:${id}`,
      label: STATE_OPTIONS.find((state) => state.id === id)?.label ?? id,
      remove: () => setFilters({ ...filters, states: toggleInSet(filters.states, id) }),
    });
  if (filters.age !== 'any')
    pills.push({
      key: 'age',
      label: AGE_OPTIONS.find((option) => option.id === filters.age)?.label ?? filters.age,
      remove: () => setFilters({ ...filters, age: 'any' }),
    });
  if (pills.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label="Active filters">
      {pills.map((pill) => (
        <button
          key={pill.key}
          type="button"
          onClick={pill.remove}
          aria-label={`Remove filter: ${pill.label}`}
          className="flex min-h-9 max-w-full cursor-pointer items-center gap-1 rounded-full border-0 bg-accent-tint px-2.5 text-xs font-medium text-accent"
        >
          <span className="min-w-0 truncate">{pill.label}</span>
          <X size={12} aria-hidden="true" className="shrink-0" />
        </button>
      ))}
      <button
        type="button"
        onClick={() => setFilters({ ...EMPTY_BATCH_FILTERS, query: filters.query })}
        className="min-h-9 cursor-pointer border-0 bg-transparent px-2 text-xs text-fg-muted"
      >
        Clear all
      </button>
    </div>
  );
}
