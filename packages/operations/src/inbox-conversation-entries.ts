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
  type InboxItemCommentThread,
  type InboxItemFile,
  type InboxItemUpdateNote,
  type InboxLink,
} from '@simple-agent-manager/shared';
import { ulid } from '@simple-agent-manager/worker-core';
import * as v from 'valibot';

import { OperationError } from './errors';
import {
  inboxItemFiles,
  type InboxResponseLinks,
  itemResponseLinksStatement,
  ResponseLinksDetailSchema,
} from './inbox-item-files';
import { InboxLinksSchema, parseInboxLinks } from './inbox-rows';
import type { OperationContext } from './types';

/** A conversation page before its update notes and response links are attached. */
export type InboxConversationPage = Omit<
  InboxConversation,
  'responses' | 'updates' | 'nextUpdateCursor'
> & { responses: InboxItemCommentThread[] };

/** The cursors of one conversation read; all absent on the first read. */
export interface InboxConversationCursors {
  replyCursor?: string;
  responseCursor?: number;
  updateCursor?: string;
}

/**
 * Which streams a conversation read advances: all three on the first read, and on a continuation
 * exactly the ones whose cursor it names. The transcript read (`readInboxConversation`) and the
 * entries read here share this one rule, so a cursor for one stream never restarts another, a
 * response page always carries its links, and a continuation that names no D1 stream adds no D1
 * read.
 */
export function conversationStreams(input: InboxConversationCursors): {
  /** No cursor at all: the read that opens the item. */
  first: boolean;
  replies: boolean;
  responses: boolean;
  updates: boolean;
} {
  const first =
    input.replyCursor === undefined &&
    input.responseCursor === undefined &&
    input.updateCursor === undefined;
  return {
    first,
    replies: first || input.replyCursor !== undefined,
    responses: first || input.responseCursor !== undefined,
    updates: first || input.updateCursor !== undefined,
  };
}

/** Where the update notes continue: before this note, newest first. */
const UPDATE_CURSOR = /^(\d{1,16}):([0-9A-Za-z_-]{1,64})$/;
function parseUpdateCursor(cursor: string): { createdAt: number; id: string } {
  const match = UPDATE_CURSOR.exec(cursor);
  if (!match?.[1] || !match[2]) throw new OperationError('invalid_input', 'Invalid update cursor');
  return { createdAt: Number(match[1]), id: match[2] };
}

/**
 * The comment mutation id of a response. A response that carries links gets its own prefix, which
 * is what tells a reader the response is not complete until its links row exists: the comment
 * (ProjectData) and the links (D1) are two writes, and `withConversationEntries` withholds such a
 * response while the second has not landed. A response without links keeps the id it had before
 * responses could carry any.
 */
