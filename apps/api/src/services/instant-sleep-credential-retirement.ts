/**
 * Retire an Instant (cf-container) runtime's callback credentials when its conversation
 * goes to sleep.
 *
 * Every callback JWT and workspace MCP token minted for a runtime carries the row's
 * `callback_generation` (`services/callback-token-generation.ts`). Wake rotates both rows
 * (`persistRuntimeRecovering`); sleep rotates them too, so a slept runtime holds no
 * credential the control plane accepts while it is asleep.
 *
 * The statements below join the transaction that commits an Instant sleep
 * (`markSessionSnapshotSleepingWithConfig`, which the snapshot sleep writers finalize
 * through), so:
 * - a sleep that returns `retry` or `aborted` before its grant leaves the generations, and
 *   the still-running container's credentials, untouched;
 * - a committed sleep and the retirement cannot disagree: they apply or fail together. A
 *   failed batch leaves neither, and whichever path later commits the sleep (the caller's
 *   retry or the scheduled roll-forward) retires them in the same write.
 *
 * Writers that put a runtime to sleep without that grant rotate in their own row write with
 * the SET fragments below: the container's idle sleep when the sleep had already committed
 * and a wake never committed itself (`persistRuntimeSleeping`), and a wake that lost its
 * authority (`persistRuntimeSleepingAfterRevokedWake`). Two snapshot writers set `sleeping`
 * without rotating, both for VM workspaces only: an eviction (`evictedWorkspaceSnapshotSleepStatement`,
 * which requires the workspace to be `evicted`, a status every workspace credential sink
 * refuses; the wake runs in a new workspace) and the retired-VM repair, gated on
 * `runtime = 'vm'`.
 *
 * Each statement only applies after the grant in the same batch did: the snapshot must read
 * `sleep_status = 'sleeping'` with this grant's exact `sleeping_at`. It touches only the
 * snapshot's own node and workspace (the workspace must still sit on that node).
 *
 * Runtime gate: only `nodes.runtime = 'cf-container'` rotates, read from the row server-side.
 * A VM or own-machine node keeps its token with the host's VM agent and has no re-delivery
 * path, so rotating it would strand that agent (`.claude/rules/34`); its callbacks are still
 * fenced by the sleeping/stopped status checks. Any other or unknown runtime value is left
 * alone for the same reason: failing toward "do not rotate" can only keep today's behaviour,
 * while rotating an unknown host's token could cut it off with no way back.
 */

/** The D1 surface the statements need: the same handle that runs the sleep grant. */
type StatementDatabase = Pick<D1Database, 'prepare'>;

export interface InstantSleepCredentialRetirementInput {
  chatSessionId: string;
  /** The `sleeping_at` the grant in the same batch writes (ISO string). */
  sleepingAtIso: string;
}

/** The only runtime whose rows rotate at sleep (see the header). */
const CF_CONTAINER_NODE = `runtime = 'cf-container'`;
const WORKSPACE_ON_CF_CONTAINER_NODE = `EXISTS (
    SELECT 1 FROM nodes runtime_node
     WHERE runtime_node.id = workspaces.node_id
       AND runtime_node.${CF_CONTAINER_NODE}
  )`;

/** The snapshot row this batch's grant just put to sleep. */
const GRANTED_SNAPSHOT_SQL = `SELECT {column} FROM session_snapshots granted
   WHERE granted.chat_session_id = ?
     AND granted.sleep_status = 'sleeping'
     AND granted.sleeping_at = ?`;

export function instantSleepCredentialRetirementStatements(
  database: StatementDatabase,
  input: InstantSleepCredentialRetirementInput
): D1PreparedStatement[] {
  const generation = crypto.randomUUID();
  return [
    database
      .prepare(
        `UPDATE nodes
            SET callback_generation = ?
          WHERE ${CF_CONTAINER_NODE}
            AND id = (${GRANTED_SNAPSHOT_SQL.replace('{column}', 'granted.node_id')})`
      )
      .bind(generation, input.chatSessionId, input.sleepingAtIso),
    database
      .prepare(
        `UPDATE workspaces
            SET callback_generation = ?
          WHERE id = (${GRANTED_SNAPSHOT_SQL.replace('{column}', 'granted.workspace_id')})
            AND node_id = (${GRANTED_SNAPSHOT_SQL.replace('{column}', 'granted.node_id')})
            AND ${WORKSPACE_ON_CF_CONTAINER_NODE}`
      )
      .bind(
        generation,
        input.chatSessionId,
        input.sleepingAtIso,
        input.chatSessionId,
        input.sleepingAtIso
      ),
  ];
}

/**
 * SET fragments for a sleep writer that already updates the node and workspace rows by id
 * (see the header). Same runtime gate; each takes one bind, the new generation.
 */
export const ROTATE_INSTANT_NODE_GENERATION_SET = `callback_generation = CASE
    WHEN nodes.${CF_CONTAINER_NODE} THEN ? ELSE nodes.callback_generation END`;
export const ROTATE_INSTANT_WORKSPACE_GENERATION_SET = `callback_generation = CASE
    WHEN ${WORKSPACE_ON_CF_CONTAINER_NODE} THEN ? ELSE workspaces.callback_generation END`;

/** Per-row outcome of the two retirement statements, for the structured log. */
export function retirementOutcome(results: Array<D1Result | undefined>): {
  nodeRotated: boolean;
  workspaceRotated: boolean;
} {
  return {
    nodeRotated: (results[0]?.meta.changes ?? 0) > 0,
    workspaceRotated: (results[1]?.meta.changes ?? 0) > 0,
  };
}
