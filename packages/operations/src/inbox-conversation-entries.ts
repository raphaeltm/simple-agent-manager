/**
 * What an inbox item's conversation shows beyond chat messages and comment bodies (D1
 * `inbox_conversation_entries`, migration 0278):
 *
 * - `update`: one row per `inbox_write update`, written in the same batch as the edit
 *   (`updateNoteStatement`), saying what changed. Without it an update only edits the item's
 *   header and the person sees nothing new in the conversation.
 * - `response_links`: the references an agent attached to one response (`storeResponseLinks`),
 *   keyed by the response's comment thread id.
 *
 * This module is the only writer and the only reader of the table. Every statement binds
 * `project_id` and `item_ref` (rule 11); a malformed row is skipped and logged, never fatal
 * (rule 50).
 */
import {
  INBOX_CONVERSATION_ENTRY_KINDS,
  type InboxConversation,
  type InboxConversationResponse,
  type InboxItemCommentThread,
  type InboxItemUpdateNote,
  type InboxLink,
} from '@simple-agent-manager/shared';
import { ulid } from '@simple-agent-manager/worker-core';
import * as v from 'valibot';

import { InboxLinksSchema } from './inbox-rows';
import type { OperationContext } from './types';

/** A conversation page before its update notes and response links are attached. */
export type InboxConversationPage = Omit<
  InboxConversation,
  'responses' | 'updates' | 'entriesTruncated'
> & { responses: InboxItemCommentThread[] };

/**
 * Whether a read includes the response stream, which is what update notes and response links
 * travel with: the first read, and every continuation that names a response cursor. Mirrors the
 * transcript read's own rule, so a reply-only continuation adds no D1 read.
 */
export function readsResponseStream(input: {
  replyCursor?: string;
  responseCursor?: number;
}): boolean {
  return input.replyCursor === undefined || input.responseCursor !== undefined;
}

/** What an update changed. Stored as `detail_json`; never holds the previous wording. */
export interface InboxUpdateDetail {
  titleChanged: boolean;
  textChanged: boolean;
  addedLinks: InboxLink[];
  removedLinkCount: number;
  note: string | null;
}

const UpdateDetailSchema = v.object({
  titleChanged: v.boolean(),
  textChanged: v.boolean(),
  addedLinks: InboxLinksSchema,
  removedLinkCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  note: v.nullable(v.string()),
});
const ResponseLinksDetailSchema = v.object({ links: InboxLinksSchema });

const normalizedLinks = (links: v.InferOutput<typeof InboxLinksSchema>): InboxLink[] =>
  links.map((link) => ({ kind: link.kind, id: link.id, label: link.label ?? null }));

const linkKey = (link: Pick<InboxLink, 'kind' | 'id'>) => `${link.kind}:${link.id}`;

/** The links an item had before an edit; an unreadable value counts as none. */
export function parseStoredLinks(linksJson: string | null): InboxLink[] {
  if (!linksJson) return [];
  try {
    const parsed = v.safeParse(InboxLinksSchema, JSON.parse(linksJson) as unknown);
    return parsed.success ? normalizedLinks(parsed.output) : [];
  } catch {
    return [];
  }
}

/**
 * The difference one update makes. A field the agent did not send (`undefined`) is never
 * reported as changed (rule 73): only `title`, `why` and `links` it supplied are compared.
 */
export function describeUpdate(
  before: { title: string; body: string | null; links: InboxLink[] },
  after: { title: string | null; why: string | undefined; links: InboxLink[] | undefined },
  note: string | null
): InboxUpdateDetail {
  const previous = new Set(before.links.map(linkKey));
  const next = after.links === undefined ? null : new Set(after.links.map(linkKey));
  return {
    titleChanged: after.title !== null && after.title !== before.title,
    textChanged: after.why !== undefined && (after.why || null) !== (before.body || null),
    addedLinks: (after.links ?? []).filter((link) => !previous.has(linkKey(link))),
    removedLinkCount:
      next === null ? 0 : before.links.filter((link) => !next.has(linkKey(link))).length,
    note,
  };
}

/**
 * The statement that records one update note, for the batch that makes the edit. It inserts
 * only while `guard` still matches, so a note can never exist for an edit that did not land.
 */
export function updateNoteStatement(
  ctx: Pick<OperationContext, 'env'>,
  input: {
    projectId: string;
    itemRef: string;
    sessionId: string;
    detail: InboxUpdateDetail;
    at: number;
    /** `SELECT 1 …` proving the item is still this chat's open item, with its bindings. */
    guard: { sql: string; values: (string | number)[] };
  }
) {
  return ctx.env.DATABASE.prepare(
    `INSERT INTO inbox_conversation_entries
       (id, project_id, item_ref, kind, thread_id, session_id, detail_json, created_at)
     SELECT ?, ?, ?, 'update', NULL, ?, ?, ? WHERE EXISTS (${input.guard.sql})`
  ).bind(
    ulid(),
    input.projectId,
    input.itemRef,
    input.sessionId,
    JSON.stringify(input.detail),
    input.at,
    ...input.guard.values
  );
}

