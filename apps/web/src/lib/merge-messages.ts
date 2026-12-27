/**
 * State-level message deduplication utility.
 *
 * All message sources (WebSocket, polling, catch-up, load-more) go through
 * this function instead of directly calling setMessages. This ensures
 * duplicates are caught at write time, not just at render time.
 *
 * @see docs/notes/2026-03-17-chat-message-duplication-report.md
 */
import {
  type ChatMessageAppend,
  compareMessagePositions,
  toolMessageRevision,
} from '@simple-agent-manager/shared';

import type { ChatMessageResponse } from './api';

export type MergeStrategy = 'replace' | 'append' | 'prepend';

/** Canonical rows only grow. A delayed snapshot must never erase a newer prefix. */
function longerAssistantPrefix(
  current: ChatMessageResponse,
  incoming: ChatMessageResponse
): ChatMessageResponse | null {
  if (
    current.role === 'tool' &&
    incoming.role === 'tool' &&
    current.sessionId === incoming.sessionId
  ) {
    const before = toolMessageRevision(current.toolMetadata);
    const after = toolMessageRevision(incoming.toolMetadata);
    if (before || after) return after > before ? incoming : current;
  }
  if (
    current.role !== 'assistant' ||
    incoming.role !== 'assistant' ||
    current.sessionId !== incoming.sessionId ||
    current.createdAt !== incoming.createdAt ||
    current.sequence !== incoming.sequence
  )
    return null;
  if (current.content.startsWith(incoming.content)) return current;
  if (incoming.content.startsWith(current.content)) return incoming;
  return null;
}

/** Apply a socket delta, detecting gaps instead of displaying an incomplete suffix. */
export function applyMessageAppend(
  messages: ChatMessageResponse[],
  append: ChatMessageAppend
): { messages: ChatMessageResponse[]; needsCatchUp: boolean } {
  const row = messages.find((message) => message.id === append.id);
  if (
    !row ||
    row.sessionId !== append.sessionId ||
    row.role !== 'assistant' ||
    !Number.isSafeInteger(append.offset) ||
    append.offset < 0 ||
    !Number.isSafeInteger(append.revision) ||
    append.revision !== append.offset + append.content.length
  ) {
    return { messages, needsCatchUp: true };
  }
  if (row.content.length >= append.revision) {
    return {
      messages,
      needsCatchUp: row.content.slice(append.offset, append.revision) !== append.content,
    };
  }
  if (row.content.length !== append.offset) return { messages, needsCatchUp: true };
  return {
    messages: messages.map((message) =>
      message === row ? { ...message, content: message.content + append.content } : message
    ),
    needsCatchUp: false,
  };
}

/** A message the server has persisted; only those carry a sequence. */
export function isPersistedMessage(
  message: ChatMessageResponse
): message is ChatMessageResponse & { sequence: number } {
  return Number.isSafeInteger(message.sequence);
}

/**
 * Transcript order. Persisted messages follow the server's total order —
 * createdAt, then sequence, then id. An optimistic row has no sequence yet, so
 * it sorts by createdAt and then id.
 */
