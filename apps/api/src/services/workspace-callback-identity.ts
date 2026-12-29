/**
 * Workspace callback identity: the D1 facts a VM-agent workspace callback is
 * authorized against. Kept apart so lightweight callers (for example the
 * hibernate token delivery in node-agent-session-snapshots.ts) can share them
 * without importing the route helpers that re-export them
 * (routes/workspaces/_helpers.ts).
 */
import { nodeStatusTerminatesCallbacks } from './node-callback-auth';

export const WORKSPACE_CALLBACK_ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  'creating',
  'running',
  'recovery',
]);

export interface WorkspaceCallbackIdentitySnapshot {
  workspaceId: string;
  userId: string;
  projectId: string | null;
  chatSessionId: string | null;
  status: string;
  nodeId: string | null;
  nodeStatus: string | null;
  /**
   * Credential generation of the workspace's current runtime (`callback_generation`).
   * Part of the identity so a final fence also catches a runtime replaced between
   * authentication and the side effect, even when every status reads the same again.
   */
  callbackGeneration: string | null;
}

/**
 * Whether `current` is still the runtime that `expected` was read from. A node status that moved is
 * not a new runtime: a starting node reports ready (`creating` to `running`) while its workspace is
 * already asking for Git credentials. A node that has ended, or is gone, since the first read is.
 * A replaced runtime differs in `nodeId` or `callbackGeneration`.
 */
export function sameWorkspaceCallbackIdentity(
  current: WorkspaceCallbackIdentitySnapshot,
  expected: WorkspaceCallbackIdentitySnapshot
): boolean {
  return (
    current.workspaceId === expected.workspaceId &&
    current.userId === expected.userId &&
    current.projectId === expected.projectId &&
    current.chatSessionId === expected.chatSessionId &&
    current.status === expected.status &&
    current.nodeId === expected.nodeId &&
    current.callbackGeneration === expected.callbackGeneration &&
    (current.nodeStatus === expected.nodeStatus ||
      (current.nodeStatus !== null && !nodeStatusTerminatesCallbacks(current.nodeStatus)))
  );
}
