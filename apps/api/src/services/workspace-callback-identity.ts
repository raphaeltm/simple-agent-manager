/**
 * Workspace callback identity: the D1 facts a VM-agent workspace callback is
 * authorized against. Dependency-free so lightweight callers (for example the
 * hibernate token delivery in node-agent-session-snapshots.ts) can share them
 * without importing the route helpers that re-export them
 * (routes/workspaces/_helpers.ts).
 */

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
 * Whether two reads describe the same runtime of the same workspace. The node's status is not
 * part of that: a starting node reports ready while its workspace is already asking for Git
 * credentials, and `creating` to `running` is the same runtime. A replaced runtime differs in
 * `nodeId` or `callbackGeneration`, and callers refuse an ended node before they compare
 * (`assertWorkspaceAcceptsCallback`).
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
    current.callbackGeneration === expected.callbackGeneration
  );
}
