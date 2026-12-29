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
    current.nodeStatus === expected.nodeStatus &&
    current.callbackGeneration === expected.callbackGeneration
  );
}

/** Node statuses that the node's own ready call moves to `running`: a first start, and a wake. */
const NODE_STATUSES_BEFORE_READY: ReadonlySet<string | null> = new Set(['creating', 'recovery']);

/**
 * The same comparison, except that the node may have reported ready since `expected` was read. That
 * is one runtime starting, not another runtime: a replacement has another `nodeId` or
 * `callbackGeneration`, and both are still compared. Only for a request that a runtime makes while
 * it starts.
 */
export function sameWorkspaceCallbackIdentityWhileStarting(
  current: WorkspaceCallbackIdentitySnapshot,
  expected: WorkspaceCallbackIdentitySnapshot
): boolean {
  const becameReady =
    NODE_STATUSES_BEFORE_READY.has(expected.nodeStatus) && current.nodeStatus === 'running';
  return sameWorkspaceCallbackIdentity(
    current,
    becameReady ? { ...expected, nodeStatus: current.nodeStatus } : expected
  );
}
