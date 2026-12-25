import type {
  ToolCallContentItem,
  UserMessage,
  UserMessageAttribution,
  UserMessageDelivery,
  UserMessageInboxReply,
} from '@simple-agent-manager/acp-client';
import {
  AgentCrashReportView,
  MessageBubble as AcpMessageBubble,
  PlanView,
  RawFallbackView,
  ThinkingBlock as AcpThinkingBlock,
} from '@simple-agent-manager/acp-client';
import { Inbox } from 'lucide-react';
import { memo, useCallback } from 'react';
import { Link } from 'react-router';

import { useGlobalAudio } from '../../contexts/GlobalAudioContext';
import { getTtsApiUrl } from '../../lib/api';
import { projectInboxItemPath } from '../../lib/project-routes';
import { withoutAttachedFilesList } from '../sent-attachments/attached-files-text';
import { SentAttachments } from '../sent-attachments/SentAttachments';
import { noticeOf, systemRowNotice } from './sam-notice/notice-items';
import { NoticeRow } from './sam-notice/NoticeRow';
import type { DisplayItem } from './tool-call-groups';
import { matchToolCard } from './tool-cards';
import { AbsorbedConversationItemView, ToolCallGroupCard } from './ToolCallGroupCard';
import { UserMessageDeliveryChip } from './UserMessageDeliveryChip';

/** Lazily computed TTS API URL — avoids module-scope errors in test environments. */
let _cachedTtsApiUrl: string | undefined;
function getTtsUrl(): string {
  if (!_cachedTtsApiUrl) _cachedTtsApiUrl = getTtsApiUrl();
  return _cachedTtsApiUrl;
}

/**
 * Above a user-role bubble the session owner did not type: who sent it to the agent, and
 * whether it was cancelled before delivery because the sender's shared access ended.
 */
function UserMessageAttributionLine({ attribution }: { attribution: UserMessageAttribution }) {
  const sender = attribution.senderName ?? 'A teammate';
  const label =
    attribution.kind === 'comment'
      ? attribution.commentAuthorName && attribution.commentAuthorName !== attribution.senderName
        ? `${sender} sent ${attribution.commentAuthorName}'s comment to the agent`
        : `${sender} sent a comment to the agent`
      : `${sender} · shared access${attribution.scheduled ? ' · scheduled' : ''}`;
  return (
    <div
      className="mb-1 flex flex-wrap items-center justify-end gap-x-2 gap-y-0.5 text-xs text-fg-muted"
      data-testid="user-message-attribution"
    >
      <span className="min-w-0 break-words text-right">{label}</span>
      {attribution.notDelivered && (
        <span className="rounded border border-warning/30 bg-warning-tint px-1.5 py-0.5 text-warning-fg">
          {attribution.notDelivered === 'access_expired'
            ? 'Not delivered — access expired'
            : 'Not delivered — access was removed'}
        </span>
      )}
    </div>
  );
}

/**
 * A person's message: their text, then the files they sent with it as cards. The list of
 * workspace paths the agent's copy ends in is not shown when the cards are.
 */
function UserMessageBody({
  item,
  projectId,
  animated,
  actions,
  images,
}: {
  item: UserMessage;
  projectId?: string;
  animated?: boolean;
  actions: boolean;
  images: 'inline' | 'link';
}) {
  const sent = projectId ? item.attachments : undefined;
  const text = withoutAttachedFilesList(item.text, sent?.files).trimEnd();
  return (
    <>
      {/* The timestamp is what turns on the bubble's Info + Copy actions. */}
      {text && (
        <AcpMessageBubble
          text={text}
          role="user"
          animated={animated}
          timestamp={actions ? item.timestamp : undefined}
          bubbleClassName="glass-msg-user"
          images={images}
        />
      )}
      {sent && projectId && (
        // Pulled up under the bubble's own bottom margin: the files belong to the message.
        <div className={`mb-4 flex min-w-0 justify-end ${text ? '-mt-2' : ''}`}>
          <SentAttachments
            projectId={projectId}
            sessionId={sent.sessionId}
            attachments={sent.files}
          />
        </div>
      )}
    </>
  );
}

