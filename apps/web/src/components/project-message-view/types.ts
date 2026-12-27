import type { ConversationItem, ToolCallItem } from '@simple-agent-manager/acp-client';
import { toolMessageRevision } from '@simple-agent-manager/shared';
import { isExpiredTask, type SessionUndeliveredPrompt } from '@simple-agent-manager/shared';

import type { ChatMessageResponse, ChatSessionResponse, SessionStateSnapshot } from '../../lib/api';
import { type JsonRecord, maybeJsonRecord, optionalString } from '../../lib/runtime-validation';
import {
  userMessageAttachments,
  userMessageAttribution,
  userMessageDelivery,
  userMessageInboxReply,
} from './message-attribution';
import {
  samNoticeForMessage,
  systemRowNoticeForMessage,
  withSamNotice,
} from './sam-notice/notice-items';
import { isTypedCardToolName } from './tool-cards/typed-card-tools';

/** Default idle timeout in ms — matches the server-side default (NODE_WARM_TIMEOUT_MS). */
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Delay (ms) before the auto-resume effect calls the resume API.
 * Configurable via VITE_AUTO_RESUME_DELAY_MS environment variable.
 */
const DEFAULT_AUTO_RESUME_DELAY_MS = 2_000;
export const AUTO_RESUME_DELAY_MS = parseInt(
  import.meta.env.VITE_AUTO_RESUME_DELAY_MS || String(DEFAULT_AUTO_RESUME_DELAY_MS),
  10
);

/**
 * Debounce delay (ms) before showing the "Reconnecting..." banner for the DO
 * WebSocket. Brief blips that self-heal within this window are invisible.
 * Configurable via VITE_RECONNECT_BANNER_DELAY_MS environment variable.
 */
const DEFAULT_RECONNECT_BANNER_DELAY_MS = 3_000;
export const RECONNECT_BANNER_DELAY_MS = parseInt(
  import.meta.env.VITE_RECONNECT_BANNER_DELAY_MS || String(DEFAULT_RECONNECT_BANNER_DELAY_MS),
  10
);

/**
 * Slow fallback poll used only while the chat WebSocket is not connected.
 * Configurable via VITE_CHAT_FALLBACK_POLL_MS.
 */
const DEFAULT_CHAT_FALLBACK_POLL_MS = 10_000;
export const CHAT_FALLBACK_POLL_MS = Number.parseInt(
  import.meta.env.VITE_CHAT_FALLBACK_POLL_MS || String(DEFAULT_CHAT_FALLBACK_POLL_MS),
  10
);

/** Milliseconds of silence after last message before returning to idle (fallback heuristic). */
export const IDLE_TIMEOUT_MS = 30_000;

/** Virtual scroll: starting index for prepend-stable pagination */
export const VIRTUAL_START = 100_000;

/** Agent activity state derived from message flow (no ACP connection needed). */
export type AgentActivityState = 'idle' | 'prompting' | 'responding' | 'recovering';

export function isWorkingActivity(
  activity: SessionStateSnapshot['activity'] | AgentActivityState | undefined | null
): activity is 'prompting' | 'recovering' {
  return activity === 'prompting' || activity === 'recovering';
}

/** True for placeholder content that adds no user value. */
function isPlaceholderContent(content: string): boolean {
  const trimmed = content.trim();
  return trimmed === '(tool call)' || trimmed === '(tool update)';
}

function estimateContentSize(content: unknown): number | undefined {
  try {
    return JSON.stringify(content).length;
  } catch {
    return undefined;
  }
}

interface ToolContentPointer {
  messageId: string;
  contentSize?: number;
  hasStoredContent: boolean;
  revision: number;
}

