/**
 * What an agent files in the inbox (slice D, idea 01M7G03ZCQ6TM6CMEYDRKQ8ST9, spec section 5):
 * an `ask` (one question, one answer shape), a `review` ("please evaluate this") or a `result`
 * ("here is what you asked for"), and edits or cancels its own open item. `inbox_write` and `request_human_input` (an alias of a blocking ask)
 * are thin MCP adapters over these; nothing here knows about MCP.
 *
 * Every write binds `project_id`, and update/cancel also bind the filing chat and the kinds an
 * agent files, so an item of another project, another chat, or one SAM filed (an `error`) reads
 * as not found (rule 11).
 */
import {
  HUMAN_INPUT_CATEGORIES,
  INBOX_ASK_ANSWER_SHAPES,
  INBOX_CONFIRM_OPTIONS,
  type InboxLink,
  type InboxSimilarItem,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import { OperationError } from './errors';
import { AgentLinkInputSchema, checkedLinks } from './inbox-agent-links';
import { type AgentInboxSource, findSimilarAsks } from './inbox-agent-reads';
import { createAsk } from './inbox-ask-create-core';
import { questionSchedule } from './inbox-question-schedule';
import { inboxTitle } from './inbox-rows';
import { getInboxLimits, type InboxLimits } from './inbox-settings';
import { sanitizeUserInput } from './sanitize-user-input';
import type { OperationContext } from './types';

const text = (max: number) => v.pipe(v.string(), v.maxLength(max));

const LinksSchema = v.optional(v.array(AgentLinkInputSchema), []);
const GroupKeySchema = v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200)));
// Stored as `agent:<chatId>:<key>` within the 200-character `dedupe_key`.
const IdempotencyKeySchema = v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(120)));

export const AgentAskInputSchema = v.object({
  title: v.optional(v.string()),
  why: v.optional(v.string()),
  options: v.optional(v.pipe(v.array(text(200)), v.maxLength(20))),
  answer: v.optional(v.picklist(INBOX_ASK_ANSWER_SHAPES)),
  blocking: v.optional(v.boolean(), true),
  category: v.optional(v.picklist(HUMAN_INPUT_CATEGORIES)),
  links: LinksSchema,
  groupKey: GroupKeySchema,
  idempotencyKey: IdempotencyKeySchema,
});
export type AgentAskInput = v.InferInput<typeof AgentAskInputSchema>;

export const AgentReviewInputSchema = v.object({
  title: v.string(),
  why: v.optional(v.string()),
  links: LinksSchema,
  groupKey: GroupKeySchema,
  idempotencyKey: IdempotencyKeySchema,
});
export type AgentReviewInput = v.InferInput<typeof AgentReviewInputSchema>;

/** A result takes the same fields as a review: the outcome in `title`, the details in `why`. */
export type AgentResultInput = AgentReviewInput;

/** Kinds an agent files through `file`; a human task is filed by `assignAgentTask`. */
type AgentFiledKind = 'question' | 'review' | 'result';

export interface AgentFileResult {
  ref: string;
  id: string;
  sessionId: string;
  kind: AgentFiledKind;
  blocking: boolean;
  /** False when the idempotency key named an item filed before: nothing new was filed. */
  created: boolean;
  /** Whether the person was notified now (false for a repeated call). */
  notificationScheduled: boolean;
  /** When this call filed it (epoch ms), and when a blocking question expires. */
  filedAt: number;
  expiresAt: number | null;
  similar: InboxSimilarItem[];
}

export function clean(value: string | undefined): string {
  return value === undefined ? '' : sanitizeUserInput(value).trim();
}

/** A one-sentence title: one line, within `inbox.titleMaxChars`. */
export function checkedTitle(raw: string, limits: InboxLimits): string {
  const title = clean(raw);
  if (!title) throw new OperationError('invalid_input', 'title is required');
  if (/[\r\n]/.test(title))
    throw new OperationError('invalid_input', 'title must be one sentence on one line');
  if (title.length > limits.titleMaxChars)
    throw new OperationError('invalid_input', `title exceeds ${limits.titleMaxChars} characters`);
  return title;
}

/** The ask's one answer shape: options, free text, or Yes/No. */
function askAnswerSpec(input: v.InferOutput<typeof AgentAskInputSchema>) {
  const options = [
    ...new Set((input.options ?? []).map((option) => clean(option)).filter(Boolean)),
  ];
  if (input.options !== undefined && input.answer !== undefined)
    throw new OperationError(
      'invalid_input',
      'Give options or answer, not both: one answer shape per ask'
    );
  if (input.options !== undefined && options.length === 0)
    throw new OperationError('invalid_input', 'options must hold at least one choice');
  if (options.length > 0) return { type: 'options' as const, options, allowText: false };
  if (input.answer === 'confirm')
    return { type: 'options' as const, options: [...INBOX_CONFIRM_OPTIONS], allowText: false };
  return { type: 'text' as const };
}

