/** Pending state is derived from the ledger; reply bodies remain in the canonical chat. */
import * as v from 'valibot';

import { inboxWithAgentSql } from './inbox-reply-visibility';
import { getInboxLimits, type InboxLimits } from './inbox-settings';
import type { OperationContext } from './types';

type AgentReplyState = {
  withAgent: boolean;
  hasPendingReplies: boolean;
  pendingReplyIds: string[];
};

/**
 * Whether the item is with the agent and which of the replies it can see still wait for it.
 * One statement, so a read that has others for the same item can batch it with them.
 */
export function inboxAgentReplyStateStatement(
  ctx: OperationContext,
  limits: InboxLimits,
  projectId: string,
  ref: string,
  visibleReplyIds: string[] = []
) {
  return ctx.env.DATABASE.prepare(
    `SELECT ${inboxWithAgentSql('?', '?', Date.now() - limits.replyDeliveryWaitMinutes * 60_000)} AS with_agent,
     EXISTS (SELECT 1 FROM inbox_replies WHERE project_id = ? AND item_ref = ? AND agent_acted_at IS NULL) AS has_pending,
     (SELECT json_group_array(message_id) FROM inbox_replies
       WHERE project_id = ? AND item_ref = ? AND agent_acted_at IS NULL
         AND message_id IN (SELECT value FROM json_each(?))) AS pending_ids`
  ).bind(
    projectId,
    ref,
    projectId,
    ref,
    projectId,
    ref,
    projectId,
    ref,
    JSON.stringify(visibleReplyIds)
  );
}

export function parseInboxAgentReplyState(row: unknown): AgentReplyState {
  const state = v.parse(
    v.object({ with_agent: v.number(), has_pending: v.number(), pending_ids: v.string() }),
    row
  );
  return {
    withAgent: state.with_agent === 1,
    hasPendingReplies: state.has_pending === 1,
    pendingReplyIds: v.parse(v.array(v.string()), JSON.parse(state.pending_ids)),
  };
}

export async function inboxAgentReplyState(
  ctx: OperationContext,
  projectId: string,
  ref: string,
  visibleReplyIds: string[] = []
): Promise<AgentReplyState> {
  const limits = await getInboxLimits(ctx);
  return parseInboxAgentReplyState(
    await inboxAgentReplyStateStatement(ctx, limits, projectId, ref, visibleReplyIds).first()
  );
}
