/**
 * The turns of an inbox item's conversation (`InboxConversationThread`): the agent's turns with
 * the avatar in the gutter, the person's replies and comments on the right.
 */
import type {
  InboxItemUpdateNote,
  InboxLink,
  InboxReplyMessage,
} from '@simple-agent-manager/shared';
import { Bot, MessageSquare, PencilLine } from 'lucide-react';
import type { ReactNode } from 'react';

import { RenderedMarkdown } from '../MarkdownRenderer';
import { SentAttachments } from '../sent-attachments/SentAttachments';
import { replierName, replyDisplayText, updateNoteSummary } from './inbox-conversation-model';
import { formatAge } from './inbox-model';
import { InboxLinks } from './InboxLinks';
import { ASK_CONTROLS_SLOT } from './useAnswerControlsHost';

function AgentAvatar() {
  return (
    <span
      aria-hidden="true"
      className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-[var(--sam-person-auto)] text-[var(--sam-person-ink)] ring-2 ring-[var(--sam-separator)]"
    >
      <Bot size={15} strokeWidth={2.2} />
    </span>
  );
}

/** The mark of a note SAM wrote about the agent's edit: quieter than the agent's own avatar. */
function UpdateMark() {
  return (
    <span
      aria-hidden="true"
      className="sam-well grid h-7 w-7 shrink-0 place-items-center rounded-full text-fg-muted"
    >
      <PencilLine size={14} />
    </span>
  );
}

/**
 * An agent turn: avatar in the gutter, the content, then the place the answer controls sit in
 * while this is the newest agent turn (`useAnswerControlsHost`); empty, it takes no room.
 */
export function AgentTurn({
  children,
  meta,
  testId,
  turnKey,
  mark,
  highlighted = false,
}: {
  children: ReactNode;
  meta?: string;
  testId: string;
  /** Names the turn so the thread can open at it (`openingEntryKey`). */
  turnKey?: string;
  /** Replaces the agent avatar (an update note). */
  mark?: ReactNode;
  /** The reader just jumped here from "Files in this item": marked for a moment. */
  highlighted?: boolean;
}) {
  return (
    <div
      // scroll-mt: a turn brought into view keeps a little air above it, and the "New since your
      // reply" line when that is what comes before it.
      className={`flex min-w-0 scroll-mt-3 items-start gap-2.5 rounded-xl [[data-new-since]+&]:scroll-mt-12 ${
        highlighted ? 'outline-2 outline-offset-4 outline-[var(--sam-count-active)]' : ''
      }`}
      data-testid={testId}
      data-entry-key={turnKey}
      data-ask-turn={turnKey === undefined ? '' : undefined}
      data-jump-highlight={highlighted || undefined}
      // A jump from "Files in this item" moves focus here (`useInboxEntryJump`).
      tabIndex={-1}
    >
      {mark ?? <AgentAvatar />}
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        {children}
        {/* The time belongs to the message, before the buttons it carries. */}
        {meta && <span className="text-xs text-fg-muted">{meta}</span>}
        <div data-controls-slot={turnKey ?? ASK_CONTROLS_SLOT} className="min-w-0 empty:hidden" />
      </div>
    </div>
  );
}

/** "12m ago" for a millisecond timestamp. */
function ago(at: number, now: number): string {
  return `${formatAge(new Date(at).toISOString(), now)} ago`;
}

