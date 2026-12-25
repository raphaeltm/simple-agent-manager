import type { SlashCommand } from '../types';
import type { AcpMessage } from './useAcpSession';

export interface UserMessage {
  kind: 'user_message';
  id: string;
  text: string;
  timestamp: number;
  /**
   * "system" for SAM-injected content (e.g. the get_instructions reminder) that
   * the UI collapses behind a disclosure; "user"/undefined for normal messages.
   * Populated by both persisted RPC messages and the vm-agent SAM-owned live
   * broadcast envelope. ACP _meta remains intentionally unused because the SDK strips it.
   */
  origin?: 'user' | 'system';
  /**
   * Who actually sent a user-role message when it was not the session owner typing it:
   * a teammate with shared access, or a comment someone sent to the agent. Absent for the
   * owner's own messages.
   */
  attribution?: UserMessageAttribution;
  /** Present when the sender asked to steer the agent's running turn. */
  delivery?: UserMessageDelivery;
  /** Present when the message is a reply to an inbox item, sent from the inbox. */
  inboxReply?: UserMessageInboxReply;
  /** Present when the person sent files with the message. */
  attachments?: UserMessageAttachments;
}

/** The files sent with a user message, and the chat they are kept under. */
export interface UserMessageAttachments {
  sessionId: string;
  files: UserMessageAttachment[];
}

export interface UserMessageAttachment {
  uploadId: string;
  filename: string;
  /** Bytes. */
  size: number;
  contentType: string;
}

/** The inbox item a user message replies to. `title` is the item's title when the reply was sent. */
export interface UserMessageInboxReply {
  ref: string;
  title: string | null;
}

/**
 * What became of a message sent with "Steer now". `steered` means the agent's runtime
 * accepted it into the running turn, not that the model has acted on it yet.
 */
export interface UserMessageDelivery {
  status: 'steering' | 'steered' | 'queued_instead' | 'unconfirmed' | 'not_delivered';
  /** For `queued_instead`: why it waits for the next turn instead. */
  reason?: 'turn_finished' | 'agent_asleep' | 'not_supported' | 'other';
}

export interface UserMessageAttribution {
  kind: 'shared_access' | 'comment';
  /** The person who sent it to the agent. */
  senderName: string | null;
  /** For `comment`: who wrote the comment. */
  commentAuthorName?: string | null;
  /** For `shared_access`: the sender scheduled it earlier rather than typing it now. */
  scheduled?: boolean;
  /**
   * The prompt was cancelled before reaching the agent because the sender's shared access
   * ended: revoked (or they left), or its chosen time ran out.
   */
  notDelivered?: 'access_removed' | 'access_expired';
}

export interface AgentMessage {
  kind: 'agent_message';
  id: string;
  text: string;
  streaming: boolean;
  timestamp: number;
}

export interface ThinkingItem {
  kind: 'thinking';
  id: string;
  text: string;
  active: boolean;
  timestamp: number;
}

export interface ToolCallItem {
  kind: 'tool_call';
  id: string;
  toolCallId: string;
  title: string;
  toolKind?: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  content: ToolCallContentItem[];
  locations: Array<{ path: string; line?: number | null }>;
  timestamp: number;
  /**
   * Stable machine-readable tool identifier (e.g. "mcp__sam-mcp__upload_to_library"
   * or "Read"), sourced from ACP _meta. Used by typed tool-call cards to match on
   * a durable discriminator instead of the mutable human-readable title.
   */
  toolName?: string;
  /** Raw tool input parameters (card-critical fields; survives compact mode). */
  rawInput?: unknown;
  /** Raw tool output/result (card-critical fields; survives compact mode). */
  rawOutput?: unknown;
  /** Byte size of stripped content (present when loaded in compact mode). */
  contentSize?: number;
  /** Whether content has been lazy-loaded (false = needs fetch on expand). */
  contentLoaded?: boolean;
  /** Durable snapshot revision; invalidates cached and in-flight lazy output. */
  revision?: number;
  /** Message ID for lazy-loading content via the tool-content endpoint. */
  messageId?: string;
}

export interface ToolCallContentItem {
  type: 'content' | 'diff' | 'terminal';
  text?: string;
  data?: unknown;
}

export interface PlanItem {
  kind: 'plan';
  id: string;
  entries: Array<{
    content: string;
    priority: 'high' | 'medium' | 'low';
    status: 'pending' | 'in_progress' | 'completed';
  }>;
  timestamp: number;
}

export interface SystemMessage {
  kind: 'system_message';
  id: string;
  text: string;
  timestamp: number;
}

export interface AgentCrashReportItem {
  kind: 'agent_crash_report';
  id: string;
  agentType: string;
  recovered: boolean;
  message: string;
  attribution: string;
  stderr?: string;
  stderrTruncated: boolean;
  suggestion: string;
  recoveryError?: string;
  timestamp: number;
}

export interface RawFallback {
  kind: 'raw_fallback';
  id: string;
  data: unknown;
  timestamp: number;
}

export type ConversationItem =
  | UserMessage
  | AgentMessage
  | SystemMessage
  | AgentCrashReportItem
  | ThinkingItem
  | ToolCallItem
  | PlanItem
  | RawFallback;

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface AcpMessagesHandle {
  items: ConversationItem[];
  usage: TokenUsage;
  availableCommands: SlashCommand[];
  processMessage: (msg: AcpMessage) => void;
  addUserMessage: (text: string) => void;
  clear: () => void;
  /**
   * Synchronously clear all items, finalize any streaming state, and reset
   * usage. Called by the session hook BEFORE replay messages arrive so replay
   * messages cannot append to stale state.
   */
  prepareForReplay: () => void;
}
