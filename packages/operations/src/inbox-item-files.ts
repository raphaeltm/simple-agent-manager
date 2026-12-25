/**
 * The Library files of one inbox item ("Files in this item", and the count on a list row).
 *
 * Nothing is stored for this: an item's files are the file links on the ask (`asks.links_json`)
 * and on each of its responses (D1 `inbox_conversation_entries`, kind `response_links`). The
 * item read and the list both derive them here, from the same rows under the same cap
 * (`inbox.itemFilesMax`), so the count on a row and the list in the item agree. A person's own
 * reply attachments are not part of it: these are the files the agent handed over, and a
 * person's own files show on the reply that sent them.
 */
import {
  INBOX_FILE_LINK_KINDS,
  type InboxItemFile,
  type InboxItemResponse,
  type InboxItemUpdateNote,
  type InboxLink,
  isInboxFileId,
  isInboxFileLink,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import { InboxLinksSchema } from './inbox-rows';
import { responseBytes } from './response-budget';
import type { OperationContext } from './types';

/** The links one response carries, as its `response_links` row holds them. */
export interface InboxResponseLinks {
  threadId: string;
  createdAt: number;
  links: InboxLink[];
}

/** `detail_json` of a `response_links` row. */
export const ResponseLinksDetailSchema = v.object({ links: InboxLinksSchema });

/**
 * Every Library file of an item once, newest first.
 *
 * A file on the ask is dated by the newest update note that added it, which is also the message
 * it is shown in. With no such note it was there when the item was filed, unless the item has
 * older notes than were read: then when it was added is not known (`addedAt: null`). A file
 * attached in more than one place is listed at its newest.
 */
export function inboxItemFiles(input: {
  askLinks: InboxLink[];
  /** When the item was filed (ms). */
  askCreatedAt: number;
  responses: InboxResponseLinks[];
  /** The update notes this read covers, in any order. */
  updates: Pick<InboxItemUpdateNote, 'id' | 'createdAt' | 'addedLinks'>[];
  /** The item has older update notes than `updates`. */
  olderUpdatesExist: boolean;
}): InboxItemFile[] {
  const candidates: InboxItemFile[] = [];
  for (const link of input.askLinks) {
    if (!isInboxFileLink(link)) continue;
    let added: { id: string; createdAt: number } | null = null;
    for (const note of input.updates) {
      if (added !== null && note.createdAt <= added.createdAt) continue;
      if (note.addedLinks.some((other) => isInboxFileLink(other) && other.id === link.id))
        added = note;
    }
    if (added) {
      candidates.push({
        link,
        addedAt: added.createdAt,
        source: { kind: 'update', noteId: added.id },
      });
    } else {
      candidates.push({
        link,
        addedAt: input.olderUpdatesExist ? null : input.askCreatedAt,
        source: { kind: 'ask' },
      });
    }
  }
  for (const response of input.responses) {
    for (const link of response.links) {
      if (!isInboxFileLink(link)) continue;
      candidates.push({
        link,
        addedAt: response.createdAt,
        source: { kind: 'response', threadId: response.threadId },
      });
    }
  }
  const newest = new Map<string, InboxItemFile>();
  const time = (file: InboxItemFile) => file.addedAt ?? Number.NEGATIVE_INFINITY;
  for (const file of candidates) {
    const kept = newest.get(file.link.id);
    if (!kept || time(file) > time(kept)) newest.set(file.link.id, file);
  }
  return [...newest.values()].sort(
    (a, b) => time(b) - time(a) || a.link.id.localeCompare(b.link.id)
  );
}

/**
 * The statement that reads an item's newest `max` linked responses, plus one more row that only
 * says whether older ones exist. Bound to its project and item (rule 11).
 */
export function itemResponseLinksStatement(
  ctx: Pick<OperationContext, 'env'>,
  input: { projectId: string; itemRef: string; max: number }
) {
  return ctx.env.DATABASE.prepare(
    `SELECT id, kind, thread_id, detail_json, created_at FROM inbox_conversation_entries
      WHERE project_id = ? AND item_ref = ? AND kind = 'response_links'
      ORDER BY created_at DESC, id DESC LIMIT ?`
  ).bind(input.projectId, input.itemRef, input.max + 1);
}

/**
 * The files of an item for its first read, from the rows `itemResponseLinksStatement` returned.
 * At most `max` linked responses are read and at most `max` files are listed, newest kept;
 * `truncated` says either cap left something out (rule 65).
 */
export function listedItemFiles(input: {
  askLinks: InboxLink[];
  askCreatedAt: number;
  max: number;
  /** Up to `max + 1` rows, newest first. */
  linkedRows: Record<string, unknown>[];
  /** Reads one row; null for a row that cannot be read (it is skipped and logged there). */
  readRow: (raw: Record<string, unknown>) => InboxResponseLinks | null;
  updates: Pick<InboxItemUpdateNote, 'id' | 'createdAt' | 'addedLinks'>[];
  olderUpdatesExist: boolean;
}): { files: InboxItemFile[]; truncated: boolean } {
  const responses: InboxResponseLinks[] = [];
  for (const raw of input.linkedRows.slice(0, input.max)) {
    const read = input.readRow(raw);
    if (read) responses.push(read);
  }
  const files = inboxItemFiles({
    askLinks: input.askLinks,
    askCreatedAt: input.askCreatedAt,
    responses,
    updates: input.updates,
    olderUpdatesExist: input.olderUpdatesExist,
  });
  return {
    files: files.slice(0, input.max),
    truncated: input.linkedRows.length > input.max || files.length > input.max,
  };
}

const FILE_KINDS_SQL = INBOX_FILE_LINK_KINDS.map((kind) => `'${kind}'`).join(', ');

/**
 * An item read for a surface that rejects a whole response over a byte cap (the Connector): the
 * newest files that fit `maxBytes` are kept, and `item.filesTruncated` says when some were left
 * out (rule 65). Only the list of files gives way: it repeats links the item and its
 * conversation already carry, so a read that fitted without the list still fits.
 */
export function fitItemFiles(result: InboxItemResponse, maxBytes: number): InboxItemResponse {
  const files = result.files;
  if (!files || files.length === 0 || responseBytes(result) <= maxBytes) return result;
  const keeping = (count: number): InboxItemResponse => ({
    ...result,
    item: { ...result.item, filesTruncated: true },
    files: files.slice(0, count),
  });
  let low = 0;
  let high = files.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (responseBytes(keeping(middle)) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return keeping(low);
}

/**
 * What the inbox list selects for each row of a page, to count the row's files: a JSON object
 * with `rows` (how many linked responses the item has, counted up to `max + 1`), `bad` (how many
 * of those hold unreadable JSON) and `ids` (distinct file ids on the newest `max` of them, at
 * most `max + 1`). `params(max)` are its three placeholders, in order.
 *
 * Only ids leave SQLite, and a bounded number of them. Selecting the rows' whole `detail_json`
 * would build one string of up to `max + 1` link documents per list row, and D1 fails a
 * statement whose string passes 2 MB: one heavily linked item would take the whole inbox list
 * down with it. A stored id is at most 500 characters, so the value is at most about
 * `(max + 1) * 500` bytes: 250 KB at the setting's ceiling, a few KB at the default with real
 * file ids (`inbox-list-file-count.test.ts` measures it).
 *
 * Nothing here can raise on a stored value (rule 50): `json_each` only reads text `json_valid`
 * accepts, and `json_extract` only reads a link that is an object. The item read also checks
 * each link against the link schema; these rows have one writer, which validates them.
 */
export const listRowResponseLinks = {
  sql(projectIdSql: string, itemRefSql: string): string {
    const newest = (columns: string) =>
      `SELECT ${columns} FROM inbox_conversation_entries e
        WHERE e.project_id = ${projectIdSql} AND e.item_ref = ${itemRefSql}
          AND e.kind = 'response_links'
        ORDER BY e.created_at DESC, e.id DESC LIMIT ?`;
    return `(SELECT json_object('rows', counted.n, 'bad', counted.bad, 'ids', json(COALESCE((
        SELECT json_group_array(found.file_id) FROM (
          SELECT DISTINCT link.file_id FROM (
            SELECT CASE WHEN l.type = 'object' THEN
                CASE WHEN json_extract(l.value, '$.kind') IN (${FILE_KINDS_SQL})
                      AND json_type(l.value, '$.id') = 'text'
                     THEN json_extract(l.value, '$.id') END END AS file_id
              FROM (${newest('e.detail_json')}) linked,
                   json_each(CASE WHEN json_valid(linked.detail_json)
                                  THEN linked.detail_json ELSE '{}' END, '$.links') l) link
           WHERE link.file_id IS NOT NULL LIMIT ?) found), '[]')))
      FROM (SELECT COUNT(*) AS n, COALESCE(SUM(NOT json_valid(probe.detail_json)), 0) AS bad
              FROM (${newest('e.detail_json')}) probe) counted)`;
  },
  params: (max: number): number[] => [max, max + 1, max + 1],
};

const ListRowLinksSchema = v.object({
  rows: v.number(),
  bad: v.number(),
  ids: v.array(v.unknown()),
});

/**
 * How many files a list row has, from its ask links and the value `listRowResponseLinks`
 * selected: each file once, at most `max`. `truncated`: the item has more linked responses, or
 * more files, than `max`. A value that cannot be read counts the ask's files only and is
 * logged; the row stays (rule 50).
 */
export function listRowFileCount(
  askLinks: InboxLink[],
  responseLinksJson: unknown,
  max: number,
  where: { projectId: string; itemRef: string }
): { count: number; truncated: boolean } {
  const ids = new Set<string>();
  for (const link of askLinks) if (isInboxFileLink(link)) ids.add(link.id);
  let rows = 0;
  const unreadable = (detail: Record<string, unknown>) =>
    console.warn(
      JSON.stringify({ event: 'inbox.list_response_links_unreadable', ...where, ...detail })
    );
  try {
    if (typeof responseLinksJson !== 'string') throw new Error('links value is not text');
    const read = v.parse(ListRowLinksSchema, JSON.parse(responseLinksJson) as unknown);
    rows = read.rows;
    for (const id of read.ids) if (isInboxFileId(id)) ids.add(id);
    if (read.bad > 0) unreadable({ responses: read.bad });
  } catch (error) {
    unreadable({ error: error instanceof Error ? error.message : String(error) });
  }
  return { count: Math.min(ids.size, max), truncated: rows > max || ids.size > max };
}
