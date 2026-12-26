import { queryOptions } from '@tanstack/react-query';

import { listMachines } from '../api/machines';

export const machineQueryKeys = {
  all: (queryScope: string) => ['auth', queryScope, 'machines'] as const,
  list: (queryScope: string) => [...machineQueryKeys.all(queryScope), 'list'] as const,
};

/** The caller's own machines, and what they may add. */
export function machinesQueryOptions(queryScope: string) {
  return queryOptions({
    queryKey: machineQueryKeys.list(queryScope),
    queryFn: listMachines,
    enabled: Boolean(queryScope),
  });
}
