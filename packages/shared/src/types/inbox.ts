/**
 * Inbox: one item per ask from an agent (or SAM) to a person, read across projects
 * (idea 01M7G03ZCQ6TM6CMEYDRKQ8ST9). Every item names the store that holds its record; the
 * inbox keeps no copy (`packages/operations/src/inbox-list-core.ts`).
 *
 * Stores:
 * - `ask`: D1 `asks` (questions since slice G, reviews, results, human tasks, errors)
 * - `attention`: a permission (until slice J), or a question asked before slice G, held as a
 *   ProjectData attention marker and read from the `session_summaries.attention_json` index
 * - `secret`: D1 `runtime_secret_requests`
 * - `approval`: D1 `operations_action_approvals`
 */

import type { InboxItemCommentThread, InboxTaskDetail } from './inbox-tasks';
import type { TaskAttachment } from './task';

export const INBOX_STORES = ['ask', 'attention', 'secret', 'approval'] as const;
export type InboxStore = (typeof INBOX_STORES)[number];

export const INBOX_ITEM_KINDS = [
  'question',
  'permission',
  'form',
  'url',
  'secret',
  'approval',
  'review',
  'result',
  'task',
  'error',
] as const;
export type InboxItemKind = (typeof INBOX_ITEM_KINDS)[number];

/** Kinds an `asks` row may hold. */
export const ASK_KINDS = ['question', 'review', 'result', 'task', 'error'] as const;
export type AskKind = (typeof ASK_KINDS)[number];

export const ASK_STATUSES = [
  'open',
  'answered',
  'done',
  'archived',
  'cancelled',
  'expired',
] as const;
export type AskStatus = (typeof ASK_STATUSES)[number];

export const ASK_ASSIGNEE_KINDS = ['user', 'team'] as const;
export type AskAssigneeKind = (typeof ASK_ASSIGNEE_KINDS)[number];

/**
 * List filters. `needs_you` (default): open items this viewer can act on. `blocking`: the open
 * items an agent is stopped on. `tasks` / `reviews`: open `asks` of that kind. `archived`:
 * archived `asks` rows (questions, permissions, secrets and approvals close in their own store
 * and are not listed once closed).
 */
export const INBOX_FILTERS = ['needs_you', 'blocking', 'tasks', 'reviews', 'archived'] as const;
export type InboxFilter = (typeof INBOX_FILTERS)[number];

/**
 * What the agent that filed the item is doing, from its task:
 * `waiting` (paused on this item), `working`, `finished`, `not_started`, or `unknown` when the
 * item has no task.
 */
export const INBOX_AGENT_STATES = [
  'waiting',
  'working',
  'finished',
  'not_started',
  'unknown',
] as const;
export type InboxAgentState = (typeof INBOX_AGENT_STATES)[number];

/** A reference the reader resolves with their own access. Never carries secret material. */
export interface InboxLink {
  kind: string;
  id: string;
  label: string | null;
}

/**
 * The link kinds shown as a Library file. Agents attach `file`; the inbox has always shown a
 * stored `library` link the same way, so both are listed and counted.
 */
export const INBOX_FILE_LINK_KINDS: readonly string[] = ['file', 'library'];

/** Whether `id` can be a Library file id. `.` and `..` would resolve as path segments. */
export function isInboxFileId(id: unknown): id is string {
  return typeof id === 'string' && id !== '' && id !== '.' && id !== '..';
}

/** Whether a link is a Library file (`INBOX_FILE_LINK_KINDS`, with an id that can be one). */
export function isInboxFileLink(link: Pick<InboxLink, 'kind' | 'id'>): boolean {
  return INBOX_FILE_LINK_KINDS.includes(link.kind) && isInboxFileId(link.id);
}

/**
 * Fixes an `error` item can offer (inbox slice E). `retry`, `wake` and `resume` run the existing
 * retry / wake / resume operation with the answering person's authority; `open_chat` is handled
 * by the client (navigate to the item's chat) and the answer route refuses it.
 */
export const INBOX_ERROR_ACTIONS = ['retry', 'wake', 'resume', 'open_chat'] as const;
export type InboxErrorAction = (typeof INBOX_ERROR_ACTIONS)[number];

export interface InboxErrorActionOption {
  id: InboxErrorAction;
  label: string;
}

