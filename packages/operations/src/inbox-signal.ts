/**
 * Who sees an `asks` item in their inbox, so a change to it can refresh their open tabs
 * (`OperationInboxPort.signalInboxChanged`). Mirrors the ask arm of `listInbox`
 * (`inbox-list-core.ts`): a user item reaches its assignee, a team item every active member.
 *
 * Call it after any change to an item that sends no notification of its own: an agent's edit,
 * cancel, response, resolve or comment, a team task filed, and a person's task step, claim,
 * hand-off, close or reopen. A notification that names an item already signals its recipient
 * (`notificationTouchesInbox`); signalling again costs one debounced refetch.
 *
 * Cost: one indexed D1 read and one Durable Object RPC per person. A team item reaches every
 * active member, bounded by the project's membership (an installation's team, usually a few
 * people). Never throws.
 */
import type { OperationContext } from './types';

const ASK_AUDIENCE_SQL = `SELECT a.assignee_user_id AS user_id FROM asks a
    WHERE a.id = ? AND a.project_id = ? AND a.assignee_kind = 'user'
      AND a.assignee_user_id IS NOT NULL
  UNION
  SELECT pm.user_id FROM asks a
    JOIN project_members pm ON pm.project_id = a.project_id AND pm.status = 'active'
    WHERE a.id = ? AND a.project_id = ? AND (a.assignee_kind = 'team' OR ? = 1)`;

/**
 * `also` adds people who saw the item before the change (a previous assignee); `wasTeam` adds
 * every active member, for a team item just handed to one person.
 */
export async function signalAskAudience(
  ctx: OperationContext,
  projectId: string,
  askId: string,
  also: readonly (string | null | undefined)[] = [],
  wasTeam = false
): Promise<void> {
  const people = new Set(also.filter((id): id is string => Boolean(id)));
  try {
    const rows = await ctx.env.DATABASE.prepare(ASK_AUDIENCE_SQL)
      .bind(askId, projectId, askId, projectId, wasTeam ? 1 : 0)
      .all<{ user_id: unknown }>();
    for (const row of rows.results ?? [])
      if (typeof row.user_id === 'string' && row.user_id) people.add(row.user_id);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'inbox.signal_audience_failed',
        projectId,
        askId,
        error: error instanceof Error ? error.message : String(error),
      })
    );
  }
  if (people.size > 0) await ctx.ports.inbox.signalInboxChanged(projectId, [...people]);
}
