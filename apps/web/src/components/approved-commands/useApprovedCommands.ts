import type { ApprovedCommandsAction, ApprovedCommandsView } from '@simple-agent-manager/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useRef, useState } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { ApiClientError, postApprovedCommandsAction } from '../../lib/api';
import {
  approvedCommandsQueryKeys,
  approvedCommandsQueryOptions,
  isApprovedCommandsView,
} from '../../lib/query-options';
import { useInvalidateInbox } from '../inbox/useInbox';

/** Which control is waiting on the server: an action name plus the run or revision it targets. */
export type ApprovedCommandsBusy = `${ApprovedCommandsAction['action']}:${string}` | null;

function busyKey(action: ApprovedCommandsAction): Exclude<ApprovedCommandsBusy, null> {
  return action.action === 'cancel'
    ? `cancel:${action.runId}`
    : `${action.action}:${action.revisionId}`;
}

export function approvedCommandsErrorText(error: unknown, fallback: string): string {
  if (error instanceof ApiClientError && error.message) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

/**
 * One chat's approved commands: the server view (shared by the chat panel, the rail and the
 * inbox review through one query key) and the owner's actions.
 *
 * Actions deliberately do not use `useMutation`: an approval carries reserved secret values,
 * and mutation variables are kept in the mutation cache. The POST answers with the refreshed
 * view, which replaces the cached one, so the panel updates without a second request.
 */
export function useApprovedCommands(
  projectId: string | null | undefined,
  sessionId: string | null | undefined,
  { enabled = true, drawer = false }: { enabled?: boolean; drawer?: boolean } = {}
) {
  const scope = useQueryScope();
  const queryClient = useQueryClient();
  const invalidateInbox = useInvalidateInbox();
  const options = approvedCommandsQueryOptions(scope, projectId ?? '', sessionId ?? '', drawer);
  const query = useQuery({
    ...options,
    enabled: enabled && Boolean(scope && projectId && sessionId),
  });
  const posting = useRef(false);
  const [busy, setBusy] = useState<ApprovedCommandsBusy>(null);
  const [error, setError] = useState<string | null>(null);
  const queryKey = useMemo(
    () => approvedCommandsQueryKeys.view(scope, projectId ?? '', sessionId ?? ''),
    [scope, projectId, sessionId]
  );

  const act = useCallback(
    async (action: ApprovedCommandsAction): Promise<ApprovedCommandsView | null> => {
      if (!projectId || !sessionId || posting.current) return null;
      posting.current = true;
      setBusy(busyKey(action));
      setError(null);
      try {
        await queryClient.cancelQueries({ queryKey });
        const view = await postApprovedCommandsAction(projectId, sessionId, action);
        await queryClient.cancelQueries({ queryKey });
        if (drawer && (action.action === 'approve' || action.action === 'decline'))
          invalidateInbox();
        if (!isApprovedCommandsView(view)) {
          // Accepted, but the answer is not a view: re-read rather than cache something odd.
          await queryClient.invalidateQueries({ queryKey });
          return (queryClient.getQueryData(queryKey) as ApprovedCommandsView | undefined) ?? null;
        }
        queryClient.setQueryData(queryKey, view);
        return view;
      } catch (cause) {
        setError(approvedCommandsErrorText(cause, 'The request could not be completed'));
        // A refusal usually means the view moved on (a newer revision, a finished run).
        void queryClient.invalidateQueries({ queryKey });
        return null;
      } finally {
        posting.current = false;
        setBusy(null);
      }
    },
    [projectId, sessionId, queryClient, queryKey, drawer, invalidateInbox]
  );

  const clearError = useCallback(() => setError(null), []);

  return { query, view: query.data, act, busy, error, clearError };
}
