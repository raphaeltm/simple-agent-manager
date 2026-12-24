import type {
  InboxConversation,
  InboxConversationResponse,
  InboxItem,
  InboxItemFile,
  InboxItemUpdateNote,
  InboxLink,
  InboxReplyMessage,
} from '@simple-agent-manager/shared';

import type { InboxConversationCursor } from '../../lib/api';
import { formatAge, isLibraryFileLink } from './inbox-model';

/**
 * Pure model of an inbox item as a conversation (idea 01M7N16AF5HDPH1ZND4D4RJ00J): the ask is
 * the agent's first message, then the person's replies (canonical chat messages), the agent's
 * responses (comment threads anchored on the item) and the notes SAM writes when the agent edits
 * the item, in time order.
 */

/**
 * One turn after the ask. An agent response is a comment thread anchored on the item; its
 * follow-ups are turns of their own, placed by their own time (a follow-up can come long after
 * later turns). `response` is the agent's text with the references it attached; `comment` is a
 * person's comment in a thread; `update` is the note left by an edit of the item.
 */
export type InboxConversationEntry =
  | { kind: 'reply'; id: string; at: number; reply: InboxReplyMessage }
  | { kind: 'response'; id: string; at: number; body: string; links: InboxLink[] }
  | { kind: 'comment'; id: string; at: number; body: string; name: string | null }
  | { kind: 'update'; id: string; at: number; update: InboxItemUpdateNote };

/** An agent turn: it carries the answer controls when it is the newest one. */
export type InboxAgentEntry = Extract<InboxConversationEntry, { kind: 'response' | 'update' }>;

/** The key of an entry, unique across kinds (a React key, and how turns are found again). */
export const entryKey = (entry: Pick<InboxConversationEntry, 'kind' | 'id'>): string =>
  `${entry.kind}:${entry.id}`;

const isAgentEntry = (entry: InboxConversationEntry | undefined): entry is InboxAgentEntry =>
  entry?.kind === 'response' || entry?.kind === 'update';

function threadEntries(thread: InboxConversationResponse): InboxConversationEntry[] {
  const out: InboxConversationEntry[] = [];
  if (typeof thread?.id !== 'string' || typeof thread.createdAt !== 'number') return out;
  out.push({
    kind: 'response',
    id: thread.id,
    at: thread.createdAt,
    body: thread.body ?? '',
    // Links belong to the response itself, not to follow-ups in its thread.
    links: Array.isArray(thread.links) ? thread.links : [],
  });
  for (const followUp of thread.replies ?? []) {
    if (typeof followUp?.id !== 'string' || typeof followUp.createdAt !== 'number') continue;
    const id = `${thread.id}/${followUp.id}`;
    out.push(
      followUp.author?.kind === 'agent'
        ? { kind: 'response', id, at: followUp.createdAt, body: followUp.body ?? '', links: [] }
        : {
            kind: 'comment',
            id,
            at: followUp.createdAt,
            body: followUp.body ?? '',
            name: followUp.author?.name?.trim() || null,
          }
    );
  }
  return out;
}

/**
 * Merge every page read so far. Reply pages walk back through earlier chat history and response
 * pages walk forward, so a later page can hold either older or newer turns: entries are
 * de-duplicated by id and sorted by time (id breaks ties so the order is stable).
 */
