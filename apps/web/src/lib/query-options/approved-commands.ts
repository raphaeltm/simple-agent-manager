/**
 * Query keys and options for a chat's approved commands.
 *
 * Keys follow the barrel's invariant, `['auth', queryScope, 'approved-commands', operation, …]`.
 * The domain is not in the persistence allowlist (`query-persist-config.ts`): the view carries
 * command lines and redacted output tails, which stay in memory only. It never carries a secret
 * value, and approvals do not go through `useMutation`, so neither cache holds one.
 */
import type { ApprovedCommandsView } from '@simple-agent-manager/shared';
import { queryOptions } from '@tanstack/react-query';

import { ApiClientError, getApprovedCommands } from '../api';
import { APPROVED_COMMANDS_RUNNING_POLL_MS } from '../poll-intervals';

export const approvedCommandsQueryKeys = {
  all: (queryScope: string) => ['auth', queryScope, 'approved-commands'] as const,
  view: (queryScope: string, projectId: string, sessionId: string) =>
    [...approvedCommandsQueryKeys.all(queryScope), 'view', projectId, sessionId] as const,
};

/** True while any run can still change on its own, so the view is worth re-reading. */
export function hasRunningCommand(view: ApprovedCommandsView | undefined): boolean {
  return !!view?.runs.some((run) => run.status === 'running');
}

/**
 * The browser trusts nothing it did not check: a body that is not an `ApprovedCommandsView`
 * (a proxy page, an older API) fails the query instead of crashing the chat that renders it.
 */
export function isApprovedCommandsView(value: unknown): value is ApprovedCommandsView {
  if (!value || typeof value !== 'object') return false;
  const view = value as Record<string, unknown>;
  const revision = (r: unknown) =>
    r === null ||
    (!!r &&
      typeof r === 'object' &&
      typeof (r as Record<string, unknown>).id === 'string' &&
      Array.isArray((r as Record<string, unknown>).commands));
  return (
    revision(view.active) &&
    revision(view.pending) &&
    typeof view.canDecide === 'boolean' &&
    Array.isArray(view.runs) &&
    !!view.eligibility &&
    typeof view.eligibility === 'object'
  );
}

async function fetchView(projectId: string, sessionId: string, signal: AbortSignal) {
  const view = await getApprovedCommands(projectId, sessionId, signal);
  if (!isApprovedCommandsView(view))
    throw new Error('The server returned an unexpected commands view');
  return view;
}

/** 404 means the feature is off for this installation or the chat is gone: nothing to show. */
export function isApprovedCommandsMissing(error: unknown): boolean {
  return error instanceof ApiClientError && error.status === 404;
}

export function approvedCommandsQueryOptions(
  queryScope: string,
  projectId: string,
  sessionId: string,
  drawer = false
) {
  return queryOptions({
    queryKey: approvedCommandsQueryKeys.view(queryScope, projectId, sessionId),
    queryFn: ({ signal }) => fetchView(projectId, sessionId, signal),
    retry: (failureCount, error) => !isApprovedCommandsMissing(error) && failureCount < 2,
    // TanStack skips interval fetches on a hidden tab (`lib/poll-intervals.ts`).
    refetchInterval: (query) =>
      (drawer && query.state.data?.active) || hasRunningCommand(query.state.data)
        ? APPROVED_COMMANDS_RUNNING_POLL_MS
        : false,
  });
}