async function file(
  ctx: OperationContext,
  source: AgentInboxSource,
  limits: InboxLimits,
  item: {
    kind: AgentFiledKind;
    blocking: boolean;
    title: string;
    why: string;
    answerSpec:
      | { type: 'options'; options: string[]; allowText: boolean }
      | { type: 'text' }
      | { type: 'acknowledge' };
    category: string | null;
    links: InboxLink[];
    groupKey?: string;
    idempotencyKey?: string;
  }
): Promise<AgentFileResult> {
  const now = Date.now();
  // A blocking question keeps today's window, reminders and expiry; anything else never expires.
  const schedule = item.kind === 'question' && item.blocking ? questionSchedule(limits, now) : null;
  const created = await createAsk(
    ctx,
    {
      projectId: source.projectId,
      assigneeKind: 'user',
      assigneeUserId: source.userId,
      kind: item.kind,
      blocking: item.blocking,
      title: item.title,
      body: item.why || undefined,
      answerSpec: item.answerSpec,
      links: item.links,
      sourceSessionId: source.sessionId,
      sourceTaskId: source.taskId,
      sourceWorkspaceId: source.workspaceId ?? undefined,
      category: (item.category ?? undefined) as v.InferInput<
        typeof AgentAskInputSchema
      >['category'],
      groupKey: item.groupKey,
      // Scoped to the chat, so two chats cannot collide on one key.
      dedupeKey: item.idempotencyKey
        ? `agent:${source.sessionId}:${item.idempotencyKey}`
        : undefined,
      expiresAt: schedule?.expiresAt,
      nextEscalationAt: schedule?.nextEscalationAt ?? undefined,
      maxExpiresAt: schedule?.maxExpiresAt,
    },
    now
  );
  let notificationScheduled = false;
  if (created.created) {
    ({ notificationScheduled } = await ctx.ports.inbox.announceAsk({
      projectId: source.projectId,
      sessionId: source.sessionId,
      taskId: source.taskId,
      askId: created.id,
      kind: item.kind,
      blocking: item.blocking,
      title: item.title,
      body: item.why || item.title,
      options: item.answerSpec.type === 'options' ? item.answerSpec.options : [],
      category: item.category,
      createdAt: now,
      expiresAt: schedule?.expiresAt ?? null,
      userId: source.userId,
    }));
  }
  const similar = await findSimilarAsks(ctx, limits, {
    projectId: source.projectId,
    sessionId: source.sessionId,
    userId: source.userId,
    title: item.title,
    groupKey: item.groupKey,
    excludeId: created.id,
  });
  return {
    ref: created.ref,
    id: created.id,
    sessionId: source.sessionId,
    kind: item.kind,
    blocking: item.blocking,
    created: created.created,
    notificationScheduled,
    filedAt: now,
    expiresAt: schedule?.expiresAt ?? null,
    similar,
  };
}

/**
 * File one question. The title is the one sentence the person sees in their inbox; when only
 * `why` is given (the `request_human_input` alias) the title is its first sentence.
 */
export async function fileAgentAsk(
  ctx: OperationContext,
  source: AgentInboxSource,
  rawInput: AgentAskInput
): Promise<AgentFileResult> {
  const input = v.parse(AgentAskInputSchema, rawInput);
  const limits = await getInboxLimits(ctx);
  const why = clean(input.why);
  const rawTitle =
    input.title !== undefined ? input.title : why ? inboxTitle(why, limits.titleMaxChars) : '';
  const title = checkedTitle(rawTitle, limits);
  const answerSpec = askAnswerSpec(input);
  const links = await checkedLinks(ctx, source.projectId, input.links, limits);
  return file(ctx, source, limits, {
    kind: 'question',
    blocking: input.blocking,
    title,
    why,
    answerSpec,
    category: input.category ?? null,
    links,
    groupKey: input.groupKey,
    idempotencyKey: input.idempotencyKey,
  });
}

/** An item the person acknowledges ("Looks good" / "Got it") or replies to; never blocking. */
async function fileAcknowledged(
  ctx: OperationContext,
  source: AgentInboxSource,
  kind: 'review' | 'result',
  rawInput: AgentReviewInput
): Promise<AgentFileResult> {
  const input = v.parse(AgentReviewInputSchema, rawInput);
  const limits = await getInboxLimits(ctx);
  const title = checkedTitle(input.title, limits);
  const links = await checkedLinks(ctx, source.projectId, input.links, limits);
  return file(ctx, source, limits, {
    kind,
    blocking: false,
    title,
    why: clean(input.why),
    answerSpec: { type: 'acknowledge' },
    category: null,
    links,
    groupKey: input.groupKey,
    idempotencyKey: input.idempotencyKey,
  });
}

/** File a request to evaluate something: non-blocking, answered "Looks good" or with a reply. */
export function fileAgentReview(
  ctx: OperationContext,
  source: AgentInboxSource,
  rawInput: AgentReviewInput
): Promise<AgentFileResult> {
  return fileAcknowledged(ctx, source, 'review', rawInput);
}

/**
 * File what the person asked for (an answer, a finding, a finished piece of work): non-blocking,
 * never expires. "Got it" closes it without waking the agent; a reply wakes it with the reply.
 */
export function fileAgentResult(
  ctx: OperationContext,
  source: AgentInboxSource,
  rawInput: AgentResultInput
): Promise<AgentFileResult> {
  return fileAcknowledged(ctx, source, 'result', rawInput);
}
