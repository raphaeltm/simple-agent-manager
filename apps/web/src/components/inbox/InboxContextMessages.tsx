import type { InboxItemContext } from '@simple-agent-manager/shared';
import { useMemo } from 'react';
import { Link } from 'react-router';

import { projectChatPath } from '../../lib/project-routes';
import { AcpConversationItemView } from '../project-message-view/AcpConversationItemView';
import { type ContextTurn, contextTurns } from './inbox-context-items';

/**
 * The open Context of an inbox item: the chat messages before the ask and what the agent did
 * since, drawn by the chat's own renderer. Loaded on demand (`InboxContextDisclosure`), so an
 * item whose Context stays folded never loads the chat renderer.
 */
export default function InboxContextMessages({
  context,
  projectId,
  sessionId,
}: {
  context: InboxItemContext;
  projectId: string;
  sessionId: string;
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
  return (
    <div
      className="flex min-w-0 flex-col gap-1 border-t border-[var(--sam-hairline)] px-3 pt-4 pb-3"
      data-testid="inbox-context-messages"
    >
      {before.map((turn) => (
        <Turn key={turn.key} turn={turn} projectId={projectId} chatPath={chatPath} />
      ))}
      <p className="m-0 mb-2 text-xs font-medium tracking-wide text-fg-muted uppercase">
        Since it asked
      </p>
      {since.length === 0 && activityCount === 0 ? (
        <p className="m-0 text-sm text-fg-muted">Nothing yet.</p>
      ) : (
        <>
          {since.map((turn) => (
            <Turn key={turn.key} turn={turn} projectId={projectId} chatPath={chatPath} />
          ))}
          {activityCount > 0 && (
            <p className="m-0 text-xs text-fg-muted" data-testid="inbox-context-tool-runs">
              {activityCount} tool run{activityCount === 1 ? '' : 's'}
              {truncated ? ' and more' : ''}
            </p>
          )}
        </>
      )}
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
  return (
    <div className="min-w-0" data-testid="inbox-context-turn" data-kind={turn.item.kind}>
      {/* No server read-aloud here: Context is for reading back, the chat is where it plays. */}
      <AcpConversationItemView item={turn.item} projectId={projectId} serverTextToSpeech={false} />
      {turn.truncated && (
        <p className="-mt-2 mb-4 text-xs text-fg-muted" data-testid="inbox-context-cut">
          Only the start of this message is shown.{' '}
          <Link
            to={chatPath}
            className="text-accent hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
          >
            Read it in the chat
          </Link>
        </p>
      )}
    </div>
  );
}
