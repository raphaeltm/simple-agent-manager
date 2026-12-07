import type { InboxItem } from '@simple-agent-manager/shared';
import { Button, SearchField, useClickOutside, useEscapeKey } from '@simple-agent-manager/ui';
import { Check, ChevronDown, Layers, SlidersHorizontal, X } from 'lucide-react';
import { type ReactNode, useCallback, useRef, useState } from 'react';

import {
  activeFilterCount,
  AGE_OPTIONS,
  type AgeId,
  type BatchFilters,
  EMPTY_FILTERS,
  facetCounts,
  type GroupBy,
  STATE_OPTIONS,
  type StateId,
  stateOf,
  TYPE_GROUPS,
  type TypeGroupId,
  typeGroupOf,
} from './model';

/** PROTOTYPE ONLY. Search, facet menus (desktop) / filter sheet (phone), and active-filter pills. */

const PILL =
  'flex h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border-0 px-3 text-[13px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:h-9';

interface Option {
  id: string;
  label: string;
  count?: number;
}

function toggle<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

export interface FacetModel {
  projects: Option[];
  types: Option[];
  states: Option[];
}

/** Options with counts that react to the other filters (faceted search). */
export function buildFacets(
  items: InboxItem[],
  filters: BatchFilters,
  now: number,
  projectNames: Map<string, string>
): FacetModel {
  const projectCounts = facetCounts(items, filters, now, 'projects', (i) => i.projectId);
  const typeCounts = facetCounts(items, filters, now, 'types', (i) => typeGroupOf(i.kind));
  const stateCounts = facetCounts(items, filters, now, 'states', (i) => stateOf(i));
  return {
    projects: [...projectNames.entries()]
      .map(([id, label]) => ({ id, label, count: projectCounts.get(id) ?? 0 }))
      .filter((o) => o.count > 0 || filters.projects.has(o.id))
      .sort((a, b) => b.count - a.count),
    types: TYPE_GROUPS.map((g) => ({
      id: g.id,
      label: g.label,
      count: typeCounts.get(g.id) ?? 0,
    })).filter((o) => o.count > 0 || filters.types.has(o.id)),
    states: STATE_OPTIONS.map((s) => ({
      id: s.id,
      label: s.label,
      count: stateCounts.get(s.id) ?? 0,
    })),
  };
}

