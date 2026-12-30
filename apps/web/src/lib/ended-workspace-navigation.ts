/**
 * Router state for a navigation away from a workspace that has just ended.
 *
 * Stop on a person's own machine keeps the chat as sleeping and removes its workspace shortly
 * after answering (`stopOwnMachineWorkspaceBySleep` in the API). The workspace page then opens
 * the chat, and the chat page must not ask for that workspace: it is gone, so every read would
 * be a 404 in the browser console.
 */
export interface EndedWorkspaceNavigationState {
  endedWorkspaceId: string;
}

export function endedWorkspaceNavigationState(workspaceId: string): EndedWorkspaceNavigationState {
  return { endedWorkspaceId: workspaceId };
}

/** The ended workspace id carried by a navigation, or null when the state carries none. */
export function readEndedWorkspaceId(state: unknown): string | null {
  if (typeof state !== 'object' || state === null) return null;
  const value = (state as Record<string, unknown>).endedWorkspaceId;
  return typeof value === 'string' && value.length > 0 ? value : null;
}
