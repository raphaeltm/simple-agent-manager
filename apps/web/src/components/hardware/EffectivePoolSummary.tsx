import type { SafeEffectiveCapacityPoolSummary } from '@simple-agent-manager/shared';
import { useQuery } from '@tanstack/react-query';

import { useQueryScope } from '../../hooks/useQueryScope';
import { machinesInPool } from '../../lib/own-machine';
import { machinesQueryOptions } from '../../lib/query-options';
import {
  projectDefaultCapacityPoolsQueryOptions,
  userDefaultCapacityPoolsQueryOptions,
} from '../../lib/query-options/capacity-pools';

const STATES: Record<SafeEffectiveCapacityPoolSummary['state'], string> = {
  unconfigured: 'Not configured',
  'configured-ready': 'Available',
  'configured-empty': 'Empty — no eligible offerings',
  'source-disabled': 'Unavailable — compute source disabled',
  'catalog-unavailable': 'Unavailable — catalog refresh needed',
  'migration-pending': 'Migration in progress',
};

/** Consumes the canonical safe summary, including installation capacity for ordinary users. */
export function EffectivePoolSummary({ projectId }: { projectId?: string | null }) {
  const queryScope = useQueryScope();
  const user = useQuery({
    ...userDefaultCapacityPoolsQueryOptions(queryScope),
    enabled: Boolean(queryScope) && !projectId,
  });
  const project = useQuery({
    ...projectDefaultCapacityPoolsQueryOptions(queryScope, projectId ?? ''),
    enabled: Boolean(queryScope) && Boolean(projectId),
  });
  const { data, isPending } = projectId ? project : user;
  const summary = data?.effectiveSummary;
  // A pool can hold nothing but the person's own machines, which are not offerings.
  const empty = summary?.state === 'configured-empty';
  const { data: machines, isLoading: machinesLoading } = useQuery({
    ...machinesQueryOptions(queryScope),
    enabled: Boolean(queryScope) && empty,
  });
  const ownOnly =
    empty &&
    ((summary.scope === 'user' && machinesInPool(machines, { scope: 'user' }).length > 0) ||
      (summary.scope === 'project' &&
        Boolean(projectId) &&
        machinesInPool(machines, { scope: 'project', projectId: projectId ?? '' }).length > 0));
  return (
    <div
      className="grid gap-1 text-xs min-w-0 [overflow-wrap:anywhere]"
      aria-label="Effective compute pool"
    >
      <span className="text-fg-muted">Current compute pool</span>
      <span className="text-fg-primary">
        {isPending || machinesLoading
          ? 'Loading compute pool…'
          : !summary
            ? 'Compute pool details unavailable'
            : `${summary.scope === 'installation' ? 'Installation-funded' : summary.scope === 'project' ? 'Project' : summary.scope === 'user' ? 'Personal' : 'No'} pool · ${ownOnly ? 'Your own machines' : STATES[summary.state]}`}
      </span>
      {summary?.strategy && !ownOnly && (
        <span className="text-fg-muted">
          Strategy: {summary.strategy} · {summary.availableCandidateCount} available offerings
        </span>
      )}
      {summary?.exhaustionPolicy && !ownOnly && (
        <span className="text-fg-muted">
          When full:{' '}
          {summary.exhaustionPolicy === 'queue'
            ? 'wait for capacity'
            : summary.exhaustionPolicy === 'fail'
              ? 'stop with a capacity error'
              : 'try selected alternatives in this pool'}
        </span>
      )}
    </div>
  );
}
