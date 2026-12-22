import { queryOptions } from '@tanstack/react-query';

import { getTwoFactorStatus } from '../api/two-factor';

/** Two-factor status is identity-scoped and never persisted (it describes credentials). */
export const twoFactorQueryKeys = {
  all: (scope: string) => ['auth', scope, 'two-factor'] as const,
  status: (scope: string) => [...twoFactorQueryKeys.all(scope), 'status'] as const,
};

export const twoFactorStatusQueryOptions = (scope: string) =>
  queryOptions({
    queryKey: twoFactorQueryKeys.status(scope),
    queryFn: getTwoFactorStatus,
    enabled: Boolean(scope),
  });
