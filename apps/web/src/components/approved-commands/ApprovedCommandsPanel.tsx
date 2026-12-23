/**
 * The body of the chat's Commands panel: a pending review (decided here or from the inbox), the
 * active approval with what each command is waiting for, and the run history. Everything comes
 * from the server's `ApprovedCommandsView`; the panel never decides eligibility itself.
 */
import type {
  ApprovedCommandsAction,
  ApprovedCommandsView,
  CommandRevision,
} from '@simple-agent-manager/shared';
import { Alert, Button, Chip } from '@simple-agent-manager/ui';
import { ChevronDown, Lock } from 'lucide-react';
import { type ReactNode, useCallback, useState } from 'react';

import { formatDateTime, timeAgo } from '../../lib/time-utils';
import { ConfirmDialog } from '../ConfirmDialog';
import { eligibilityText, formatArgv } from './approved-commands-model';
import { CommandApprovalForm } from './CommandApprovalForm';
import { CommandRevisionDetails } from './CommandRevisionDetails';
import { CommandRunHistory } from './CommandRunHistory';
import type { ApprovedCommandsBusy } from './useApprovedCommands';

function Section({
  title,
  aside,
  children,
  testId,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  testId: string;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-3" data-testid={testId} aria-label={title}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="m-0 text-xs font-semibold tracking-[0.08em] text-fg-muted uppercase">
          {title}
        </h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

function RevisionMeta({ revision, verb }: { revision: CommandRevision; verb: string }) {
  return (
    <p className="m-0 text-xs text-fg-muted">
      {verb} by <span className="font-medium break-words text-fg-secondary">{revision.agent}</span>{' '}
      ·{' '}
      <time dateTime={revision.createdAt} title={formatDateTime(revision.createdAt)}>
        {timeAgo(revision.createdAt)}
      </time>
    </p>
  );
}

/**
 * A pending revision: exactly what it would allow, what changes from the active one, and the
 * owner's decision. Shared by the chat panel and the inbox review.
 */
export function PendingRevisionReview({
  view,
  busy,
  error,
  onDecide,
}: {
  view: ApprovedCommandsView & { pending: CommandRevision };
  busy: ApprovedCommandsBusy;
  error: string | null;
  onDecide: (action: ApprovedCommandsAction) => Promise<boolean>;
}) {
  const { pending } = view;
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="pending-command-revision">
      <RevisionMeta revision={pending} verb="Proposed" />
      <CommandRevisionDetails revision={pending} previous={view.active} />
      {view.canDecide ? (
        // Keyed on the revision: a newer one remounts the form and drops any typed value.
        <CommandApprovalForm
          key={pending.id}
          revision={pending}
          busy={busy}
          error={error}
          onDecide={onDecide}
        />
      ) : (
        <p className="m-0 text-[13px] text-fg-muted">
          Waiting for the person who owns this chat to review it.
        </p>
      )}
    </div>
  );
}

function ActiveCommandRow({
  name,
  argv,
  view,
}: {
  name: string;
  argv: string[];
  view: ApprovedCommandsView;
}) {
  const status = eligibilityText(name, view.eligibility[name]);
  return (
    <li
      className="flex min-w-0 flex-col gap-1 border-b border-[var(--sam-hairline)] py-2.5 last:border-b-0"
      data-testid="approved-command-active"
      data-command={name}
      data-ready={status.ready ? 'true' : 'false'}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 font-mono text-sm font-semibold break-all text-fg-primary">
          {name}
        </span>
        {status.ready ? (
          <Chip size="sm" tone="success">
            {status.text}
          </Chip>
        ) : (
          <span className="flex min-w-0 items-center gap-1 text-xs text-fg-muted">
            <Lock size={12} aria-hidden="true" className="shrink-0" />
            <span className="break-words">{status.text}</span>
          </span>
        )}
      </div>
      <code className="font-mono text-xs break-words text-fg-secondary [overflow-wrap:anywhere]">
        {formatArgv(argv)}
      </code>
    </li>
  );
}

function ActiveGrant({
  view,
  revision,
  busy,
  onRevoke,
}: {
  view: ApprovedCommandsView;
  revision: CommandRevision;
  busy: ApprovedCommandsBusy;
  onRevoke: () => void;
}) {
  const [showRules, setShowRules] = useState(false);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <RevisionMeta revision={revision} verb="Proposed" />
      <ul className="m-0 list-none p-0" aria-label="Approved commands">
        {revision.commands.map((command) => (
          <ActiveCommandRow
            key={command.name}
            name={command.name}
            argv={command.argv}
            view={view}
          />
        ))}
      </ul>
      <button
        type="button"
        aria-expanded={showRules}
        onClick={() => setShowRules((value) => !value)}
        className="flex min-h-11 w-fit cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-xs font-medium text-fg-secondary hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-8"
      >
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={`transition-transform ${showRules ? 'rotate-180' : ''}`}
        />
        {showRules ? 'Hide approved rules' : 'Show approved rules'}
      </button>
      {showRules && <CommandRevisionDetails revision={revision} />}
      {view.canDecide && (
        <Button
          type="button"
          variant="raised"
          size="sm"
          className="min-h-11 w-fit sm:min-h-9"
          loading={busy === `revoke:${revision.id}`}
          onClick={onRevoke}
        >
          Revoke approval
        </Button>
      )}
    </div>
  );
}