const LINKED_RESPONSE_PREFIX = 'inbox-response-linked:';
export function responseMutationId(digestHex: string, hasLinks: boolean): string {
  return `${hasLinks ? LINKED_RESPONSE_PREFIX : 'inbox-response:'}${digestHex}`;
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

/**
 * A link as the person sees it: the same target under another label is a different card, so a
 * relabelled link counts as one removed and one added rather than as no change.
 */
const linkKey = (link: InboxLink) => JSON.stringify([link.kind, link.id, link.label ?? null]);

/**
 * The links an item had before an edit. An unreadable value counts as none and is logged, so
 * one bad stored value never stops the agent from correcting its item (rule 50).
 */
export function parseStoredLinks(
  linksJson: string | null,
  where: { projectId: string; itemRef: string }
): InboxLink[] {
  if (!linksJson) return [];
  try {
    return parseInboxLinks(JSON.parse(linksJson) as unknown);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'inbox.item_links_unreadable',
        projectId: where.projectId,
        itemRef: where.itemRef,
        error: error instanceof Error ? error.message : String(error),
      })
    );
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
 * Attach links to a response. One row per response thread. A response's identity covers its
 * links (`respondToAgentInboxItem`), so a thread only ever has one set: repeating the response
 * finds the row already there and changes nothing, or writes it if the first attempt failed
 * here. Until this row exists the response is withheld from every read
 * (`withConversationEntries`). Callers must have verified the item belongs to the writing chat.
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
     ON CONFLICT (project_id, thread_id) WHERE thread_id IS NOT NULL DO NOTHING`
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

type Statement = ReturnType<OperationContext['env']['DATABASE']['prepare']>;

/** What the item read needs to list the item's files (`inboxItemFiles`). */
export interface InboxItemFilesInput {
  /** Linked responses read, newest kept (`inbox.itemFilesMax`). */
  max: number;
  askLinks: InboxLink[];
  /** When the item was filed (ms). */
  askCreatedAt: number;
}

/**
 * Give a conversation page each response's links and its update notes, and list the item's
 * files. One D1 batch (one round trip) of at most four statements:
 *
 * - the links of exactly the responses on this page, whenever the page reads the response
 *   stream (`conversationStreams`). A response sent with links whose links row is not stored
 *   yet is left out of the page, so nobody reads a file handoff without its files; the agent
 *   was told that response failed and repeating it stores the row. A row that exists but
 *   cannot be read costs the response only its links (rule 50);
 * - update notes, newest first, at most `updatesMax`: the item's newest on the first read, the
 *   next older page on a read with `updateCursor`. `nextUpdateCursor` continues them (rule 65);
 * - when `files` is given (the person's first read), the item's newest linked responses, to
 *   list its files. They are listed for a reader without the conversation too (`page` null):
 *   a file is a reference each reader opens with their own access;
 * - `alongside`, a statement of the caller's that reads one row for the same request, so the
 *   entries cost the request no extra round trip (rule 60). Its first row is returned.
 *
 * A continuation that names only the reply stream reads nothing here but `alongside`.
 */
export async function withConversationEntries(
  ctx: Pick<OperationContext, 'env'>,
  input: {
    projectId: string;
    itemRef: string;
    updatesMax: number;
    cursors: InboxConversationCursors;
    files?: InboxItemFilesInput;
  },
  page: InboxConversationPage | null,
  alongside?: Statement
): Promise<{
  conversation: InboxConversation | null;
  files: { files: InboxItemFile[]; truncated: boolean } | null;
  alongside: Record<string, unknown> | null;
}> {
  const streams = conversationStreams(input.cursors);
  const after =
    input.cursors.updateCursor === undefined ? null : parseUpdateCursor(input.cursors.updateCursor);
  // Files belong to the first read; they need the newest notes to date what is on the ask.
  const listFiles = input.files !== undefined && streams.first;
  const readLinks = page !== null && streams.responses && page.responses.length > 0;
  const readUpdates = streams.updates && (page !== null || listFiles);
  const db = ctx.env.DATABASE;
  const statements: Statement[] = [];
  const at = (wanted: boolean, statement: () => Statement): number =>
    wanted ? statements.push(statement()) - 1 : -1;
  const linksAt = at(readLinks, () =>
    db
      .prepare(
        `SELECT id, kind, thread_id, detail_json, created_at FROM inbox_conversation_entries
          WHERE project_id = ? AND item_ref = ? AND kind = 'response_links'
            AND thread_id IN (SELECT value FROM json_each(?))`
      )
      .bind(
        input.projectId,
        input.itemRef,
        JSON.stringify((page?.responses ?? []).map((thread) => thread.id))
      )
  );
  const updatesAt = at(readUpdates, () =>
    after === null
      ? db
          .prepare(
            `SELECT id, kind, thread_id, detail_json, created_at FROM inbox_conversation_entries
              WHERE project_id = ? AND item_ref = ? AND kind = 'update'
              ORDER BY created_at DESC, id DESC LIMIT ?`
          )
          .bind(input.projectId, input.itemRef, input.updatesMax + 1)
      : db
          .prepare(
            `SELECT id, kind, thread_id, detail_json, created_at FROM inbox_conversation_entries
              WHERE project_id = ? AND item_ref = ? AND kind = 'update'
                AND (created_at < ? OR (created_at = ? AND id < ?))
              ORDER BY created_at DESC, id DESC LIMIT ?`
          )
          .bind(
            input.projectId,
            input.itemRef,
            after.createdAt,
            after.createdAt,
            after.id,
            input.updatesMax + 1
          )
  );
  const filesAt = at(listFiles, () =>
    itemResponseLinksStatement(ctx, {
      projectId: input.projectId,
      itemRef: input.itemRef,
      max: input.files?.max ?? 0,
    })
  );
  const alongsideAt = alongside ? statements.push(alongside) - 1 : -1;
  const results = statements.length > 0 ? await db.batch<Record<string, unknown>>(statements) : [];
  const rows = (index: number) => (index < 0 ? [] : (results[index]?.results ?? []));

  const readResponseLinks = (raw: Record<string, unknown>): InboxResponseLinks | null => {
    try {
      const row = v.parse(RowSchema, raw);
      if (!row.thread_id) return null;
      const detail = v.parse(ResponseLinksDetailSchema, JSON.parse(row.detail_json) as unknown);
      return { threadId: row.thread_id, createdAt: row.created_at, links: detail.links };
    } catch (error) {
      skipped(input.projectId, input.itemRef, raw, error);
      return null;
    }
  };
  const linksByThread = new Map<string, InboxLink[]>();
  const threadsWithLinksRow = new Set<string>();
  for (const raw of rows(linksAt)) {
    if (typeof raw.thread_id === 'string') threadsWithLinksRow.add(raw.thread_id);
    const read = readResponseLinks(raw);
    if (read) linksByThread.set(read.threadId, read.links);
  }
  const newest = rows(updatesAt);
  const notePage = newest.slice(0, input.updatesMax);
  const updates: InboxItemUpdateNote[] = [];
  for (const raw of notePage) {
    try {
      const row = v.parse(RowSchema, raw);
      const detail = v.parse(UpdateDetailSchema, JSON.parse(row.detail_json) as unknown);
      updates.push({
        id: row.id,
        createdAt: row.created_at,
        titleChanged: detail.titleChanged,
        textChanged: detail.textChanged,
        addedLinks: detail.addedLinks,
        removedLinkCount: detail.removedLinkCount,
        note: detail.note,
      });
    } catch (error) {
      skipped(input.projectId, input.itemRef, raw, error);
    }
  }
  // Continue after the oldest row of this page, readable or not: a malformed note is skipped,
  // never a place the paging stops at.
  const oldest = notePage.at(-1);
  const nextUpdateCursor =
    newest.length > input.updatesMax &&
    oldest &&
    typeof oldest.created_at === 'number' &&
    typeof oldest.id === 'string'
      ? `${oldest.created_at}:${oldest.id}`
      : null;

  let files: { files: InboxItemFile[]; truncated: boolean } | null = null;
  if (listFiles && input.files) {
    const linked = rows(filesAt);
    const responses: InboxResponseLinks[] = [];
    for (const raw of linked.slice(0, input.files.max)) {
      const read = readResponseLinks(raw);
      if (read) responses.push(read);
    }
    files = {
      files: inboxItemFiles({
        askLinks: input.files.askLinks,
        askCreatedAt: input.files.askCreatedAt,
        responses,
        updates,
        olderUpdatesExist: nextUpdateCursor !== null,
      }),
      truncated: linked.length > input.files.max,
    };
  }

  let conversation: InboxConversation | null = null;
  if (page !== null) {
    const responses: InboxConversation['responses'] = [];
    for (const { clientMutationId, ...thread } of page.responses) {
      if (
        clientMutationId?.startsWith(LINKED_RESPONSE_PREFIX) &&
        !threadsWithLinksRow.has(thread.id)
      ) {
        console.warn(
          JSON.stringify({
            event: 'inbox.response_withheld_until_links_stored',
            projectId: input.projectId,
            itemRef: input.itemRef,
            threadId: thread.id,
          })
        );
        continue;
      }
      responses.push({ ...thread, links: linksByThread.get(thread.id) ?? [] });
    }
    conversation = {
      ...page,
      responses,
      updates: updates.reverse(),
      nextUpdateCursor,
      hasMore: page.hasMore || nextUpdateCursor !== null,
    };
  }
  return { conversation, files, alongside: rows(alongsideAt)[0] ?? null };
}
