/**
 * Edits an agent makes to an open inbox item it filed: `update` (wording and links) and `cancel`
 * (the item became moot). Split from `inbox-agent-core.ts`, which files items.
 *
 * Every write binds `project_id`, the filing chat and the kinds an agent files, so an item of
 * another project, another chat, or one SAM filed (an `error`) reads as not found (rule 11).
 */
import * as v from 'valibot';

import { OperationError } from './errors';
import { checkedTitle, clean } from './inbox-agent-core';
import { AgentLinkInputSchema, checkedLinks } from './inbox-agent-links';
import { AGENT_ITEM_NOT_FOUND, agentAskId, type AgentInboxSource } from './inbox-agent-reads';
import {
  describeUpdate,
  parseStoredLinks,
  updateNoteStatement,
} from './inbox-conversation-entries';
import { inboxObservedReplyId } from './inbox-reply-core';
import { getInboxLimits } from './inbox-settings';
import { signalAskAudience } from './inbox-signal';
import { recordActivity } from './inbox-task-rows';
import type { OperationContext } from './types';

/** The kinds an agent files; it may only edit or cancel these (never a SAM `error` item). */
const AGENT_KINDS_SQL = `kind IN ('question', 'review', 'result', 'task')`;

/** Report why an update or cancel matched nothing: missing (or not this chat's) vs. closed. */
async function explainNoMatch(
  ctx: OperationContext,
  source: AgentInboxSource,
  askId: string
): Promise<never> {
  const row = await ctx.env.DATABASE.prepare(
    `SELECT status FROM asks
      WHERE id = ? AND project_id = ? AND source_session_id = ? AND ${AGENT_KINDS_SQL}`
  )
    .bind(askId, source.projectId, source.sessionId)
    .first<{ status: string }>();
  if (!row) throw new OperationError('not_found', AGENT_ITEM_NOT_FOUND);
  throw new OperationError('conflict', `This inbox item is already ${row.status}`);
}

export const AgentUpdateInputSchema = v.object({
  ref: v.string(),
  replyMessageId: v.optional(v.string()),
  title: v.optional(v.string()),
  why: v.optional(v.string()),
  links: v.optional(v.array(AgentLinkInputSchema)),
  /** One short line shown with the update note in the item's conversation. */
  note: v.optional(v.string()),
});

/**
 * Edit the wording or links of an open item this chat filed. The same write records an update
 * note in the item's conversation, so the person sees that the item changed and what was added.
 * SAM writes that note from the difference; `note` adds one line of the agent's own.
 */