export function conversationEntries(
  pages: ReadonlyArray<InboxConversation | null | undefined>
): InboxConversationEntry[] {
  const byId = new Map<string, InboxConversationEntry>();
  for (const page of pages) {
    if (!page) continue;
    for (const reply of page.replies ?? []) {
      if (typeof reply?.id !== 'string' || typeof reply.createdAt !== 'number') continue;
      byId.set(`reply:${reply.id}`, { kind: 'reply', id: reply.id, at: reply.createdAt, reply });
    }
    for (const thread of page.responses ?? []) {
      for (const entry of threadEntries(thread)) byId.set(entryKey(entry), entry);
    }
    for (const update of page.updates ?? []) {
      if (typeof update?.id !== 'string' || typeof update.createdAt !== 'number') continue;
      byId.set(`update:${update.id}`, {
        kind: 'update',
        id: update.id,
        at: update.createdAt,
        update,
      });
    }
  }
  return [...byId.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

/**
 * Where to continue after `page`, or null when no stream has more. Only streams with a cursor
 * advance: replies and older update notes walk back in time, responses forward.
 */
export function nextConversationCursor(
  page: InboxConversation | null | undefined
): InboxConversationCursor | null {
  if (!page) return null;
  const cursor: InboxConversationCursor = {};
  if (page.nextReplyCursor) cursor.replyCursor = page.nextReplyCursor;
  if (typeof page.nextResponseCursor === 'number') cursor.responseCursor = page.nextResponseCursor;
  if (page.nextUpdateCursor) cursor.updateCursor = page.nextUpdateCursor;
  return Object.keys(cursor).length > 0 ? cursor : null;
}

/**
 * The key of the newest agent turn (a response or an update note), which carries the answer
 * controls; null keeps them on the ask.
 */
export function latestAgentEntryKey(entries: InboxConversationEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (isAgentEntry(entry)) return entryKey(entry);
  }
  return null;
}

/**
 * Where an item opens. After a reply: the first thing the agent did since the reader's own last
 * reply, so they read what is new to them in order (or that reply, while the agent has done
 * nothing yet). A reader who has not replied themselves starts from the last reply anyone sent.
 * Before any reply: the newest agent turn, where the answer controls are. Null starts at the ask.
 *
 * Replies are read a page of chat history at a time, so the item's last reply can be on a page
 * not read yet. `lastReplyAt` (the item's own record of its latest reply) still says what is new
 * then: the first agent turn after it.
 */
export function openingEntryKey(
  entries: InboxConversationEntry[],
  viewerId: string,
  lastReplyAt: number | null = null
): string | null {
  const lastReplyIndex = (mine: boolean): number => {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry?.kind === 'reply' && (!mine || entry.reply.userId === viewerId)) return index;
    }
    return -1;
  };
  const own = lastReplyIndex(true);
  const lastReply = own >= 0 ? own : lastReplyIndex(false);
  if (lastReply < 0) {
    const sinceUnread =
      lastReplyAt === null
        ? undefined
        : entries.find((entry) => isAgentEntry(entry) && entry.at > lastReplyAt);
    return sinceUnread ? entryKey(sinceUnread) : latestAgentEntryKey(entries);
  }
  const since = entries.slice(lastReply + 1).find(isAgentEntry);
  const target = since ?? entries[lastReply];
  return target ? entryKey(target) : null;
}

/**
 * The turn "New since your reply" sits above: the first thing the agent did after the reader's
 * own last reply. Null when the reader has not replied, or the agent has done nothing since.
 * The reader's reply can be on a page of chat history not read yet; the item's own record of its
 * latest reply (`latestReply`) still says where the new part starts when that reply is theirs.
 */
export function newSinceReplyKey(
  entries: InboxConversationEntry[],
  viewerId: string,
  latestReply: { userId: string; at: number } | null = null
): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.kind !== 'reply' || entry.reply.userId !== viewerId) continue;
    const since = entries.slice(index + 1).find(isAgentEntry);
    return since ? entryKey(since) : null;
  }
  if (latestReply?.userId !== viewerId) return null;
  const since = entries.find((entry) => isAgentEntry(entry) && entry.at > latestReply.at);
  return since ? entryKey(since) : null;
}

/**
 * What the conversation ends with while a reply is on its way to the agent or with it; null
 * once the agent has acted, or when nobody replied. Derived from the item's reply state: there
 * is no item status for it.
 */
export function threadStatusLine(
  item: Pick<InboxItem, 'latestReply' | 'withAgent'>,
  entries: InboxConversationEntry[]
): string | null {
  const latest = item.latestReply;
  if (!latest) return null;
  if (latest.deliveryState === 'failed')
    return 'Reply delivery not confirmed. Open the chat to check before resending.';
  if (latest.deliveryState === 'pending')
    return item.withAgent
      ? 'Delivering your reply…'
      : 'Reply not yet delivered. Open the chat to check.';
  if (!item.withAgent) return null;
  // The agent can have acted on an earlier reply while a later one is still with it.
  return isAgentEntry(entries.at(-1))
    ? 'With the agent. It has not responded to the latest reply yet.'
    : 'With the agent. It has not responded yet.';
}

