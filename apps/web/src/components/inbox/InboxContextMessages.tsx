import type { InboxItemContext } from '@simple-agent-manager/shared';
import { ChevronUp } from 'lucide-react';
import { useMemo } from 'react';
import { Link } from 'react-router';

import { projectChatPath } from '../../lib/project-routes';
import { AcpConversationItemView } from '../project-message-view/AcpConversationItemView';
import { type ContextTurn, contextTurns } from './inbox-context-items';

const NOTE_CLASS = 'm-0 text-xs text-fg-muted';

const SPEAKER_LABEL: Record<NonNullable<ContextTurn['speaker']>, string> = {
  agent: 'Agent:',
  person: 'Message to the agent:',
};

function ChatLink({ to }: { to: string }) {
  return (
    <Link
      to={to}
      className="text-accent underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
    >
      Read it in the chat
    </Link>
  );
}

/**
 * The open Context of an inbox item: the chat messages before the ask and what the agent did
 * since, drawn by the chat's own renderer. Loaded on demand (`InboxContextDisclosure`), so an
 * item whose Context stays folded never loads the chat renderer.
 */
export default function InboxContextMessages({
  context,
  projectId,
  sessionId,
  onHide,
}: {
  context: InboxItemContext;
  projectId: string;
  sessionId: string;
  /** Folds the Context again, from its end: an open one can be many screens long. */
  onHide: () => void;
}) {
  const before = useMemo(
    () => contextTurns(context.before, sessionId),
    [context.before, sessionId]
  );
  const since = useMemo(
    () => contextTurns(context.since.messages, sessionId),
    [context.since.messages, sessionId]
  );
  const { activityCount, truncated } = context.since;
  const chatPath = projectChatPath(projectId, sessionId);
  const nothingSince = since.length === 0 && activityCount === 0 && !truncated;
  return (
    <div
      className="flex min-w-0 flex-col gap-1 border-t border-[var(--sam-hairline)] px-3 pt-4 pb-1"
      data-testid="inbox-context-messages"
    >
      {before.map((turn) => (
        <Turn key={turn.key} turn={turn} projectId={projectId} chatPath={chatPath} />
      ))}
      <h3 className="m-0 mb-2 text-xs font-medium tracking-wide text-fg-muted uppercase">
        Since it asked
      </h3>
      {nothingSince && <p className="m-0 text-sm text-fg-muted">Nothing yet.</p>}
      {since.map((turn) => (
        <Turn key={turn.key} turn={turn} projectId={projectId} chatPath={chatPath} />
      ))}
      {activityCount > 0 && (
        <p className={NOTE_CLASS} data-testid="inbox-context-tool-runs">
          {truncated ? 'At least ' : ''}
          {activityCount} tool run{activityCount === 1 ? '' : 's'}
        </p>
      )}
      {truncated && (
        <p className={NOTE_CLASS} data-testid="inbox-context-more">
          More happened since it asked. <ChatLink to={chatPath} />
        </p>
      )}
      <button
        type="button"
        onClick={onHide}
        className="mt-1 flex min-h-11 cursor-pointer items-center gap-1.5 self-start rounded-md border-0 bg-transparent px-0 text-sm font-medium text-fg-muted hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
      >
        <ChevronUp size={15} aria-hidden="true" />
        Hide context
      </button>
    </div>
  );
}

function Turn({
  turn,
  projectId,
  chatPath,
}: {
  turn: ContextTurn;
  projectId: string;
  chatPath: string;
}) {
  if (!turn.item) {
    // Never drawn as a bubble: without what the chat stored beside it, who sent it is unknown.
    return (
      <p className={`${NOTE_CLASS} mb-4`} data-testid="inbox-context-turn" data-kind="not-shown">
        This message can&rsquo;t be shown here. <ChatLink to={chatPath} />
      </p>
    );
  }
  return (
    <div className="min-w-0" data-testid="inbox-context-turn" data-kind={turn.item.kind}>
      {turn.speaker && <span className="sr-only">{SPEAKER_LABEL[turn.speaker]}</span>}
      {/* Context is for reading back: a message's own actions, and read-aloud, are in the chat. */}
      <AcpConversationItemView
        item={turn.item}
        projectId={projectId}
        serverTextToSpeech={false}
        messageActions={false}
        images="link"
      />
      {turn.truncated && (
        <p className={`${NOTE_CLASS} -mt-2 mb-4`} data-testid="inbox-context-cut">
          Only part of this message is shown. <ChatLink to={chatPath} />
        </p>
      )}
    </div>
  );
}