export async function updateAgentAsk(
  ctx: OperationContext,
  source: AgentInboxSource,
  rawInput: v.InferInput<typeof AgentUpdateInputSchema>
): Promise<{ ref: string; status: 'open' }> {
  const input = v.parse(AgentUpdateInputSchema, rawInput);
  const askId = agentAskId(input.ref);
  if (input.title === undefined && input.why === undefined && input.links === undefined)
    throw new OperationError('invalid_input', 'Give title, why or links to change');
  const limits = await getInboxLimits(ctx);
  const title = input.title === undefined ? null : checkedTitle(input.title, limits);
  const why = input.why === undefined ? undefined : clean(input.why);
  if (why && why.length > limits.bodyMaxChars)
    throw new OperationError('invalid_input', `why exceeds ${limits.bodyMaxChars} characters`);
  const links =
    input.links === undefined
      ? undefined
      : await checkedLinks(ctx, source.projectId, input.links, limits);
  const observedReplyId = await inboxObservedReplyId(
    ctx,
    source.projectId,
    input.ref,
    source.sessionId,
    input.replyMessageId
  );
  const note = clean(input.note) || null;
  if (note && note.length > limits.updateNoteMaxChars)
    throw new OperationError(
      'invalid_input',
      `note exceeds ${limits.updateNoteMaxChars} characters`
    );
  const actedAt = Date.now();
  // The one predicate every statement of this write shares: the open item this chat filed.
  const openItem = {
    sql: `SELECT 1 FROM asks WHERE id = ? AND project_id = ? AND source_session_id = ?
        AND ${AGENT_KINDS_SQL} AND status = 'open' AND (expires_at IS NULL OR expires_at > ?)`,
    values: [askId, source.projectId, source.sessionId, actedAt],
  };
  // What the item says now, to describe the difference. Only this chat edits the item, so a
  // concurrent edit between this read and the write can only come from the same chat.
  const before = await ctx.env.DATABASE.prepare(
    openItem.sql.replace('SELECT 1', 'SELECT title, body_md, links_json')
  )
    .bind(...openItem.values)
    .first<{ title: string; body_md: string | null; links_json: string | null }>();
  if (!before) await explainNoMatch(ctx, source, askId);
  const update = ctx.env.DATABASE.prepare(
    `UPDATE asks
        SET title = COALESCE(?, title),
            body_md = CASE WHEN ? THEN ? ELSE body_md END,
            links_json = CASE WHEN ? THEN ? ELSE links_json END,
            updated_at = ?
      WHERE id = ? AND project_id = ? AND source_session_id = ? AND ${AGENT_KINDS_SQL}
        AND status = 'open' AND (expires_at IS NULL OR expires_at > ?)`
  ).bind(
    title,
    why === undefined ? 0 : 1,
    why || null,
    links === undefined ? 0 : 1,
    links && links.length > 0 ? JSON.stringify(links) : null,
    actedAt,
    askId,
    source.projectId,
    source.sessionId,
    actedAt
  );
  // Wording and resurfacing are one mutation: a failed acknowledgement must not leave
  // changed wording hidden in Archived. Only the explicitly observed reply is acknowledged.
  const results = await ctx.env.DATABASE.batch([
    update,
    ctx.env.DATABASE.prepare(
      `UPDATE inbox_replies SET agent_acted_at = ?
       WHERE project_id = ? AND item_ref = ? AND id = ?
         AND EXISTS (SELECT 1 FROM asks WHERE id = ? AND project_id = ?
           AND source_session_id = ? AND ${AGENT_KINDS_SQL} AND status = 'open'
           AND (expires_at IS NULL OR expires_at > ?))`
    ).bind(
      actedAt,
      source.projectId,
      input.ref,
      observedReplyId,
      askId,
      source.projectId,
      source.sessionId,
      actedAt
    ),
    updateNoteStatement(ctx, {
      projectId: source.projectId,
      itemRef: `ask:${askId}`,
      sessionId: source.sessionId,
      detail: describeUpdate(
        {
          title: before?.title ?? '',
          body: before?.body_md ?? null,
          links: parseStoredLinks(before?.links_json ?? null),
        },
        { title, why, links },
        note
      ),
      at: actedAt,
      guard: openItem,
    }),
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) await explainNoMatch(ctx, source, askId);
  // An edit sends no notification: refresh the open inboxes of the people who see it.
  await signalAskAudience(ctx, source.projectId, askId, [source.userId]);
  return { ref: input.ref, status: 'open' };
}

export const AgentCancelInputSchema = v.object({
  ref: v.string(),
  reason: v.pipe(v.string(), v.maxLength(500)),
});

/**
 * Close an open item this chat filed because it became moot. The reason is recorded on the item;
 * no notice is queued (the agent did it), and a blocking question stops pausing the chat.
 */
export async function cancelAgentAsk(
  ctx: OperationContext,
  source: AgentInboxSource,
  rawInput: v.InferInput<typeof AgentCancelInputSchema>
): Promise<{ ref: string; status: 'cancelled' }> {
  const input = v.parse(AgentCancelInputSchema, rawInput);
  const askId = agentAskId(input.ref);
  const reason = clean(input.reason);
  if (!reason) throw new OperationError('invalid_input', 'reason is required');
  const now = Date.now();
  const closed = await ctx.env.DATABASE.prepare(
    `UPDATE asks
        SET status = 'cancelled', answer_json = ?, resolved_at = ?, updated_at = ?, notified_at = ?
      WHERE id = ? AND project_id = ? AND source_session_id = ? AND ${AGENT_KINDS_SQL}
        AND status = 'open'
        AND NOT EXISTS (SELECT 1 FROM inbox_replies WHERE project_id = asks.project_id
          AND item_ref = ? AND agent_acted_at IS NULL)
      RETURNING kind, blocking`
  )
    .bind(
      JSON.stringify({ cancelReason: reason }),
      now,
      now,
      now,
      askId,
      source.projectId,
      source.sessionId,
      input.ref
    )
    .first<{ kind: string; blocking: number }>();
  if (!closed) {
    const pending = await ctx.env.DATABASE.prepare(
      `SELECT id FROM inbox_replies WHERE project_id = ? AND item_ref = ? AND agent_acted_at IS NULL
         AND EXISTS (SELECT 1 FROM asks WHERE id = ? AND project_id = ? AND source_session_id = ? AND ${AGENT_KINDS_SQL}) LIMIT 1`
    )
      .bind(source.projectId, input.ref, askId, source.projectId, source.sessionId)
      .first();
    if (pending)
      throw new OperationError(
        'conflict',
        'Handle outstanding replies before cancelling this item'
      );
    return explainNoMatch(ctx, source, askId);
  }
  if (closed.kind === 'task') {
    // A moot human task leaves the person's list; its history says why, and its watches wind
    // down like a closed task's.
    await ctx.ports.inboxTasks.closeWatches(
      source.projectId,
      askId,
      (await getInboxLimits(ctx)).closedTaskWatchHours
    );
    await recordActivity(ctx, {
      projectId: source.projectId,
      askId,
      kind: 'cancelled',
      actorKind: 'agent',
      actorId: source.sessionId,
      at: now,
    });
  }
  if (closed.kind === 'question' && closed.blocking === 1) {
    await ctx.ports.inbox.withdrawQuestion({
      projectId: source.projectId,
      sessionId: source.sessionId,
      askId,
    });
  }
  // A task's cancel was signalled with its activity row (`recordActivity`).
  if (closed.kind !== 'task')
    await signalAskAudience(ctx, source.projectId, askId, [source.userId]);
  return { ref: input.ref, status: 'cancelled' };
}
