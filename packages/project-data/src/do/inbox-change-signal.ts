/**
 * Who to tell that their inbox changed through the session summary sync.
 *
 * Attention items (a permission request, an agent waiting on input) are read from
 * `session_summaries.attention_json` in D1 (`listInbox` in `packages/operations`), which this
 * DO writes on a debounce (`DO_SUMMARY_SYNC_DEBOUNCE_MS`, with a maximum wait in
 * `summary-sync-schedule.ts`). An inbox read before that write cannot see the item, so the
 * sync tells the chat owners once the batch has landed (`signalInboxChanged` in worker-core).
 *
 * Only delta syncs signal (a backfill rewrites old rows nobody is waiting on), and only for
 * markers created, resolved or archived from the inbox since the previous sync. Every marker
 * kind counts: the inbox shows a chat's newest unresolved marker, so a new marker of another
 * kind can hide a listed one. Overlapping watermarks can signal a session twice; a repeat costs
 * one debounced refetch in an open inbox and nothing otherwise.
 */

/**
 * Owners of sessions whose attention markers changed at or after the bound (binds: since x3).
 * Each arm of the UNION stays on its marker index; a single `IN (... UNION ...)` form scans
 * the marker table instead.
 */
export const ATTENTION_CHANGED_OWNERS_SQL = `SELECT s.created_by_user_id AS user_id
  FROM session_attention_markers m JOIN chat_sessions s ON s.id = m.session_id
  WHERE m.created_at >= ? AND s.created_by_user_id IS NOT NULL
  UNION
  SELECT s.created_by_user_id FROM session_attention_markers m
  JOIN chat_sessions s ON s.id = m.session_id
  WHERE m.resolved_at >= ? AND s.created_by_user_id IS NOT NULL
  UNION
  SELECT s.created_by_user_id FROM session_attention_markers m
  JOIN chat_sessions s ON s.id = m.session_id
  WHERE m.inbox_archived_at >= ? AND s.created_by_user_id IS NOT NULL`;

export function attentionChangedOwners(sql: SqlStorage, since: number): string[] {
  return sql
    .exec(ATTENTION_CHANGED_OWNERS_SQL, since, since, since)
    .toArray()
    .map((row) => row.user_id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}