/** The person's reply: an ordinary message in the agent's chat, shown here on the right. */
export function ReplyTurn({
  projectId,
  sessionId,
  reply,
  turnKey,
  viewerId,
  names,
  now,
}: {
  projectId: string;
  /** The agent's chat, where the reply was sent and its files are kept. */
  sessionId: string | null;
  reply: InboxReplyMessage;
  turnKey: string;
  viewerId: string;
  /** Names the item read knows (the latest replier); a reply message carries only a user id. */
  names: ReadonlyMap<string, string | null>;
  now: number;
}) {
  const text = replyDisplayText(reply);
  const who = replierName({ userId: reply.userId, name: names.get(reply.userId ?? '') }, viewerId);
  return (
    <div
      className="flex min-w-0 flex-col items-end gap-1.5"
      data-testid="inbox-reply"
      data-entry-key={turnKey}
    >
      <span className="sr-only">{who} replied:</span>
      {text && (
        // The person's own markdown, as the chat shows it: the renderer never renders raw HTML
        // and sanitizes links. The line breaks they typed are kept wherever the text sits (a
        // paragraph, a list item, beside an embedded file), and a heading is held to the size
        // of a bubble: the renderer's own are sized for a page.
        <div
          data-testid="inbox-reply-text"
          className="sam-raised max-w-[85%] min-w-0 rounded-2xl rounded-br-md px-3 py-2 text-[15px] break-words text-fg-primary [overflow-wrap:anywhere] [&_[data-testid=rendered-markdown]]:text-[15px] [&_[data-testid=rendered-markdown]>:last-child]:mb-0! [&_[data-testid=rendered-markdown]>:first-child]:mt-0! [&_:is(h1,h2,h3)]:my-1.5! [&_:is(h1,h2,h3)]:text-[16px]!"
        >
          <RenderedMarkdown content={text} inline breaks />
        </div>
      )}
      <div className="max-w-[85%] min-w-0">
        <SentAttachments
          projectId={projectId}
          sessionId={sessionId}
          attachments={reply.attachments}
          label={`Files ${who === 'You' ? 'you' : who} sent with this reply`}
        />
      </div>
      <span className="flex items-center gap-1 text-xs text-fg-muted">
        <MessageSquare size={12} aria-hidden="true" />
        {who === 'You' ? '' : `${who} · `}Sent in the agent’s chat · {ago(reply.createdAt, now)}
      </span>
    </div>
  );
}

/**
 * The agent's response on the item (an anchored comment, or a follow-up in its thread), with the
 * files and links it attached under its text.
 */
export function ResponseTurn({
  projectId,
  turnKey,
  body,
  links,
  at,
  now,
  highlighted,
}: {
  projectId: string;
  turnKey: string;
  body: string;
  links: InboxLink[];
  at: number;
  now: number;
  highlighted?: boolean;
}) {
  return (
    <AgentTurn
      testId="inbox-response"
      turnKey={turnKey}
      highlighted={highlighted}
      meta={`Responded on this item · ${ago(at, now)}`}
    >
      <span className="sr-only">The agent responded:</span>
      {/* Agent-written markdown: the renderer never renders raw HTML and sanitizes links. */}
      <div className="min-w-0 text-[15px] text-fg-secondary">
        <RenderedMarkdown content={body} inline />
      </div>
      <InboxLinks projectId={projectId} links={links} label="Files and links on this response" />
    </AgentTurn>
  );
}

/**
 * The note SAM leaves when the agent edits the item: what changed, the agent's own line if it
 * gave one, and the files and links the edit added. Without it an edit only changes the ask at
 * the top, where a returning reader does not look.
 */
export function UpdateTurn({
  projectId,
  turnKey,
  update,
  at,
  now,
  highlighted,
}: {
  projectId: string;
  turnKey: string;
  update: InboxItemUpdateNote;
  at: number;
  now: number;
  highlighted?: boolean;
}) {
  return (
    <AgentTurn
      testId="inbox-update"
      turnKey={turnKey}
      mark={<UpdateMark />}
      highlighted={highlighted}
    >
      <p className="m-0 pt-1 text-[13px] break-words text-fg-muted [overflow-wrap:anywhere]">
        <span className="font-medium text-fg-secondary">The agent updated this item.</span>{' '}
        {updateNoteSummary(update)} · {ago(at, now)}
      </p>
      {update.note && (
        // The agent's own line, as plain text.
        <p className="m-0 text-sm whitespace-pre-wrap break-words text-fg-secondary [overflow-wrap:anywhere]">
          {update.note}
        </p>
      )}
      <InboxLinks
        projectId={projectId}
        links={update.addedLinks}
        label="Files and links this update added"
      />
    </AgentTurn>
  );
}

/** A person's comment in a response thread (a task discussion): theirs, not the agent's. */
export function CommentTurn({
  body,
  name,
  at,
  now,
}: {
  body: string;
  name: string | null;
  at: number;
  now: number;
}) {
  const who = name ?? 'A teammate';
  return (
    <div
      className="flex min-w-0 flex-col items-end gap-1.5"
      data-testid="inbox-response-person-comment"
    >
      <span className="sr-only">{who} commented:</span>
      <div className="sam-raised max-w-[85%] min-w-0 rounded-2xl rounded-br-md px-3 py-2 text-[15px] text-fg-primary">
        <RenderedMarkdown content={body} inline />
      </div>
      <span className="text-xs text-fg-muted">
        {who} commented on this item · {ago(at, now)}
      </span>
    </div>
  );
}