function OptionList({
  options,
  selected,
  onToggle,
  single,
}: {
  options: Option[];
  selected: (id: string) => boolean;
  onToggle: (id: string) => void;
  single?: boolean;
}) {
  return (
    <div role="group" className="flex flex-col">
      {options.map((option) => {
        const on = selected(option.id);
        return (
          <button
            key={option.id}
            type="button"
            role={single ? 'menuitemradio' : 'menuitemcheckbox'}
            aria-checked={on}
            onClick={() => onToggle(option.id)}
            className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-[10px] border-0 bg-transparent px-2.5 text-left text-sm text-fg-primary hover:bg-[var(--sam-glass-v2-raised)] focus-visible:outline-2 focus-visible:outline-focus-ring sm:min-h-9"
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
    </div>
  );
}

/** A filter chip that drops a menu of options. Desktop only. */
function FacetMenu({
  label,
  activeLabel,
  icon,
  children,
}: {
  label: string;
  /** Shown instead of `label` when the facet is narrowing the list. */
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
        onClick={() => setOpen((v) => !v)}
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

function summary(options: Option[], selected: ReadonlySet<string>, noun: string): string | null {
  if (selected.size === 0) return null;
  if (selected.size === 1) return options.find((o) => selected.has(o.id))?.label ?? `1 ${noun}`;
  return `${selected.size} ${noun}`;
}

export interface FilterControlsProps {
  filters: BatchFilters;
  setFilters: (next: BatchFilters) => void;
  facets: FacetModel;
  groupBy: GroupBy;
  setGroupBy: (next: GroupBy) => void;
  isMobile: boolean;
  onOpenSheet: () => void;
}

const GROUP_OPTIONS: { id: GroupBy; label: string }[] = [
  { id: 'none', label: 'No grouping' },
  { id: 'project', label: 'Project' },
  { id: 'type', label: 'Type' },
  { id: 'chat', label: 'Chat' },
];

export function FilterControls({
  filters,
  setFilters,
  facets,
  groupBy,
  setGroupBy,
  isMobile,
  onOpenSheet,
}: FilterControlsProps) {
  const count = activeFilterCount(filters);
  const age = AGE_OPTIONS.find((o) => o.id === filters.age);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <SearchField
          value={filters.query}
          onValueChange={(query) => setFilters({ ...filters, query })}
          placeholder="Search titles, chats, projects"
          className="min-w-0 flex-1"
        />
        {isMobile && (
          <button
            type="button"
            onClick={onOpenSheet}
            aria-label={count ? `Filters, ${count} on` : 'Filters'}
            className={`${PILL} ${count ? 'sam-raised font-medium text-fg-primary' : 'sam-well text-fg-muted'}`}
          >
            <SlidersHorizontal size={15} aria-hidden="true" />
            {count > 0 && <span className="font-mono text-[11px]">{count}</span>}
          </button>
        )}
      </div>
      {!isMobile && (
        <div className="flex flex-wrap items-center gap-1.5">
          <FacetMenu
            label="Project"
            activeLabel={summary(facets.projects, filters.projects, 'projects')}
          >
            {() => (
              <OptionList
                options={facets.projects}
                selected={(id) => filters.projects.has(id)}
                onToggle={(id) =>
                  setFilters({ ...filters, projects: toggle(filters.projects, id) })
                }
              />
            )}
          </FacetMenu>
          <FacetMenu label="Type" activeLabel={summary(facets.types, filters.types, 'types')}>
            {() => (
              <OptionList
                options={facets.types}
                selected={(id) => filters.types.has(id as TypeGroupId)}
                onToggle={(id) =>
                  setFilters({ ...filters, types: toggle(filters.types, id as TypeGroupId) })
                }
              />
            )}
          </FacetMenu>
          <FacetMenu label="Agent" activeLabel={summary(facets.states, filters.states, 'states')}>
            {() => (
              <OptionList
                options={facets.states}
                selected={(id) => filters.states.has(id as StateId)}
                onToggle={(id) =>
                  setFilters({ ...filters, states: toggle(filters.states, id as StateId) })
                }
              />
            )}
          </FacetMenu>
          <FacetMenu label="Age" activeLabel={filters.age === 'any' ? null : (age?.label ?? null)}>
            {(close) => (
              <OptionList
                single
                options={AGE_OPTIONS.map((o) => ({ id: o.id, label: o.label }))}
                selected={(id) => filters.age === id}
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
            activeLabel={
              groupBy === 'none'
                ? null
                : `By ${GROUP_OPTIONS.find((g) => g.id === groupBy)?.label.toLowerCase()}`
            }
          >
            {(close) => (
              <OptionList
                single
                options={GROUP_OPTIONS}
                selected={(id) => groupBy === id}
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
              onClick={() => setFilters({ ...EMPTY_FILTERS, query: filters.query })}
              className="min-h-9 cursor-pointer border-0 bg-transparent px-2 text-xs text-fg-muted hover:text-fg-primary"
            >
              Clear filters
            </button>
          )}
        </div>
      )}
      {/* Desktop chips already name what they filter; the phone hides them in a sheet, so it
          lists active filters as removable pills. */}
      {isMobile && <ActivePills filters={filters} setFilters={setFilters} facets={facets} />}
    </div>
  );
}

/** Removable pills for every active filter, plus Clear all. */
function ActivePills({
  filters,
  setFilters,
  facets,
}: {
  filters: BatchFilters;
  setFilters: (next: BatchFilters) => void;
  facets: FacetModel;
}) {
  const pills: { key: string; label: string; remove: () => void }[] = [];
  for (const id of filters.projects)
    pills.push({
      key: `p-${id}`,
      label: facets.projects.find((o) => o.id === id)?.label ?? id,
      remove: () => setFilters({ ...filters, projects: toggle(filters.projects, id) }),
    });
  for (const id of filters.types)
    pills.push({
      key: `t-${id}`,
      label: TYPE_GROUPS.find((g) => g.id === id)?.label ?? id,
      remove: () => setFilters({ ...filters, types: toggle(filters.types, id) }),
    });
  for (const id of filters.states)
    pills.push({
      key: `s-${id}`,
      label: STATE_OPTIONS.find((s) => s.id === id)?.label ?? id,
      remove: () => setFilters({ ...filters, states: toggle(filters.states, id) }),
    });
  if (filters.age !== 'any')
    pills.push({
      key: 'age',
      label: AGE_OPTIONS.find((o) => o.id === filters.age)?.label ?? filters.age,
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
          aria-label={`Remove filter ${pill.label}`}
          className="flex min-h-9 max-w-full cursor-pointer items-center gap-1 rounded-full border-0 bg-accent-tint px-2.5 text-xs font-medium text-accent"
        >
          <span className="min-w-0 truncate">{pill.label}</span>
          <X size={12} aria-hidden="true" className="shrink-0" />
        </button>
      ))}
      <button
        type="button"
        onClick={() => setFilters({ ...EMPTY_FILTERS, query: filters.query })}
        className="min-h-9 cursor-pointer border-0 bg-transparent px-2 text-xs text-fg-muted hover:text-fg-primary"
      >
        Clear all
      </button>
    </div>
  );
}

/** Phone: every facet in one bottom sheet, as wrapping toggle chips. */
export function FilterSheet({
  open,
  onClose,
  filters,
  setFilters,
  facets,
  groupBy,
  setGroupBy,
  resultCount,
}: {
  open: boolean;
  onClose: () => void;
  filters: BatchFilters;
  setFilters: (next: BatchFilters) => void;
  facets: FacetModel;
  groupBy: GroupBy;
  setGroupBy: (next: GroupBy) => void;
  resultCount: number;
}) {
  useEscapeKey(onClose, open);
  if (!open) return null;
  const section = (
    title: string,
    options: Option[],
    on: (id: string) => boolean,
    flip: (id: string) => void
  ) => (
    <section className="flex flex-col gap-2">
      <h3 className="m-0 text-xs font-semibold tracking-wide text-fg-muted uppercase">{title}</h3>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            aria-pressed={on(o.id)}
            onClick={() => flip(o.id)}
            className={`${PILL} max-w-full ${on(o.id) ? 'sam-raised font-medium text-fg-primary' : 'sam-well text-fg-muted'}`}
          >
            <span className="min-w-0 truncate">{o.label}</span>
            {o.count !== undefined && <span className="font-mono text-[11px]">{o.count}</span>}
          </button>
        ))}
      </div>
    </section>
  );
  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end">
      <button
        type="button"
        aria-label="Close filters"
        onClick={onClose}
        className="absolute inset-0 border-0 bg-black/50"
      />
      <div
        role="dialog"
        aria-label="Filters"
        className="sam-glass sam-glass-rim sam-glass-live relative flex max-h-[85vh] flex-col rounded-t-[var(--sam-radius-pane)]"
      >
        <div className="flex items-center justify-between px-4 pt-3 pb-2">
          <h2 className="m-0 text-base font-semibold text-fg-primary">Filters</h2>
          <button
            type="button"
            onClick={() => setFilters({ ...EMPTY_FILTERS, query: filters.query })}
            className="min-h-11 cursor-pointer border-0 bg-transparent px-2 text-sm text-fg-muted"
          >
            Reset
          </button>
        </div>
        <div className="flex flex-col gap-5 overflow-y-auto px-4 pb-4">
          {section(
            'Project',
            facets.projects,
            (id) => filters.projects.has(id),
            (id) => setFilters({ ...filters, projects: toggle(filters.projects, id) })
          )}
          {section(
            'Type',
            facets.types,
            (id) => filters.types.has(id as TypeGroupId),
            (id) => setFilters({ ...filters, types: toggle(filters.types, id as TypeGroupId) })
          )}
          {section(
            'Agent',
            facets.states,
            (id) => filters.states.has(id as StateId),
            (id) => setFilters({ ...filters, states: toggle(filters.states, id as StateId) })
          )}
          {section(
            'Age',
            AGE_OPTIONS.map((o) => ({ id: o.id, label: o.label })),
            (id) => filters.age === id,
            (id) => setFilters({ ...filters, age: id as AgeId })
          )}
          {section(
            'Group by',
            GROUP_OPTIONS,
            (id) => groupBy === id,
            (id) => setGroupBy(id as GroupBy)
          )}
        </div>
        <div className="border-t border-[var(--sam-hairline)] p-3">
          <Button variant="primary" className="w-full" onClick={onClose}>
            Show {resultCount} item{resultCount === 1 ? '' : 's'}
          </Button>
        </div>
      </div>
    </div>
  );
}