/**
 * Above a user message sent as a reply from the inbox: which item it is about. Opens the item in
 * the project inbox. The title is the agent's own text from when the reply was sent.
 */
function InboxReplyChip({
  inboxReply,
  projectId,
}: {
  inboxReply: UserMessageInboxReply;
  projectId?: string;
}) {
  const label = `Re: ${inboxReply.title ?? 'an inbox item'}`;
  const chip =
    'sam-raised flex min-h-11 max-w-[85%] min-w-0 items-center gap-1.5 rounded-full px-3 text-xs text-fg-secondary no-underline sm:min-h-9';
  const content = (
    <>
      <Inbox size={13} aria-hidden="true" className="shrink-0 text-fg-muted" />
      <span className="min-w-0 truncate">{label}</span>
    </>
  );
  return (
    <div className="mb-1 flex justify-end" data-testid="inbox-reply-chip">
      {projectId ? (
        <Link
          to={projectInboxItemPath(projectId, inboxReply.ref)}
          className={`${chip} hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring`}
          title={label}
          aria-label={`Open the inbox item: ${inboxReply.title ?? 'an inbox item'}`}
        >
          {content}
        </Link>
      ) : (
        <span className={chip} title={label}>
          {content}
        </span>
      )}
    </div>
  );
}

/** Renders a SAM-injected (origin="system") user message collapsed behind a
 *  native <details> disclosure with a chevron, so injected instructions (e.g. the
 *  get_instructions reminder) don't clutter the chat. Right-aligned to match the
 *  user-message column. Expandable to reveal the exact injected text. */
export function CollapsedInjectedMessage({ text }: { text: string }) {
  return (
    <div className="flex justify-end mb-4">
      <details className="sam-injected-message group max-w-[92%] sm:max-w-[80%] min-w-0 rounded-lg border border-border-default overflow-hidden">
        <summary
          className="cursor-pointer select-none list-none min-h-11 px-3 py-2 text-xs flex items-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring"
          style={{ color: 'var(--sam-color-fg-muted)' }}
        >
          <span
            aria-hidden="true"
            className="sam-injected-chevron transition-transform group-open:rotate-90"
          >
            ▸
          </span>
          <span>Show system context</span>
        </summary>
        <pre
          className="text-xs whitespace-pre-wrap break-words m-0 px-3 py-2 font-mono leading-relaxed border-t border-border-default"
          style={{ color: 'var(--sam-color-fg-muted)' }}
        >
          {text}
        </pre>
      </details>
    </div>
  );
}

interface AcpConversationItemViewProps {
  item: DisplayItem;
  onFileClick?: (path: string, line?: number | null) => void;
  onLoadToolContent?: (messageId: string) => Promise<ToolCallContentItem[]>;
  /** When true, agent_message text is animated with per-character fade. */
  animateText?: boolean;
  /** When true, user_message text is animated with per-character fade. */
  animateUserMessage?: boolean;
  /** Project context — enables typed tool-call cards (e.g. DocumentCard previews). */
  projectId?: string;
  /**
   * Controlled expansion for a `tool_call_group` row. Omitted (undefined) leaves
   * the card uncontrolled, which is what the workspace chat surface uses.
   */
  groupExpanded?: boolean;
  /** Stable toggle for the controlled group card. */
  onToggleGroup?: (groupId: string) => void;
  /** True when this group is the tail row and the agent is mid-turn. */
  groupLive?: boolean;
  /**
   * Whether server read-aloud (text-to-speech) exists on this installation. Read once by the
   * list that owns the rows (`usePlatformCapabilities`) and passed down as a primitive, so a
   * long conversation is one query observer, and rows re-render only if the answer changes.
   * Without it the bubble falls back to the browser's own speech synthesis.
   */
  serverTextToSpeech: boolean;
  /**
   * False leaves out a message's own actions (details, copy, read aloud), for a surface that
   * shows messages to be read back rather than worked with: an inbox item's Context.
   */
  messageActions?: boolean;
  /**
   * `link` leaves a picture a message names by address as a link and never requests it, for a
   * surface that loads nothing from another site just by being read: an inbox item's Context.
   * Files sent with a message are unaffected: they are read from this installation.
   */
  images?: 'inline' | 'link';
}

