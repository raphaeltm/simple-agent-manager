import { Button } from '@simple-agent-manager/ui';

import {
  AGE_OPTIONS,
  type AgeId,
  type BatchFacets,
  type BatchFilters,
  EMPTY_BATCH_FILTERS,
  GROUP_BY_OPTIONS,
  type GroupBy,
  type StateId,
  type TypeGroupId,
} from './inbox-batch-model';
import { type FilterOption, toggleInSet } from './InboxBatchFilters';
import { InboxBatchSheet } from './InboxBatchSheet';

const CHIP =
  'flex h-11 max-w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-full border-0 px-3 text-[13px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring';

function Section({
  title,
  options,
  isOn,
  onToggle,
}: {
  title: string;
  options: readonly FilterOption[];
  isOn: (id: string) => boolean;
  onToggle: (id: string) => void;
}) {
  return (
    <section className="flex flex-col gap-2" aria-label={title}>
      <h3 className="m-0 text-xs font-semibold tracking-wide text-fg-muted uppercase">{title}</h3>
      <div className="flex flex-wrap gap-1.5">
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            aria-pressed={isOn(option.id)}
            onClick={() => onToggle(option.id)}
            className={`${CHIP} ${isOn(option.id) ? 'sam-raised font-medium text-fg-primary' : 'sam-well text-fg-muted'}`}
          >
            <span className="min-w-0 truncate">{option.label}</span>
            {option.count !== undefined && (
              <span className="font-mono text-[11px]">{option.count}</span>
            )}
          </button>
        ))}
      </div>
    </section>
  );
}

const AGE_FILTER_OPTIONS: FilterOption[] = AGE_OPTIONS.map(({ id, label }) => ({ id, label }));
const GROUP_FILTER_OPTIONS: FilterOption[] = GROUP_BY_OPTIONS.map(({ id, label }) => ({
  id,
  label,
}));

/** Phone: every batch filter in one sheet, as wrapping toggle chips with counts. */
export function InboxBatchFilterSheet({
  open,
  onClose,
  filters,
  setFilters,
  facets,
  groupBy,
  setGroupBy,
  showProject,
  resultCount,
}: {
  open: boolean;
  onClose: () => void;
  filters: BatchFilters;
  setFilters: (next: BatchFilters) => void;
  facets: BatchFacets;
  groupBy: GroupBy;
  setGroupBy: (next: GroupBy) => void;
  showProject: boolean;
  resultCount: number;
}) {
  return (
    <InboxBatchSheet open={open} onClose={onClose} label="Filters">
      <div className="flex items-center justify-between px-4 pt-3 pb-2">
        <h2 className="m-0 text-base font-semibold text-fg-primary">Filters</h2>
        <button
          type="button"
          onClick={() => {
            setFilters({ ...EMPTY_BATCH_FILTERS, query: filters.query });
            setGroupBy('none');
          }}
          className="min-h-11 cursor-pointer border-0 bg-transparent px-2 text-sm text-fg-muted"
        >
          Reset
        </button>
      </div>
      <div className="flex flex-col gap-5 overflow-y-auto px-4 pb-4">
        {showProject && (
          <Section
            title="Project"
            options={facets.projects}
            isOn={(id) => filters.projects.has(id)}
            onToggle={(id) =>
              setFilters({ ...filters, projects: toggleInSet(filters.projects, id) })
            }
          />
        )}
        <Section
          title="Type"
          options={facets.types}
          isOn={(id) => filters.types.has(id as TypeGroupId)}
          onToggle={(id) =>
            setFilters({ ...filters, types: toggleInSet(filters.types, id as TypeGroupId) })
          }
        />
        <Section
          title="Agent"
          options={facets.states}
          isOn={(id) => filters.states.has(id as StateId)}
          onToggle={(id) =>
            setFilters({ ...filters, states: toggleInSet(filters.states, id as StateId) })
          }
        />
        <Section
          title="Age"
          options={AGE_FILTER_OPTIONS}
          isOn={(id) => filters.age === id}
          onToggle={(id) => setFilters({ ...filters, age: id as AgeId })}
        />
        <Section
          title="Group by"
          options={GROUP_FILTER_OPTIONS}
          isOn={(id) => groupBy === id}
          onToggle={(id) => setGroupBy(id as GroupBy)}
        />
      </div>
      <div className="border-t border-[var(--sam-hairline)] p-3">
        <Button variant="primary" className="w-full" onClick={onClose}>
          Show {resultCount} item{resultCount === 1 ? '' : 's'}
        </Button>
      </div>
    </InboxBatchSheet>
  );
}
