/**
 * The chat's approved-command runs, newest first: status, when, the commit, SAM's message and
 * the bounded, redacted end of the output. A running command can be cancelled by whoever may
 * decide on this chat's commands.
 */
import type { ApprovedCommandRun } from '@simple-agent-manager/shared';
import { Button, Chip } from '@simple-agent-manager/ui';
import { ChevronDown } from 'lucide-react';
import { useState } from 'react';

import { formatDateTime, timeAgo } from '../../lib/time-utils';
import { RUN_STATUS_META, shortSha } from './approved-commands-model';
import type { ApprovedCommandsBusy } from './useApprovedCommands';

function RunOutput({ run }: { run: ApprovedCommandRun }) {
  const [open, setOpen] = useState(false);
  const changes = [
    run.truncated && 'Only the end of the output was kept.',
    run.redacted && 'The command printed its key. SAM replaced the exact value with [REDACTED].',
    run.patternRedacted && 'Text that looks like a credential was masked.',
  ].filter(Boolean);
  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-11 cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-xs font-medium text-fg-secondary hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-8"
      >
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={`transition-transform ${open ? 'rotate-180' : ''}`}
        />
        {open ? 'Hide output' : 'Show output'}
      </button>
      {open && changes.length > 0 && (
        <p className="m-0 mb-1.5 text-xs text-fg-muted">{changes.join(' ')}</p>
      )}
      {open && (
        <pre
          role="region"
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be keyboard-scrollable
          tabIndex={0}
          aria-label={`Output of ${run.name}`}
          className="sam-well m-0 max-h-64 overflow-auto rounded-xl px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-fg-primary [overflow-wrap:anywhere]"
        >
          {run.output}
        </pre>
      )}
    </div>
  );
}

function RunRow({
  run,
  canCancel,
  cancelling,
  onCancel,
}: {
  run: ApprovedCommandRun;
  canCancel: boolean;
  cancelling: boolean;
  onCancel: (runId: string) => void;
}) {
  const meta = RUN_STATUS_META[run.status];
  const sha = shortSha(run.commitSha);
  return (
    <li
      className="flex min-w-0 flex-col gap-1.5 border-b border-[var(--sam-hairline)] py-3 last:border-b-0"
      data-testid="approved-command-run"
      data-status={run.status}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 font-mono text-sm font-semibold break-all text-fg-primary">
          {run.name}
        </span>
        <Chip size="sm" tone={meta.tone} dot={run.status === 'running'}>
          {meta.label}
        </Chip>
        <span className="ml-auto flex shrink-0 items-center gap-2 text-xs text-fg-muted">
          {sha && <span className="font-mono">{sha}</span>}
          <time dateTime={run.startedAt} title={formatDateTime(run.startedAt)}>
            {timeAgo(run.startedAt)}
          </time>
        </span>
      </div>
      {run.message && (
        <p className="m-0 text-[13px] break-words text-fg-secondary [overflow-wrap:anywhere]">
          {run.message}
        </p>
      )}
      {run.output && <RunOutput run={run} />}
      {run.status === 'running' && canCancel && (
        <Button
          type="button"
          size="sm"
          variant="raised"
          className="min-h-11 w-fit sm:min-h-9"
          loading={cancelling}
          onClick={() => onCancel(run.id)}
        >
          Cancel run
        </Button>
      )}
    </li>
  );
}

export function CommandRunHistory({
  runs,
  hasMore,
  canCancel,
  busy,
  onCancel,
}: {
  runs: ApprovedCommandRun[];
  hasMore: boolean;
  canCancel: boolean;
  busy: ApprovedCommandsBusy;
  onCancel: (runId: string) => void;
}) {
  if (runs.length === 0)
    return (
      <p className="m-0 text-[13px] text-fg-muted">
        No runs yet. The agent requests a command by name when it needs one.
      </p>
    );
  return (
    <>
      <ul className="m-0 list-none p-0" aria-label="Command runs">
        {runs.map((run) => (
          <RunRow
            key={run.id}
            run={run}
            canCancel={canCancel}
            cancelling={busy === `cancel:${run.id}`}
            onCancel={onCancel}
          />
        ))}
      </ul>
      {hasMore && <p className="m-0 text-xs text-fg-muted">Older runs are not shown.</p>}
    </>
  );
}