const NOTICE_DELIVERY_PROBLEMS: ReadonlySet<UserMessageDelivery['status']> = new Set([
  'unconfirmed',
  'not_delivered',
]);

/** Renders a single ACP ConversationItem using the shared acp-client components.
 *  When `animateText` is true for agent_message items, MessageBubble renders with
 *  per-character fade-in animation via TypewriterText. */

function AcpConversationItemViewImpl({
  item,
  onFileClick,
  onLoadToolContent,
  animateText,
  animateUserMessage,
  projectId,
  groupExpanded,
  onToggleGroup,
  groupLive,
  serverTextToSpeech,
  messageActions = true,
  images = 'inline',
}: AcpConversationItemViewProps) {
  // Depend on `startPlayback` (a stable useCallback) rather than the whole
  // GlobalAudio context value — that value is memoized but re-created as
  // playback state ticks, which would re-break MessageBubble's React.memo for
  // every bubble whenever audio is playing.
  //
  // Known caveat: `startPlayback` transitively depends on `playbackRate`
  // (GlobalAudioContext `createAudioElement`), so changing the playback rate
  // invalidates this callback for every mounted bubble once. That is a rare,
  // explicitly user-initiated action and is not on the streaming hot path.
  const { startPlayback } = useGlobalAudio();

  const isAgentMessage = item.kind === 'agent_message';
  const audioId = isAgentMessage ? item.id : '';
  const audioText = isAgentMessage ? item.text : '';

  // Memoized so MessageBubble's React.memo actually holds. An inline closure
  // here gave every visible bubble a fresh `onPlayAudio` on every render, so a
  // single streaming text_delta re-ran react-markdown + remark-gfm across the
  // whole viewport. `audioText` only changes for the bubble that is currently
  // streaming — and that bubble re-renders on its own changed `text` prop
  // regardless — so settled bubbles keep a stable identity.
  const playAudio = useCallback(() => {
    const ttsApiUrl = getTtsUrl();
    if (!ttsApiUrl || !audioId) return;
    startPlayback({
      text: audioText,
      ttsApiUrl,
      ttsStorageId: audioId,
      label: 'Chat message',
      sourceText: audioText.slice(0, 200),
    });
  }, [startPlayback, audioId, audioText]);

  const handlePlayAudio = isAgentMessage && serverTextToSpeech ? playAudio : undefined;

  switch (item.kind) {
    case 'user_message': {
      const notice = noticeOf(item);
      if (notice) {
        // A notice stays one quiet line when delivery went fine; the chip appears only when the
        // agent may not have received it.
        return (
          <>
            <NoticeRow
              notice={notice}
              rawText={item.text}
              rawLabel="Show what the agent saw"
              timestamp={item.timestamp}
              projectId={projectId}
            />
            {item.delivery && NOTICE_DELIVERY_PROBLEMS.has(item.delivery.status) && (
              <UserMessageDeliveryChip delivery={item.delivery} />
            )}
          </>
        );
      }
      if (item.origin === 'system') {
        return <CollapsedInjectedMessage text={item.text} />;
      }
      return (
        <>
          {item.inboxReply && <InboxReplyChip inboxReply={item.inboxReply} projectId={projectId} />}
          {item.attribution && <UserMessageAttributionLine attribution={item.attribution} />}
          <UserMessageBody
            item={item}
            projectId={projectId}
            animated={animateUserMessage}
            actions={messageActions}
            images={images}
          />
          {item.delivery && <UserMessageDeliveryChip delivery={item.delivery} />}
        </>
      );
    }
    case 'agent_message':
      return (
        <AcpMessageBubble
          text={item.text}
          role="agent"
          streaming={item.streaming}
          animated={animateText}
          // The timestamp is what turns on the bubble's actions.
          timestamp={messageActions ? item.timestamp : undefined}
          ttsApiUrl={serverTextToSpeech ? getTtsUrl() : undefined}
          ttsStorageId={item.id}
          onPlayAudio={handlePlayAudio}
          onFileClick={onFileClick}
          layout="flush"
          bubbleClassName="glass-msg-agent"
          images={images}
        />
      );
    case 'thinking':
      return <AcpThinkingBlock text={item.text} active={item.active} />;
    case 'tool_call_group':
      return (
        <ToolCallGroupCard
          group={item}
          live={groupLive}
          expanded={groupExpanded}
          onToggle={onToggleGroup}
          onFileClick={onFileClick}
          onLoadToolContent={onLoadToolContent}
        />
      );
    case 'tool_call': {
      // Typed tool-call cards (e.g. DocumentCard) render in place of the generic
      // card when the tool matches the registry; unknown tools fall back. Only
      // TYPED cards reach this branch on the grouped surfaces — generic calls are
      // absorbed into a `tool_call_group` — but the fallback stays for callers
      // that render ungrouped items.
      const TypedCard = matchToolCard(item);
      if (TypedCard) {
        return <TypedCard item={item} projectId={projectId} />;
      }
      return (
        <AbsorbedConversationItemView
          item={item}
          onFileClick={onFileClick}
          onLoadToolContent={onLoadToolContent}
        />
      );
    }
    case 'plan':
      return <PlanView plan={item} />;
    case 'system_message': {
      // The mapper gives every system row a notice; the fallback covers items built elsewhere.
      const notice = noticeOf(item) ?? systemRowNotice(item.text);
      return (
        <NoticeRow
          notice={notice}
          rawText={item.text}
          rawLabel="Show full message"
          timestamp={item.timestamp}
          projectId={projectId}
        />
      );
    }
    case 'agent_crash_report':
      return <AgentCrashReportView item={item} />;
    case 'raw_fallback':
      return <RawFallbackView item={item} />;
    default:
      return null;
  }
}