function buildToolContentPointer(msg: ChatMessageResponse, meta: JsonRecord): ToolContentPointer {
  const structuredContent = meta.content;
  const contentSize = typeof meta.contentSize === 'number' ? meta.contentSize : undefined;
  const fallbackHasContent = !isPlaceholderContent(msg.content) && msg.content.trim().length > 0;
  const hasStructuredContent = Array.isArray(structuredContent) && structuredContent.length > 0;
  const estimatedSize = hasStructuredContent
    ? estimateContentSize(structuredContent)
    : fallbackHasContent
      ? msg.content.length
      : undefined;
  return {
    messageId: msg.id,
    revision: toolMessageRevision(msg.toolMetadata),
    contentSize: contentSize ?? estimatedSize,
    hasStoredContent:
      hasStructuredContent || fallbackHasContent || (contentSize !== undefined && contentSize > 0),
  };
}

function applyToolContentPointer(
  toolItem: ToolCallItem,
  pointer: ToolContentPointer,
  force = false
): void {
  if (!force && toolItem.messageId && !pointer.hasStoredContent) {
    return;
  }

  toolItem.messageId = pointer.messageId;
  toolItem.revision = pointer.revision;
  toolItem.contentLoaded = false;
  toolItem.content = [];
  if (pointer.contentSize !== undefined) {
    toolItem.contentSize = pointer.contentSize;
  }
}

/**
 * Recover a stable tool identifier from the ACP title when the metadata omits
 * an explicit `toolName` (e.g. Codex, which passes `<server>/<tool>` as the
 * title and sets no `_meta.claudeCode.toolName`). Delimiter-agnostic: returns
 * the title when it normalizes to a known typed-card tool, or when it follows
 * the legacy `mcp__<server>__<tool>` convention. Returns undefined for plain
 * human titles so they are not mistaken for tool identifiers.
 */
function inferToolNameFromTitle(title: string): string | undefined {
  if (!title) return undefined;
  if (isTypedCardToolName(title)) return title;
  if (title.startsWith('mcp__') && title.split('__').length >= 3) return title;
  return undefined;
}

function parseJsonRecordFromToolContent(content: string): Record<string, unknown> | undefined {
  const trimmed = content.trim();
  if (!trimmed || isPlaceholderContent(trimmed)) return undefined;

  const candidates = [trimmed];
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      return maybeJsonRecord(parsed) ?? undefined;
    } catch {
      // Try the next candidate.
    }
  }

  return undefined;
}

/**
 * Codex result rows can omit rawOutput and keep the tool's JSON result in the message text;
 * recover it for typed-card tools so the card renders from the correlated tool call.
 */
function legacyCardRawOutput(toolName: string | undefined, content: string): unknown {
  if (!isTypedCardToolName(toolName)) return undefined;
  const payload = parseJsonRecordFromToolContent(content);
  return payload ? [{ type: 'text', text: JSON.stringify(payload) }] : undefined;
}

