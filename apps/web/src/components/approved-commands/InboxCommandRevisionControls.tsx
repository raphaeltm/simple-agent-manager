/**
 * The inbox answer for a command revision review. The item only names a revision (its
 * server-created `command_revision` link); what is shown and decided comes from the chat's own
 * approved-commands view, and only when that view says this exact revision is still pending.
 *
 * The generic "Looks good" acknowledgement is never offered here: acknowledging a review does
 * not approve commands, so offering it would invite a person to think they had.
 */
import type { ApprovedCommandsAction, InboxItem } from '@simple-agent-manager/shared';
import { Button } from '@simple-agent-manager/ui';
import { RefreshCw } from 'lucide-react';
import { useCallback } from 'react';

import { isApprovedCommandsMissing } from '../../lib/query-options';
import type { InboxAnswerHandlers } from '../inbox/inbox-actions';
import { commandRevisionLinkId, isVerifiedPendingRevision } from './approved-commands-model';
import { PendingRevisionReview } from './ApprovedCommandsPanel';
import { approvedCommandsErrorText, useApprovedCommands } from './useApprovedCommands';

const RECEIPTS: Partial<Record<ApprovedCommandsAction['action'], string>> = {
  approve: 'Approved. The agent can request these commands in its chat.',
  decline: 'Declined. The agent has been told.',
};

function Muted({ children }: { children: string }) {
  return (
    <p
      role="status"
      className="m-0 text-sm text-fg-muted"
      data-testid="inbox-command-revision-status"
    >
      {children}
    </p>
  );
}

export function InboxCommandRevisionControls({
  item,
  handlers,
}: {
  item: InboxItem;
  handlers: InboxAnswerHandlers;
}) {
  const revisionId = commandRevisionLinkId(item);
  const { query, view, act, busy, error } = useApprovedCommands(item.projectId, item.sessionId, {
    enabled: Boolean(revisionId),
  });
  const { onAnswered } = handlers;
  const decide = useCallback(
    async (action: ApprovedCommandsAction) => {
      const next = await act(action);
      if (!next) return false;
      onAnswered(RECEIPTS[action.action] ?? 'Done');
      return true;
    },
    [act, onAnswered]
  );

  if (!revisionId || !item.sessionId)
    return <Muted>This review is not linked to a chat’s commands.</Muted>;
  if (!view) {
    if (query.error)
      return (
        <div className="flex flex-wrap items-center gap-2" role="alert">
          <p className="m-0 text-sm text-danger-fg">
            {isApprovedCommandsMissing(query.error)
              ? 'These commands are not available any more.'
              : approvedCommandsErrorText(query.error, 'Could not load the commands to review')}
          </p>
          {!isApprovedCommandsMissing(query.error) && (
            <Button
              size="sm"
              variant="raised"
              onClick={() => void query.refetch()}
              className="min-h-11"
            >
              <RefreshCw size={14} aria-hidden="true" /> Retry
            </Button>
          )}
        </div>
      );
    return <Muted>Loading the commands to review…</Muted>;
  }
  if (!isVerifiedPendingRevision(view, revisionId)) {
    if (view.active?.id === revisionId) return <Muted>This revision is already approved.</Muted>;
    return (
      <Muted>
        {view.pending
          ? 'A newer revision replaced this one. Open the chat to review the latest.'
          : 'This revision is no longer waiting for review.'}
      </Muted>
    );
  }
  return (
    <div data-testid="inbox-command-revision">
      <PendingRevisionReview view={view} busy={busy} error={error} onDecide={decide} />
    </div>
  );
}