export function ApprovedCommandsPanel({
  view,
  busy,
  error,
  onAction,
  onDismissError,
}: {
  view: ApprovedCommandsView;
  busy: ApprovedCommandsBusy;
  error: string | null;
  onAction: (action: ApprovedCommandsAction) => Promise<ApprovedCommandsView | null>;
  onDismissError: () => void;
}) {
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const decide = useCallback(
    async (action: ApprovedCommandsAction) => (await onAction(action)) !== null,
    [onAction]
  );
  const active = view.active;
  // The approval form shows its own error beside its buttons; other errors sit at the top.
  const formError = view.pending && view.canDecide ? error : null;

  return (
    <div className="flex min-w-0 flex-col gap-6" data-testid="approved-commands-panel">
      {view.unavailableReason && (
        <Alert variant="warning" data-testid="approved-commands-unavailable">
          <span className="font-semibold">Commands can’t run right now.</span>{' '}
          <span className="break-words">{view.unavailableReason}</span>
        </Alert>
      )}
      {error && !formError && (
        <Alert variant="error" onDismiss={onDismissError}>
          <span className="break-words">{error}</span>
        </Alert>
      )}

      {view.pending && (
        <Section
          title="Review requested"
          testId="approved-commands-pending"
          aside={
            view.canDecide ? (
              <Chip size="sm" tone="warning">
                Waiting on you
              </Chip>
            ) : undefined
          }
        >
          <PendingRevisionReview
            view={{ ...view, pending: view.pending }}
            busy={busy}
            error={formError}
            onDecide={decide}
          />
        </Section>
      )}

      <Section title="Approved" testId="approved-commands-active">
        {active ? (
          <ActiveGrant
            view={view}
            revision={active}
            busy={busy}
            onRevoke={() => setConfirmRevoke(true)}
          />
        ) : (
          <p className="m-0 text-[13px] text-fg-muted">
            {view.pending
              ? 'Nothing is approved yet. The agent can run commands once you approve a revision.'
              : 'No commands are approved in this chat. The agent proposes commands, and you review them here and in your inbox.'}
          </p>
        )}
      </Section>

      <Section title="Runs" testId="approved-commands-runs">
        <CommandRunHistory
          runs={view.runs}
          hasMore={view.hasMoreRuns}
          canCancel={view.canDecide}
          busy={busy}
          onCancel={(runId) => void onAction({ action: 'cancel', runId })}
        />
      </Section>

      {active && (
        <ConfirmDialog
          isOpen={confirmRevoke}
          onClose={() => setConfirmRevoke(false)}
          onConfirm={() => {
            setConfirmRevoke(false);
            void onAction({ action: 'revoke', revisionId: active.id });
          }}
          title="Revoke these commands?"
          message="The agent can no longer request them in this chat. Running work is cancelled and earlier passes stop counting. A new approval is needed to use them again."
          confirmLabel="Revoke"
          variant="danger"
        />
      )}
    </div>
  );
}
