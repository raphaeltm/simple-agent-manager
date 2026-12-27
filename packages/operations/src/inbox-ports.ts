import type { InboxItemContext, InboxLink } from '@simple-agent-manager/shared';

import type { InboxConversationPage } from './inbox-conversation-entries';
import type { ArchiveCheckinHold } from './ports';

/** A question or permission held as a ProjectData attention marker, with the reader's access. */
export interface InboxAttentionMarker {
  id: string;
  sessionId: string;
  taskId: string | null;
  source: string | null;
  reason: string | null;
  options: string[];
  category: string | null;
  interactionId: string | null;
  interactionKind: string | null;
  createdAt: number;
  expiresAt: number | null;
  resolvedAt: number | null;
  /** Archived from the inbox while still pending in its chat (ACP interactions). */
  inboxArchivedAt: number | null;
  topic: string | null;
  /** The reader may read the chat (owner or an active grantee). */
  canRead: boolean;
  /** The reader may answer for the agent in the chat. */
  canWrite: boolean;
}

/** An `asks` row as the notice path needs it (`packages/worker-core/src/schema.ts:asks`). */
export interface InboxAskNoticeRow {
  id: string;
  projectId: string;
  kind: string;
  title: string;
  status: string;
  answerJson: string | null;
  sourceSessionId: string | null;
  sourceTaskId: string | null;
  /** The asking agent's workspace (questions); the expiry outcome stops its task run. */
  sourceWorkspaceId: string | null;
  /** Epoch ms the ask was filed. */
  createdAt: number | null;
  resolvedByUserId: string | null;
  assigneeUserId: string | null;
}

/** What closed an ask the agent is told about. An archive tells the agent nothing (2026-11-17). */
export type InboxAskNoticeOutcome = 'answered' | 'done' | 'expired';

/**
 * The inbox's reach into other areas (`apps/api/src/services/inbox/`). Every answer and archive
 * goes through the path that store already answers through; none is re-implemented here.
 */