export function formatCountdown(ms: number): string {
  if (ms <= 0) return '0:00';
  const totalSec = Math.ceil(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${sec.toString().padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Session state derivation
// ---------------------------------------------------------------------------

export type SessionState = 'active' | 'idle' | 'sleeping' | 'terminated';

export function deriveSessionState(session: ChatSessionResponse, isWaking = false): SessionState {
  if (isExpiredTask(session.task)) return 'terminated';
  if (session.status === 'stopped') return 'terminated';
  if (session.status === 'sleeping') return 'sleeping';
  // A wake can pass through `failed` before it starts a fresh agent (`attachWakeState`).
  if (session.status === 'failed' && isWaking) return 'sleeping';
  if (session.isIdle || session.agentCompletedAt) return 'idle';
  if (session.status === 'active') return 'active';
  return 'terminated';
}

// ---------------------------------------------------------------------------
// DO message → ConversationItem conversion
// ---------------------------------------------------------------------------

/**
 * Converts DO-persisted ChatMessageResponse[] into ConversationItem[] for unified rendering.
 * `undeliveredList` is the access summary's list of messages whose delivery was cancelled.
 */
export function chatMessagesToConversationItems(
  msgs: ChatMessageResponse[],
  undeliveredList?: readonly SessionUndeliveredPrompt[]
): ConversationItem[] {
  const undelivered = new Map(undeliveredList?.map((entry) => [entry.messageId, entry.reason]));

  // Safety-net deduplication by message ID. Primary dedup now happens at the
  // state level via mergeMessages(). If this catches duplicates, it indicates
  // a gap in state-level dedup that should be investigated.
  const seenIds = new Set<string>();
  let renderDupCount = 0;
  const dedupedMsgs = msgs.filter((msg) => {
    if (seenIds.has(msg.id)) {
      renderDupCount++;
      return false;
    }
    seenIds.add(msg.id);
    return true;
  });
  if (renderDupCount > 0 && !import.meta.env.PROD) {
    console.warn(
      `[chatMessagesToConversationItems] Safety-net caught ${renderDupCount} duplicate(s) — investigate state-level dedup gap`
    );
  }

  const tools = new Map<string, ToolCallItem>();
  const items: ConversationItem[] = [];
  let planIndex: number | undefined;
  for (const msg of dedupedMsgs) {
    switch (msg.role) {
      case 'user':
        items.push(userMessageItem(msg, undelivered.get(msg.id)));
        break;
      case 'assistant':
      case 'thinking':
        appendTextChunk(items, msg);
        break;
      case 'plan': {
        const entries = planEntries(msg.content);
        if (!entries.length) break;
        // Replacements keep the first plan's position and identity.
        planIndex ??= items.length;
        items[planIndex] = {
          kind: 'plan',
          id: items[planIndex]?.id ?? msg.id,
          entries,
          timestamp: msg.createdAt,
        };
        break;
      }
      case 'tool': {
        const item = mergeToolMessage(tools, msg);
        if (item) items.push(item);
        break;
      }
      case 'system': {
        // Keep the full build log preformatted behind a compact notice.
        const item: ConversationItem = {
          kind: 'system_message',
          id: msg.id,
          text: msg.content,
          timestamp: msg.createdAt,
        };
        items.push(withSamNotice(item, systemRowNoticeForMessage(msg)));
        break;
      }
      default:
        items.push({
          kind: 'raw_fallback',
          id: msg.id,
          data: { role: msg.role, content: msg.content, toolMetadata: msg.toolMetadata },
          timestamp: msg.createdAt,
        });
    }
  }
  return items;
}

function userMessageItem(
  msg: ChatMessageResponse,
  reason: SessionUndeliveredPrompt['reason'] | undefined
): ConversationItem {
  const attribution = userMessageAttribution(msg, reason);
  const delivery = userMessageDelivery(msg);
  const inboxReply = userMessageInboxReply(msg);
  const attachments = userMessageAttachments(msg);
  const item: ConversationItem = {
    kind: 'user_message',
    id: msg.id,
    text: msg.content,
    timestamp: msg.createdAt,
    origin: msg.origin === 'system' ? 'system' : 'user',
    ...(attribution ? { attribution } : {}),
    ...(delivery ? { delivery } : {}),
    ...(inboxReply ? { inboxReply } : {}),
    ...(attachments ? { attachments } : {}),
  };
  const notice = samNoticeForMessage(msg);
  return notice ? withSamNotice(item, notice) : item;
}

// Keep these roles aligned with MERGED_MESSAGE_ROLES and mergedRowAliases.
function appendTextChunk(items: ConversationItem[], msg: ChatMessageResponse) {
  const last = items.at(-1);
  const kind = msg.role === 'assistant' ? 'agent_message' : 'thinking';
  if (last?.kind === kind) {
    last.text += msg.content;
    return;
  }
  const chunk = { id: msg.id, text: msg.content, timestamp: msg.createdAt };
  items.push(
    kind === 'agent_message'
      ? { ...chunk, kind, streaming: false }
      : { ...chunk, kind, active: false }
  );
}

function planEntries(content: string): Extract<ConversationItem, { kind: 'plan' }>['entries'] {
  try {
    const parsed = JSON.parse(content);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(({ content, priority, status }) => ({
      content: typeof content === 'string' ? content : '',
      priority: priority === 'high' || priority === 'low' ? priority : 'medium',
      status: status === 'in_progress' || status === 'completed' ? status : 'pending',
    }));
  } catch {
    // Invalid JSON or a null entry invalidates the whole plan.
    return [];
  }
}

function findToolCall(
  tools: Map<string, ToolCallItem>,
  toolCallId: string,
  providerCallId: string
): ToolCallItem | undefined {
  // Canonical IDs can appear mid-call. Only adopt a raw provider key, never
  // a previous incarnation's canonical key.
  if (providerCallId && providerCallId !== toolCallId) {
    const prior = tools.get(providerCallId);
    if (prior?.toolCallId === providerCallId) {
      prior.toolCallId = toolCallId;
      tools.set(toolCallId, prior);
    }
  }
  return toolCallId ? tools.get(toolCallId) : undefined;
}

function readToolUpdate(meta: JsonRecord, content: string, existing?: ToolCallItem) {
  const kind = optionalString(meta, 'kind') ?? 'tool';
  const title = optionalString(meta, 'title') ?? '';
  const toolName = optionalString(meta, 'toolName') || inferToolNameFromTitle(title);
  // Sparse Codex result rows can carry just the ID and the JSON card payload.
  const rawOutput =
    meta.rawOutput ??
    legacyCardRawOutput(toolName, content) ??
    (existing ? legacyCardRawOutput(existing.toolName, content) : undefined);
  const rawStatus = optionalString(meta, 'status');
  const status: ToolCallItem['status'] =
    rawStatus === 'pending' || rawStatus === 'in_progress' || rawStatus === 'failed'
      ? rawStatus
      : 'completed';
  const locations = (meta.locations as Array<{ path?: string; line?: number | null }>) ?? [];
  return {
    kind,
    title,
    toolName,
    rawInput: meta.rawInput,
    rawOutput,
    rawStatus,
    status,
    locations,
  };
}

// Status-only updates must keep the original title, tool identity and card payload.
function applyToolUpdate(existing: ToolCallItem, update: ReturnType<typeof readToolUpdate>) {
  if (update.rawStatus) existing.status = update.status;
  if (update.title) existing.title = update.title;
  if (update.locations.length > 0) existing.locations = update.locations.map(normalizeLocation);
  if (update.kind !== 'tool') existing.toolKind = update.kind;
  if (update.toolName) existing.toolName = update.toolName;
  if (update.rawInput !== undefined) existing.rawInput = update.rawInput;
  if (update.rawOutput !== undefined) existing.rawOutput = update.rawOutput;
}

/** Update a previously emitted call in place, or return a new item for the transcript. */
function mergeToolMessage(
  tools: Map<string, ToolCallItem>,
  msg: ChatMessageResponse
): ToolCallItem | undefined {
  const meta = maybeJsonRecord(msg.toolMetadata) ?? {};
  const providerCallId = optionalString(meta, 'toolCallId') ?? '';
  const toolCallId = optionalString(meta, '_samToolCanonicalId') ?? providerCallId;
  const existing = findToolCall(tools, toolCallId, providerCallId);
  const update = readToolUpdate(meta, msg.content, existing);
  const pointer = buildToolContentPointer(msg, meta);
  if (existing) {
    applyToolUpdate(existing, update);
    applyToolContentPointer(existing, pointer);
    return;
  }
  const { kind, title, status, locations, toolName, rawInput, rawOutput } = update;
  const item: ToolCallItem = {
    kind: 'tool_call',
    id: msg.id,
    toolCallId: toolCallId || msg.id,
    title:
      title ||
      (kind && kind !== 'tool' ? kind.charAt(0).toUpperCase() + kind.slice(1) : 'Tool Call'),
    toolKind: kind !== 'tool' ? kind : undefined,
    status,
    content: [],
    locations: locations.map(normalizeLocation),
    timestamp: msg.createdAt,
    toolName,
    rawInput,
    rawOutput,
  };
  applyToolContentPointer(item, pointer, true);
  if (toolCallId) {
    tools.set(toolCallId, item);
    if (providerCallId && providerCallId !== toolCallId) tools.set(providerCallId, item);
  }
  return item;
}

function normalizeLocation({ path, line }: { path?: string; line?: number | null }) {
  return { path: path ?? '', line: line ?? null };
}