/** How the item is answered. The shape of the `answer` request follows from `type`. */
export type InboxAnswerSpec =
  /** Pick one of `options` (`answer`), or type text when `allowText`. */
  | { type: 'options'; options: string[]; allowText: boolean }
  /** Free text (`answer`). */
  | { type: 'text' }
  /** A live runtime interaction: `optionId`, `decline: true` or `formContent`. */
  | {
      type: 'interaction';
      interactionId: string | null;
      interactionKind: 'permission' | 'form' | 'url';
    }
  /** A secure value (`secret`, browser only) or `decline: true`. */
  | { type: 'secret'; envKey: string; requestId: string }
  /** `decision: 'approve' | 'deny'` with an optional `note`. */
  | { type: 'approval'; action: string; targetType: string; targetId: string }
  /** "Looks good" / "Mark done": no fields, or an optional `answer` comment. */
  | { type: 'acknowledge' }
  /** A system error: run one of `actions` (`action`), first is primary. Archive dismisses it. */
  | { type: 'actions'; actions: InboxErrorActionOption[] };

export interface InboxItem {
  /** Stable reference: `ask:<id>`, `attention:<sessionId>:<markerId>`, `secret:<id>`, `approval:<id>`. */
  ref: string;
  store: InboxStore;
  kind: InboxItemKind;
  projectId: string;
  projectName: string | null;
  sessionId: string | null;
  topic: string | null;
  taskId: string | null;
  /** Items with the same key come from one chat (or one group) and render as a stack. */
  stackKey: string;
  /** One sentence. Agent-written: untrusted. */
  title: string;
  /** The agent's reason or body. Agent-written: untrusted. */
  body: string | null;
  blocking: boolean;
  agentState: InboxAgentState;
  /** Open items are `open`; `asks` rows carry their own status. */
  status: AskStatus;
  createdAt: string;
  /** Last change; for an `error` item, when it last failed. */
  updatedAt: string;
  /**
   * List pages only: when the item was last handled, the latest of when the person closed it, replied
   * to it, or the agent acted on that reply. Archived is ordered by it, newest first.
   */
  activityAt?: string;
  /** `error` items: how many times the thing failed while the item was open. Null otherwise. */
  failureCount: number | null;
  expiresAt: string | null;
  dueAt: string | null;
  answerSpec: InboxAnswerSpec;
  links: InboxLink[];
  /**
   * How many Library files the agent attached to the ask or to its responses, each file once
   * (`inboxItemFiles`, `packages/operations/src/inbox-item-files.ts`). Zero when there are none.
   */
  fileCount?: number;
  /**
   * True when the item has more files, or more responses with links, than SAM reads for it
   * (`inbox.itemFilesMax`): `fileCount` is a floor, and older files are not listed.
   */
  filesTruncated?: boolean;
  /** Whether this viewer may answer or archive it. */
  canAct: boolean;
  /** Reply is available on an open item, or a settled permission conversation. Send still checks chat access. */
  canReply?: boolean;
  /** True while a person's reply is awaiting action from the agent. Store status is unchanged. */
  withAgent?: boolean;
  latestReply?: InboxReplyAttribution | null;
  untrustedContent: true;
}

export interface InboxReplyAttribution {
  userId: string;
  name: string | null;
  messageId: string;
  repliedAt: string;
  /** Worst outstanding reply delivery status on the item; null after an explicit agent action. */
  deliveryState?: 'pending' | 'delivered' | 'failed' | null;
}

export interface InboxReplyRequest {
  content: string;
  attachments?: TaskAttachment[];
}

export interface InboxReplyResponse {
  ref: string;
  sessionId: string;
  status: 'queued';
  messageId: string;
  deliveryId: string;
}

/** Canonical chat messages, not copied reply bodies. */
export interface InboxReplyMessage {
  id: string;
  content: string;
  createdAt: number;
  userId: string | null;
  attachments: TaskAttachment[];
}

/**
 * An agent response on an item, with the references it attached (`inbox_write respond` `links`).
 * A file link is shown as a preview card under the response; other kinds as chips.
 */
export interface InboxConversationResponse extends InboxItemCommentThread {
  links: InboxLink[];
}

/**
 * What `inbox_write update` changed, recorded by SAM in the same write as the edit so an update
 * is never silent in the item's conversation. Only what changed is described, never the old text.
 */
export interface InboxItemUpdateNote {
  id: string;
  createdAt: number;
  titleChanged: boolean;
  textChanged: boolean;
  /** Links the update added, with the labels the agent gave them. */
  addedLinks: InboxLink[];
  removedLinkCount: number;
  /** The agent's own short reason, when it gave one. */
  note: string | null;
}

/**
 * One Library file of an item, for "Files in this item". A file attached more than once is
 * listed once, at its newest place.
 */