function compareMessages(a: ChatMessageResponse, b: ChatMessageResponse): number {
  if (isPersistedMessage(a) && isPersistedMessage(b)) return compareMessagePositions(a, b);
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Check if a message is an optimistic (client-generated) message.
 */
function isOptimistic(msg: ChatMessageResponse): boolean {
  return msg.id.startsWith('optimistic-');
}

/**
 * Optimistic rows a confirmed row has replaced. Callers hand cached rows back to a merge
 * (a snapshot taken before the confirmation arrived, the live rows of a poll), so a replaced
 * row must stay replaced or it returns as a second copy of the message. Ids are random per
 * send, and one entry is kept per message sent from this tab.
 */
const retiredOptimisticIds = new Set<string>();
/** The stored message id the server returned for an optimistic row's send. */
const storedIdByOptimisticId = new Map<string, string>();
/** The values of `storedIdByOptimisticId`: stored rows that confirm one known optimistic row. */
const linkedStoredIds = new Set<string>();
/** Confirmed rows that already replaced an optimistic row; they never replace a second one. */
const spentConfirmedIds = new Set<string>();

/**
 * Records the transcript row the server stored for an optimistic row. Any later merge that
 * holds both drops the optimistic row: the exact match, where matching by text cannot tell
 * a repeated message from its own confirmation.
 */
export function recordOptimisticMessageStored(optimisticId: string, storedId: string): void {
  if (retiredOptimisticIds.has(optimisticId)) return;
  storedIdByOptimisticId.set(optimisticId, storedId);
  linkedStoredIds.add(storedId);
}

/**
 * Retires an optimistic row whose send failed. The composer keeps the text for a retry, so the
 * row would only be a second copy of it, and one a retry's stored row could never replace.
 */
export function discardOptimisticMessage(optimisticId: string): void {
  retireOptimistic(optimisticId);
}

/** Clears the optimistic-row bookkeeping. Tests call it between cases that reuse ids. */
export function forgetOptimisticMessages(): void {
  retiredOptimisticIds.clear();
  storedIdByOptimisticId.clear();
  linkedStoredIds.clear();
  spentConfirmedIds.clear();
}

/** Marks an optimistic row replaced, and the confirmed row that replaced it, when known, used. */
function retireOptimistic(id: string, confirmedId?: string): void {
  retiredOptimisticIds.add(id);
  const storedId = storedIdByOptimisticId.get(id);
  if (storedId !== undefined) {
    storedIdByOptimisticId.delete(id);
    linkedStoredIds.delete(storedId);
  }
  const spentId = confirmedId ?? storedId;
  if (spentId !== undefined) spentConfirmedIds.add(spentId);
}

/**
 * Whether matching by text may pair these rows. Once the server has named an optimistic row's
 * stored row, only that row confirms it, and that row confirms nothing else: an earlier message
 * with the same text loading late must not hide the new one.
 */
function claimableOptimistic(msg: ChatMessageResponse): boolean {
  return msg.role === 'user' && isOptimistic(msg) && !storedIdByOptimisticId.has(msg.id);
}
function claimingConfirmed(msg: ChatMessageResponse): boolean {
  return (
    msg.role === 'user' &&
    !isOptimistic(msg) &&
    !linkedStoredIds.has(msg.id) &&
    !spentConfirmedIds.has(msg.id)
  );
}

/**
 * Removes optimistic rows already replaced, or whose stored row is in the same merge. Callers
 * pass the optimistic ids they put in the map, so a merge of thousands of stored rows does not
 * walk them all again.
 */
function dropReplacedOptimistic(
  map: Map<string, ChatMessageResponse>,
  optimisticIds: Iterable<string>
): void {
  for (const id of optimisticIds) {
    if (!map.has(id)) continue;
    const storedId = storedIdByOptimisticId.get(id);
    if (retiredOptimisticIds.has(id) || (storedId !== undefined && map.has(storedId))) {
      map.delete(id);
      retireOptimistic(id);
    }
  }
}

/**
 * Message ids queued by text, oldest first, for one merge. Reconciling a message costs O(1)
 * rather than a scan of every loaded message: a refresh after a long absence can append tens
 * of thousands of rows at once.
 */
function idsByContent() {
  const queues = new Map<string, string[]>();
  return {
    add(content: string, id: string): void {
      const ids = queues.get(content);
      if (ids) ids.push(id);
      else queues.set(content, [id]);
    },
    /** Removes and returns the oldest id queued under this text, if any. */
    take: (content: string): string | undefined => queues.get(content)?.shift(),
  };
}

/**
 * Merge incoming messages into the existing message array, deduplicating by ID.
 *
 * Strategies:
 * - `replace`: Incoming messages are authoritative (from REST API). Replaces
 *   the full message set, but preserves optimistic messages that don't yet
 *   have a server-confirmed counterpart.
 * - `append`: Add incoming messages to the end (WebSocket real-time delivery).
 *   Skips messages whose ID already exists.
 * - `prepend`: Add incoming messages to the beginning (load-more pagination).
 *   Skips messages whose ID already exists.
 *
 * All strategies return a sorted, deduplicated array.
 */
export function mergeMessages(
  prev: ChatMessageResponse[],
  incoming: ChatMessageResponse[],
  strategy: MergeStrategy
): ChatMessageResponse[] {
  if (strategy === 'replace') {
    return mergeReplace(prev, incoming);
  }
  if (strategy === 'append') {
    return mergeAppend(prev, incoming);
  }
  // prepend
  return mergePrepend(prev, incoming);
}

/**
 * Replace strategy: incoming is authoritative for its time range, but
 * messages outside that range are preserved: earlier-loaded ones (from "load
 * more" pagination), and newer ones — live rows that arrived after the server
 * built the window.
 *
 * This prevents polling and WebSocket catch-up from discarding messages
 * that the user explicitly loaded via the "Load earlier messages" button, or
 * that the socket delivered while the window was in flight.
 *
 * Note: confirmed user rows are never deduplicated by content, here or in the
 * append strategy. The REST API snapshot is the ground truth, and the server-side
 * content dedup in persistMessageBatch drops the agent's echo of a stored prompt.
 */
function mergeReplace(
  prev: ChatMessageResponse[],
  incoming: ChatMessageResponse[]
): ChatMessageResponse[] {
  const map = new Map<string, ChatMessageResponse>();

  // Find the incoming window's boundaries. Messages older than it were loaded
  // via pagination, and messages newer than it arrived after the server built
  // it; both should be kept.
  let oldestIncoming = Infinity;
  let newestIncoming = -Infinity;
  for (const msg of incoming) {
    if (msg.createdAt < oldestIncoming) {
      oldestIncoming = msg.createdAt;
    }
    if (msg.createdAt > newestIncoming) {
      newestIncoming = msg.createdAt;
    }
  }

  // Preserve messages from prev outside the incoming window. For messages at
  // exactly a boundary timestamp, preserve them only if their ID is not in the
  // incoming set — this prevents silent drops when the server returns only some
  // messages at that timestamp.
  const incomingIds = new Set(incoming.map((m) => m.id));
  for (const msg of prev) {
    if (
      !isOptimistic(msg) &&
      !incomingIds.has(msg.id) &&
      (msg.createdAt <= oldestIncoming || msg.createdAt >= newestIncoming)
    ) {
      map.set(msg.id, msg);
    }
  }

  // Add all incoming messages (authoritative for the recent range)
  const previousById = new Map(prev.map((message) => [message.id, message]));
  for (const msg of incoming) {
    const current = map.get(msg.id) ?? previousById.get(msg.id);
    map.set(msg.id, current ? (longerAssistantPrefix(current, msg) ?? msg) : msg);
  }

  // Preserve optimistic messages that haven't been confirmed yet. Each confirmed user row
  // this window brings that was not loaded before confirms one optimistic row with its
  // text, oldest first. A row already on screen is an earlier message, not a confirmation,
  // so a repeated message stays until its own row arrives.
  const unseenConfirmed = idsByContent();
  for (const msg of incoming) {
    if (claimingConfirmed(msg) && !previousById.has(msg.id)) {
      unseenConfirmed.add(msg.content, msg.id);
    }
  }
  const optimisticRows = prev.filter(isOptimistic).sort(compareMessages);
  for (const msg of optimisticRows) {
    // A row already replaced is dropped below; it must not use up a claim meant for a newer one.
    if (retiredOptimisticIds.has(msg.id)) continue;
    const confirmedId = claimableOptimistic(msg) ? unseenConfirmed.take(msg.content) : undefined;
    if (confirmedId) retireOptimistic(msg.id, confirmedId);
    else map.set(msg.id, msg);
  }
  // Callers can hand cached rows back as the window, optimistic ones included.
  dropReplacedOptimistic(map, [
    ...optimisticRows.map((msg) => msg.id),
    ...incoming.filter(isOptimistic).map((msg) => msg.id),
  ]);

  return Array.from(map.values()).sort(compareMessages);
}

/**
 * Append strategy: add incoming messages that don't already exist.
 * Also handles optimistic-to-confirmed reconciliation for user messages.
 */
function mergeAppend(
  prev: ChatMessageResponse[],
  incoming: ChatMessageResponse[]
): ChatMessageResponse[] {
  const map = new Map<string, ChatMessageResponse>();

  // Build map from existing messages
  const optimisticIds: string[] = [];
  for (const msg of prev) {
    map.set(msg.id, msg);
    if (isOptimistic(msg)) optimisticIds.push(msg.id);
  }
  dropReplacedOptimistic(map, optimisticIds);
  const optimistic = idsByContent();
  for (const id of optimisticIds) {
    const msg = map.get(id);
    if (msg && claimableOptimistic(msg)) optimistic.add(msg.content, msg.id);
  }

  // Add incoming, skipping duplicates and reconciling optimistic messages
  for (const msg of incoming) {
    const current = map.get(msg.id);
    if (current) {
      map.set(msg.id, longerAssistantPrefix(current, msg) ?? current);
      continue;
    }

    // A server-confirmed message replaces the optimistic row it stands in for. A user message
    // whose text matches an earlier one is still a new message: people repeat themselves
    // ("continue", "yes"). Dropping it hid the message and joined the replies on either side
    // into one bubble. The agent's echo of an accepted prompt, the double delivery this once
    // guarded against, is dropped by the server (`persistMessageBatch` content dedup) and never
    // broadcast.
    const optimisticId = claimingConfirmed(msg) ? optimistic.take(msg.content) : undefined;
    if (optimisticId) {
      map.delete(optimisticId);
      retireOptimistic(optimisticId, msg.id);
    }

    map.set(msg.id, msg);
    if (isOptimistic(msg)) optimisticIds.push(msg.id);
  }
  // An incoming optimistic row may be one a confirmed row already replaced.
  dropReplacedOptimistic(map, optimisticIds);

  return Array.from(map.values()).sort(compareMessages);
}

/**
 * Prepend strategy: add older messages that don't already exist.
 * Used by load-more pagination.
 */
function mergePrepend(
  prev: ChatMessageResponse[],
  incoming: ChatMessageResponse[]
): ChatMessageResponse[] {
  const map = new Map<string, ChatMessageResponse>();

  // Build map from existing messages (these take priority)
  for (const msg of prev) {
    map.set(msg.id, msg);
  }

  // Add incoming older messages, skipping duplicates
  for (const msg of incoming) {
    const current = map.get(msg.id);
    if (current) {
      map.set(msg.id, longerAssistantPrefix(current, msg) ?? current);
    } else {
      map.set(msg.id, msg);
    }
  }

  return Array.from(map.values()).sort(compareMessages);
}

/**
 * Get the ID of the last message in an array, or null if empty.
 * Used by autoscroll to detect genuinely new messages (vs. dedup artifacts).
 */
export function getLastMessageId(messages: ChatMessageResponse[]): string | null {
  return messages.at(-1)?.id ?? null;
}