/** The key of the turn a file of the item is shown in (`data-entry-key`); null is the ask. */
export function fileEntryKey(file: Pick<InboxItemFile, 'source'>): string | null {
  switch (file.source.kind) {
    case 'response':
      return `response:${file.source.threadId}`;
    case 'update':
      return `update:${file.source.noteId}`;
    default:
      return null;
  }
}

/** "3" or, when the item has more linked responses than a read covers, "3+". */
export function fileCountLabel(count: number, truncated: boolean | undefined): string {
  return truncated ? `${count}+` : String(count);
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * What an update note says, from the difference SAM recorded: "Changed the title and the text.
 * Added 1 file." An edit that changed nothing a reader can see says so.
 */
export function updateNoteSummary(update: InboxItemUpdateNote): string {
  const changed = [update.titleChanged && 'the title', update.textChanged && 'the text'].filter(
    (part): part is string => Boolean(part)
  );
  const added = Array.isArray(update.addedLinks) ? update.addedLinks : [];
  const files = added.filter(isLibraryFileLink).length;
  const links = added.length - files;
  const addedParts = [
    files > 0 && count(files, 'file', 'files'),
    links > 0 && count(links, 'link', 'links'),
  ].filter((part): part is string => Boolean(part));
  const sentences = [
    changed.length > 0 && `Changed ${changed.join(' and ')}.`,
    addedParts.length > 0 && `Added ${addedParts.join(' and ')}.`,
    update.removedLinkCount > 0 && `Removed ${count(update.removedLinkCount, 'link', 'links')}.`,
  ].filter((part): part is string => Boolean(part));
  return sentences.length > 0 ? sentences.join(' ') : 'No change to its title, text or links.';
}

/**
 * The person's text without the file list the chat appends for the agent
 * (`buildVisibleInitialPrompt`): the inbox shows attachments as chips instead.
 */
const ATTACHED_FILES_MARKER = '\n\n## Attached Files\n';
export function replyDisplayText(reply: InboxReplyMessage): string {
  // The chat appends its section last, so the last marker is the generated one; the person's
  // own text may contain the same heading.
  const cut = reply.attachments.length > 0 ? reply.content.lastIndexOf(ATTACHED_FILES_MARKER) : -1;
  return (cut >= 0 ? reply.content.slice(0, cut) : reply.content).trim();
}

/** "You" for the viewer, the person's name, else "A teammate". */
export function replierName(
  reply: { userId: string | null; name?: string | null },
  viewerId: string
): string {
  if (reply.userId && reply.userId === viewerId) return 'You';
  return reply.name?.trim() || 'A teammate';
}

/** What a list row says about the item's conversation, or null when nobody has replied. */
export interface InboxRowReplyHint {
  /** True when the agent acted after the reply and the item came back. */
  fresh: boolean;
  text: string;
}

export function rowReplyHint(
  item: InboxItem,
  viewerId: string,
  now: number
): InboxRowReplyHint | null {
  const latest = item.latestReply;
  if (!latest) return null;
  if (latest.deliveryState === 'failed')
    return {
      fresh: false,
      text: 'Reply delivery not confirmed · Open the chat to check before resending',
    };
  if (latest.deliveryState === 'pending')
    return {
      fresh: false,
      text: item.withAgent
        ? 'Delivering your reply…'
        : 'Reply not yet delivered · Open the chat to check',
    };
  const who = replierName(latest, viewerId);
  const age = formatAge(latest.repliedAt, now);
  // Back from the agent: it responded or changed the ask after the reply. A closed item (the
  // agent resolved it) is not fresh news, and neither is one still with the agent.
  if (!item.withAgent && item.canReply === true)
    return { fresh: true, text: `The agent responded · ${who} replied ${age} ago` };
  return { fresh: false, text: `${who} replied ${age} ago` };
}