/**
 * Attach links to a response. One row per response thread: repeating the response (the comment
 * core returns the same thread for the same reply epoch) replaces its links instead of adding a
 * second row. Callers must have verified the item belongs to the writing chat.
 */
export async function storeResponseLinks(
  ctx: Pick<OperationContext, 'env'>,
  input: {
    projectId: string;
    itemRef: string;
    sessionId: string;
    threadId: string;
    links: InboxLink[];
  }
): Promise<void> {
  if (input.links.length === 0) return;
  await ctx.env.DATABASE.prepare(
    `INSERT INTO inbox_conversation_entries
       (id, project_id, item_ref, kind, thread_id, session_id, detail_json, created_at)
     VALUES (?, ?, ?, 'response_links', ?, ?, ?, ?)
     ON CONFLICT (project_id, thread_id) WHERE thread_id IS NOT NULL
       DO UPDATE SET detail_json = excluded.detail_json
       WHERE inbox_conversation_entries.item_ref = excluded.item_ref
         AND inbox_conversation_entries.kind = 'response_links'`
  )
    .bind(
      ulid(),
      input.projectId,
      input.itemRef,
      input.threadId,
      input.sessionId,
      JSON.stringify({ links: input.links }),
      Date.now()
    )
    .run();
}

const RowSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  kind: v.picklist(INBOX_CONVERSATION_ENTRY_KINDS),
  thread_id: v.nullable(v.string()),
  detail_json: v.string(),
  created_at: v.number(),
});

function skipped(projectId: string, itemRef: string, row: unknown, error: unknown): void {
  console.warn(
    JSON.stringify({
      event: 'inbox.conversation_entry_skipped',
      projectId,
      itemRef,
      entryId:
        typeof row === 'object' && row !== null && 'id' in row && typeof row.id === 'string'
          ? row.id
          : null,
      error: error instanceof Error ? error.message : String(error),
    })
  );
}

/**
 * Give a conversation page its update notes and each response its links. Two statements in one
 * D1 batch (one round trip): the links of exactly the responses on this page, and the item's
 * newest `updatesMax` update notes (`entriesTruncated` says when older ones exist, rule 65).
 * A page without the response stream (`readEntries` false) adds no read and returns neither.
 */
export async function withConversationEntries(
  ctx: Pick<OperationContext, 'env'>,
  input: { projectId: string; itemRef: string; updatesMax: number; readEntries: boolean },
  page: InboxConversationPage
): Promise<InboxConversation> {
  const bare = (thread: InboxItemCommentThread): InboxConversationResponse => ({
    ...thread,
    links: [],
  });
  if (!input.readEntries)
    return { ...page, responses: page.responses.map(bare), updates: [], entriesTruncated: false };
  const threadIds = page.responses.map((thread) => thread.id);
  const db = ctx.env.DATABASE;
  const [linkRows, updateRows] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT id, kind, thread_id, detail_json, created_at FROM inbox_conversation_entries
          WHERE project_id = ? AND item_ref = ? AND kind = 'response_links'
            AND thread_id IN (SELECT value FROM json_each(?))`
      )
      .bind(input.projectId, input.itemRef, JSON.stringify(threadIds)),
    db
      .prepare(
        `SELECT id, kind, thread_id, detail_json, created_at FROM inbox_conversation_entries
          WHERE project_id = ? AND item_ref = ? AND kind = 'update'
          ORDER BY created_at DESC, id DESC LIMIT ?`
      )
      .bind(input.projectId, input.itemRef, input.updatesMax + 1),
  ]);
  const linksByThread = new Map<string, InboxLink[]>();
  for (const raw of linkRows?.results ?? []) {
    try {
      const row = v.parse(RowSchema, raw);
      if (!row.thread_id) continue;
      const detail = v.parse(ResponseLinksDetailSchema, JSON.parse(row.detail_json) as unknown);
      linksByThread.set(row.thread_id, normalizedLinks(detail.links));
    } catch (error) {
      skipped(input.projectId, input.itemRef, raw, error);
    }
  }
  const newest = updateRows?.results ?? [];
  const updates: InboxItemUpdateNote[] = [];
  for (const raw of newest.slice(0, input.updatesMax)) {
    try {
      const row = v.parse(RowSchema, raw);
      const detail = v.parse(UpdateDetailSchema, JSON.parse(row.detail_json) as unknown);
      updates.push({
        id: row.id,
        createdAt: row.created_at,
        titleChanged: detail.titleChanged,
        textChanged: detail.textChanged,
        addedLinks: normalizedLinks(detail.addedLinks),
        removedLinkCount: detail.removedLinkCount,
        note: detail.note,
      });
    } catch (error) {
      skipped(input.projectId, input.itemRef, raw, error);
    }
  }
  return {
    ...page,
    responses: page.responses.map((thread) => ({
      ...thread,
      links: linksByThread.get(thread.id) ?? [],
    })),
    updates: updates.reverse(),
    entriesTruncated: newest.length > input.updatesMax,
  };
}
