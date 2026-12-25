import type { QueryClient } from '@tanstack/react-query';

import { chatQueryKeys } from './query-options/chats';
import { projectQueryKeys } from './query-options/projects';
import { chatOfPath } from './saved-identity';

/**
 * Whether everything the page at `pathname` needs to show its chat was read from this device: the
 * transcript and its project. Anything less waits for the session check as before.
 */
export function hasSavedChat(
  queryClient: QueryClient,
  queryScope: string,
  pathname: string
): boolean {
  const chat = chatOfPath(pathname);
  if (!chat || !queryScope) return false;
  const { projectId, sessionId } = chat;
  return (
    queryClient.getQueryData(projectQueryKeys.savedCopy(queryScope, projectId)) !== undefined &&
    queryClient.getQueryData(chatQueryKeys.sessionMessages(queryScope, projectId, sessionId)) !==
      undefined
  );
}