/**
 * Memoized so a re-render of the virtualized list does not re-run this wrapper
 * (and its `switch`, and `useGlobalAudio`) for every row inside the scroll
 * window. The boundary previously started one level lower, at `MessageBubble`,
 * so this wrapper re-ran for every windowed row and `MessageBubble` bailed out
 * only after the audio-context subscription and item-union walk had happened.
 *
 * SCOPE OF THE WIN — this helps re-renders NOT driven by message data:
 * `floatingHeaderHeight` changes, opening the plan modal or timeline drawer,
 * highlight state. There `conversationItems` is unchanged, `item` keeps its
 * identity, and rows bail out correctly.
 *
 * It does NOT hold during streaming. `chatMessagesToConversationItems`
 * (`types.ts`) rebuilds every item object on every call, and `lc.messages` gets
 * a new array on each incoming token, so every visible row's `item` prop changes
 * identity per token and the comparison fails for all of them. Making the
 * conversion identity-preserving for untouched items would fix that; it is a
 * larger change than this one and is tracked separately. The per-token remount
 * problem on this surface is addressed by the stable `components`/`itemContent`
 * in `index.tsx`, not by this memo.
 *
 * The other props are stable at the call site: `projectId` is a string,
 * `onFileClick`/`onLoadToolContent` are `useCallback`s, and the two animate
 * flags are booleans.
 */
export const AcpConversationItemView = memo(AcpConversationItemViewImpl);