export interface InboxItemFile {
  /** The file reference (`kind: 'file'`), with the label the agent gave it there. */
  link: InboxLink;
  /**
   * When the agent attached it (ms). Null when it is on the ask and the edit that added it is
   * older than the update notes this read covers.
   */
  addedAt: number | null;
  /** Where it is shown: on the ask, on a response, or in the note of the edit that added it. */
  source:
    { kind: 'ask' } | { kind: 'response'; threadId: string } | { kind: 'update'; noteId: string };
}

/** Kinds of `inbox_conversation_entries` rows (D1, migration 0278). */
export const INBOX_CONVERSATION_ENTRY_KINDS = ['update', 'response_links'] as const;

export interface InboxConversation {
  replies: InboxReplyMessage[];
  responses: InboxConversationResponse[];
  /**
   * Update notes, oldest first: the item's newest on the first read (no cursor), the next older
   * page on a read with `updateCursor`. Other continuation pages carry none.
   */
  updates: InboxItemUpdateNote[];
  /** Pass as updateCursor to read the update notes older than `updates`; null when none are. */
  nextUpdateCursor: string | null;
  /** Pass as replyCursor to the item detail endpoint to scan earlier canonical chat history. */
  nextReplyCursor: string | null;
  /** Pass as responseCursor to read later anchored responses. */
  nextResponseCursor: number | null;
  /** A cursor above is set: replies, responses or update notes remain to be read. */
  hasMore: boolean;
}

export interface InboxListResponse {
  items: InboxItem[];
  nextCursor: string | null;
  /** Rows on this page that could not be read and were left out (logged server side). */
  skipped: number;
}

export interface InboxCountResponse {
  /** Server-relative delay until pending delivery visibility changes; independent of browser clock. */
  nextReplyCheckInMs?: number;
  /** Open items this viewer can act on (the badge). */
  needsYou: number;
  /** Of those, the ones an agent is stopped on. */
  blocking: number;
}

export interface InboxContextMessage {
  id: string;
  role: string;
  content: string;
  createdAt: number;
  truncated: boolean;
  /** `system` marks a user-role prompt SAM injected; anything else was typed by a person. */
  origin?: string | null;
  /**
   * A user message's stored row metadata, as the chat's own message read returns it: what the
   * chat renderer needs to draw the message (a SAM notice, the files sent with it, the inbox
   * item it replies to). Null when the row has none. Never set for another role.
   */
  toolMetadata?: Record<string, unknown> | null;
  /**
   * True when the row has metadata that was too large to return. Nothing then says who sent the
   * message, so it must not be drawn as the reader's own.
   */
  toolMetadataOmitted?: boolean;
}

/** Transcript around the ask. Present only for a reader with access to the source chat. */
export interface InboxItemContext {
  /** Messages before the ask, oldest first. */
  before: InboxContextMessage[];
  /** What the agent did since asking: messages after the ask, oldest first. */
  since: {
    messages: InboxContextMessage[];
    /** Tool runs and other activity after the ask. */
    activityCount: number;
    /** More happened after the ask than this read covers. */
    truncated: boolean;
  };
}

export interface InboxItemResponse {
  item: InboxItem;
  /** Steps, assignee, claim, activity and discussion; set for kind `task` only (slice H1). */
  task?: InboxTaskDetail | null;
  /** Null when not requested or the reader has no access to the source chat. */
  context: InboxItemContext | null;
  /** Null if the person cannot read the source chat. */
  conversation?: InboxConversation | null;
  /**
   * The item's Library files, newest first. First read only (no cursor), for every reader who
   * can see the item: a file is a reference each reader opens with their own Library access.
   */
  files?: InboxItemFile[];
}

/** POST .../inbox/items/:ref/answer. Fields by `answerSpec.type`. */
export interface InboxAnswerRequest {
  answer?: string;
  optionId?: string;
  decline?: true;
  formContent?: Record<string, unknown>;
  decision?: 'approve' | 'deny';
  note?: string;
  /** `actions` items: the fix to run (`retry`, `wake`, `resume`). */
  action?: InboxErrorAction;
  /** Secret value: accepted from the app's own pages only, never logged or returned. */
  secret?: { value: string; replaceExisting?: boolean; expectedExistingVersion?: string };
}

export interface InboxActionResponse {
  ref: string;
  /** What happened, in the store's own words (`answered`, `archived`, `declined`, `denied`, ...). */
  outcome: string;
  /** False when the agent's notice was not queued yet (a sweep retries it). */
  agentNotified: boolean;
}