export interface OperationInboxPort {
  /** Project roles that hold a capability (the role table lives in the worker). */
  rolesWithCapability(capability: 'task:write' | 'secret:read' | 'secret:write'): readonly string[];
  /** One marker with the reader's access, or null when it does not exist in that chat. */
  attentionMarker(
    projectId: string,
    sessionId: string,
    markerId: string,
    userId: string
  ): Promise<InboxAttentionMarker | null>;
  /** Transcript around an ask; null when the reader cannot read the chat. */
  context(input: {
    projectId: string;
    sessionId: string;
    askedAt: number;
    userId: string;
    /** When given, read only the canonical replies carrying this ref and item comments. */
    inboxRef?: string;
    replyCursor?: string;
    responseCursor?: number;
    /** Names the update-note stream only (D1); the port reads no chat stream for it. */
    updateCursor?: string;
    includeContext?: boolean;
    /** Also read each context message's stored row metadata. Only the SAM app's read asks. */
    rowMetadata?: boolean;
  }): Promise<(InboxItemContext & { conversation?: InboxConversationPage }) | null>;
  /**
   * Resolve a question with reason `archived`; the agent is not told, and SAM's check-ins stay
   * off the chat until `hold.holdCheckinsUntil` or until the person writes in it.
   */
  archiveAttention(
    userId: string,
    projectId: string,
    sessionId: string,
    markerId: string,
    hold: ArchiveCheckinHold
  ): Promise<{ agentNotified: boolean }>;
  /**
   * Remove a pending ACP interaction (permission, form, link) from the inbox. Nothing is
   * answered: the agent is not told, and the interaction stays answerable in its chat.
   */
  archiveInteraction(
    userId: string,
    projectId: string,
    sessionId: string,
    markerId: string
  ): Promise<void>;
  fulfilSecret(
    userId: string,
    projectId: string,
    requestId: string,
    secret: { value: string; replaceExisting: boolean; expectedExistingVersion: string | null }
  ): Promise<{ agentNotified: boolean }>;
  declineSecret(
    userId: string,
    projectId: string,
    requestId: string
  ): Promise<{ agentNotified: boolean }>;
  /** Close a pending secret request as declined without telling the agent. */
  archiveSecret(userId: string, projectId: string, requestId: string): Promise<void>;
  decideApproval(
    userId: string,
    approvalId: string,
    decision: 'approve' | 'deny',
    note: string | null
  ): Promise<{ outcome: string; agentNotified: boolean }>;
  /** Deny an Operations approval without telling the agent. */
  archiveApproval(userId: string, approvalId: string): Promise<{ outcome: string }>;
  /** Authorizes waking the agent in a chat for this actor (`authorizeAgentWake`); throws when refused. */
  authorizeAnswerWake(projectId: string, sessionId: string, userId: string): Promise<void>;
  /**
   * Queues the filing agent's notice that an ask closed; true when queued. Never throws. The
   * caller records `notified_at`; a sweep retries a notice that was not queued.
   */
  notifyAsk(row: InboxAskNoticeRow, outcome: InboxAskNoticeOutcome): Promise<boolean>;
  /**
   * A system error item's Retry: the existing task retry (`retrySubtask`), with the person's
   * authority. Throws an `OperationError` when it is refused.
   */
  retryTask(userId: string, projectId: string, taskId: string): Promise<{ newTaskId: string }>;
  /**
   * A system error item's Wake: the existing chat wake (`authorizeAgentWake`, then
   * `ensureSessionRecovery`). Throws an `OperationError` when it is refused.
   */
  wakeChat(userId: string, projectId: string, sessionId: string): Promise<void>;
  /**
   * A system error item's Resume: a paused automation back to active, the same status change
   * the trigger PATCH route makes (`triggerStatusUpdates`, resetting the failure window). Needs
   * `task:write`; throws an `OperationError` when it is refused or the trigger is not paused.
   */
  resumeTrigger(userId: string, projectId: string, triggerId: string): Promise<void>;
  /**
   * An agent filed an ask (`fileAgentAsk`): a blocking question pauses its chat live and pushes
   * to the person, as `request_human_input` always did; other items reach the person's inbox.
   * Never throws; false when no notification was scheduled.
   */
  announceAsk(input: InboxAskAnnouncement): Promise<{ notificationScheduled: boolean }>;
  /** The agent cancelled a blocking question: its chat stops showing it as paused. Never throws. */
  withdrawQuestion(input: { projectId: string; sessionId: string; askId: string }): Promise<void>;
  /**
   * The person archived a question: open chat views stop showing it, and SAM's check-ins stay off
   * the chat until `holdCheckinsUntil` or until the person writes in it. Tells the agent nothing.
   * Never throws.
   */
  questionArchived(
    input: { projectId: string; sessionId: string; askId: string } & ArchiveCheckinHold
  ): Promise<void>;
  /**
   * An agent changed what these people's inboxes show (replied to, edited, cancelled or resolved
   * an item) without sending a notification: their open inbox views refetch. Never throws.
   */
  signalInboxChanged(projectId: string, userIds: readonly string[]): Promise<void>;
  /**
   * Whether each link names a thing of this project, in input order: null when it does, else
   * a short reason the agent can act on. Read with the platform's access; nothing is copied.
   */
  checkLinkTargets(projectId: string, links: readonly InboxLink[]): Promise<Array<string | null>>;
}

/** What `announceAsk` needs about an ask an agent just filed. */
export interface InboxAskAnnouncement {
  projectId: string;
  sessionId: string;
  taskId: string;
  askId: string;
  kind: 'question' | 'review' | 'result';
  blocking: boolean;
  title: string;
  /** The agent's full text: the question, the reason for a review, or a result's details. */
  body: string;
  options: string[];
  category: string | null;
  createdAt: number;
  expiresAt: number | null;
  /** The person the agent works for (the assignee). */
  userId: string;
}
