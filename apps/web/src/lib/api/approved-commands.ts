import type { ApprovedCommandsAction, ApprovedCommandsView } from '@simple-agent-manager/shared';

import { request } from './client';

// =============================================================================
// Approved commands for one chat (tool rail panel and inbox review)
// =============================================================================

function path(projectId: string, sessionId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/approved-commands`;
}

export async function getApprovedCommands(
  projectId: string,
  sessionId: string,
  signal?: AbortSignal
): Promise<ApprovedCommandsView> {
  return request<ApprovedCommandsView>(path(projectId, sessionId), { signal });
}

/**
 * Approve, decline, revoke or cancel. Returns the refreshed view. An approval carries the
 * owner's reserved values: callers must not keep them in any cache (no `useMutation`, whose
 * variables live in the mutation cache) and must clear them once this resolves.
 */
export async function postApprovedCommandsAction(
  projectId: string,
  sessionId: string,
  action: ApprovedCommandsAction
): Promise<ApprovedCommandsView> {
  return request<ApprovedCommandsView>(path(projectId, sessionId), {
    method: 'POST',
    body: JSON.stringify(action),
  });
}
