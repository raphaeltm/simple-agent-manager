/**
 * The Library files of one inbox item ("Files in this item", and the count on a list row).
 *
 * Nothing is stored for this: an item's files are the file links on the ask (`asks.links_json`)
 * and on each of its responses (D1 `inbox_conversation_entries`, kind `response_links`). The
 * item read and the list both derive them here, so the count on a row and the list in the item
 * cannot disagree. A person's own reply attachments are not part of it: they are not readable
 * after sending.
 */
import {
  type InboxItemFile,
  type InboxItemUpdateNote,
  type InboxLink,
  isInboxFileLink,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import { InboxLinksSchema } from './inbox-rows';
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
 * The subquery the inbox list selects for each row of a page: the `detail_json` of the item's
 * newest linked responses as a JSON array of strings (`listRowFileCount` reads it). Its one
 * placeholder takes `max + 1`. Strings, not parsed JSON: SQLite's `json()` raises on a
 * malformed value, which would fail the whole list for one bad row (rule 50).
 */
export function listRowResponseLinksSql(projectIdSql: string, itemRefSql: string): string {
  return `(SELECT json_group_array(linked.detail_json) FROM (
      SELECT e.detail_json FROM inbox_conversation_entries e
       WHERE e.project_id = ${projectIdSql} AND e.item_ref = ${itemRefSql}
         AND e.kind = 'response_links'
       ORDER BY e.created_at DESC, e.id DESC LIMIT ?) linked)`;
}

function unreadable(where: { projectId: string; itemRef: string }, error: unknown): void {
  console.warn(
    JSON.stringify({
      event: 'inbox.list_response_links_unreadable',
      projectId: where.projectId,
      itemRef: where.itemRef,
      error: error instanceof Error ? error.message : String(error),
    })
  );
}

/**
 * How many files a list row has, from its ask links and the value `listRowResponseLinksSql`
 * selected. A response whose links cannot be read counts for none and is logged; the row and
 * its other files stay (rule 50). `truncated`: the item has more linked responses than `max`.
 */
export function listRowFileCount(
  askLinks: InboxLink[],
  responseLinksJson: unknown,
  max: number,
  where: { projectId: string; itemRef: string }
): { count: number; truncated: boolean } {
  let details: unknown[] = [];
  if (typeof responseLinksJson === 'string') {
    try {
      const parsed: unknown = JSON.parse(responseLinksJson);
      if (Array.isArray(parsed)) details = parsed;
    } catch (error) {
      unreadable(where, error);
    }
  }
  const responses: InboxResponseLinks[] = [];
  for (const detail of details.slice(0, max)) {
    try {
      if (typeof detail !== 'string') throw new Error('links entry is not text');
      const { links } = v.parse(ResponseLinksDetailSchema, JSON.parse(detail) as unknown);
      responses.push({ threadId: '', createdAt: 0, links });
    } catch (error) {
      unreadable(where, error);
    }
  }
  const files = inboxItemFiles({
    askLinks,
    askCreatedAt: 0,
    responses,
    updates: [],
    olderUpdatesExist: false,
  });
  return { count: files.length, truncated: details.length > max };
}