const REF_ID = '[A-Za-z0-9_-]{1,128}';
const REF_PATTERNS: Record<InboxStore, RegExp> = {
  ask: new RegExp(`^ask:(${REF_ID})$`),
  attention: new RegExp(`^attention:(${REF_ID}):(${REF_ID})$`),
  secret: new RegExp(`^secret:(${REF_ID})$`),
  approval: new RegExp(`^approval:(${REF_ID})$`),
};

export type ParsedInboxRef =
  | { store: 'ask' | 'secret' | 'approval'; id: string }
  | { store: 'attention'; sessionId: string; markerId: string };

/** Parse a ref, or null when it is not one this build issues. */
export function parseInboxRef(ref: string): ParsedInboxRef | null {
  for (const store of INBOX_STORES) {
    const [, first, second] = REF_PATTERNS[store].exec(ref) ?? [];
    if (first === undefined) continue;
    if (store === 'attention') {
      return second === undefined ? null : { store, sessionId: first, markerId: second };
    }
    return { store, id: first };
  }
  return null;
}

export function formatInboxRef(ref: ParsedInboxRef): string {
  return ref.store === 'attention'
    ? `attention:${ref.sessionId}:${ref.markerId}`
    : `${ref.store}:${ref.id}`;
}

// ---------------------------------------------------------------------------------------------
// Agent inbox tools (slice D): `inbox_write` (ask, review, result, update, cancel) and `inbox_read`
// (list, get), thin MCP adapters over `packages/operations/src/inbox-agent-*.ts`.
// ---------------------------------------------------------------------------------------------

/** The MCP tool an agent files and edits items with; the chat card is matched on this name. */
export const INBOX_WRITE_TOOL = 'inbox_write';

/**
 * What an agent may link an item to. Each is checked as this project's when filed and stored as
 * a reference only; the reader resolves it with their own access. `pr` and `preview` are URLs,
 * kept in the link's `id` (`linkTarget` in `apps/web/src/components/inbox/inbox-model.ts`).
 */
export const INBOX_AGENT_LINK_KINDS = [
  'idea',
  'file',
  'policy',
  'knowledge',
  'pr',
  'preview',
  'chat',
] as const;
export type InboxAgentLinkKind = (typeof INBOX_AGENT_LINK_KINDS)[number];
export const INBOX_AGENT_URL_LINK_KINDS: readonly InboxAgentLinkKind[] = ['pr', 'preview'];

/** Free text, or Yes / No. Options are passed as `options` instead. */
export const INBOX_ASK_ANSWER_SHAPES = ['text', 'confirm'] as const;
export type InboxAskAnswerShape = (typeof INBOX_ASK_ANSWER_SHAPES)[number];
export const INBOX_CONFIRM_OPTIONS = ['Yes', 'No'] as const;

/** One open item that looks like the one being filed: same group, or a close title. */
export interface InboxSimilarItem {
  ref: string;
  kind: string;
  title: string;
  /** Filed from the calling chat. */
  fromThisChat: boolean;
  /** Why it matched. */
  match: 'group' | 'title';
}

/** An `asks` row as the filing agent reads it (`inbox_read`). Agent-written text is untrusted. */
export interface InboxAgentItem {
  ref: string;
  kind: string;
  blocking: boolean;
  status: AskStatus;
  title: string;
  why: string | null;
  links: InboxLink[];
  groupKey: string | null;
  sessionId: string | null;
  fromThisChat: boolean;
  createdAt: string;
  expiresAt: string | null;
  resolvedAt: string | null;
  /** The person's typed answer or reply, when there is one. */
  answer: string | null;
  /** Why the filing agent cancelled it. */
  cancelReason: string | null;
  /** Kind `task` only: steps, assignee, claim, activity and discussion (slice H1). */
  task?: InboxTaskDetail;
  /** Source-chat agents can inspect replies that failed delivery or remain outstanding. */
  conversation?: InboxConversation | null;
  withAgent?: boolean;
  /** Outstanding ids among this conversation page's canonical replies. Follow its cursors for more. */
  pendingReplyIds?: string[];
  untrustedContent: true;
}

/** Conversation-only read for source-owned requests outside the asks store. */
export interface InboxAgentReplyItem {
  ref: string;
  kind: string;
  sessionId: string;
  fromThisChat: true;
  untrustedContent: true;
  conversation: InboxConversation | null;
  withAgent: boolean;
  pendingReplyIds: string[];
}
