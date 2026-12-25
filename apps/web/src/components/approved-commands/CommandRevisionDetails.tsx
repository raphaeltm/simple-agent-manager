/**
 * Everything an owner approves when they approve a command revision, exactly as the runner will
 * use it: each command's executable and arguments, its setup, time limit, prerequisites and
 * reserved secret, plus the fixed rules every command shares and, for an edit, what changed.
 *
 * Agent-written strings (names, arguments, labels) are rendered as text, never as markup.
 */
import type { ApprovedCommandDefinition, CommandRevision } from '@simple-agent-manager/shared';
import { Chip } from '@simple-agent-manager/ui';
import { KeyRound, ShieldAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import {
  CHANGE_META,
  COMMAND_FIELD_LABEL,
  type CommandDiffEntry,
  type CommandField,
  diffRevisions,
  formatArgv,
  formatTimeout,
  secretLabels,
} from './approved-commands-model';

const MONO_TEXT =
  'm-0 font-mono text-[13px] leading-relaxed whitespace-pre-wrap break-words text-fg-primary [overflow-wrap:anywhere]';

/** The short revision id the owner sees as the secret's version. */
export function revisionVersion(revisionId: string): string {
  return revisionId.length > 10 ? revisionId.slice(-8) : revisionId;
}

/** The rules SAM applies to every command; the revision cannot change them. */
export function CommandRules() {
  return (
    <ul
      className="m-0 flex list-disc flex-col gap-1 pl-5 text-[13px] text-fg-secondary"
      aria-label="Rules for every command"
    >
      <li>Runs from the project root, without a shell.</li>
      <li>
        Counts as passed only on a clean Git commit: staged, unstaged and untracked changes block
        it.
      </li>
      <li>Passes on exit code 0. A pass never starts the next command by itself.</li>
      <li>The agent and project members can see the end of its output.</li>
    </ul>
  );
}

/** Shown whenever a revision hands a reserved secret to a command. */
export function SameContainerWarning() {
  return (
    <div
      className="flex gap-2.5 rounded-xl border border-danger/30 bg-danger-tint px-3 py-2.5"
      data-testid="approved-commands-trust-warning"
    >
      <ShieldAlert size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-danger-fg" />
      <div className="min-w-0 text-[13px] text-fg-primary">
        <p className="m-0 font-semibold">A command with a key runs in the agent’s container</p>
        <p className="m-0 mt-1 text-fg-secondary">
          SAM gives the key only to the approved command, but the agent and other code in the
          container could read it during the run. The command could also save or send it. Anyone who
          gets the key can do whatever it allows.
        </p>
        <p className="m-0 mt-1.5 text-fg-secondary">
          You approve the command line, not the files it runs. Those can change between commits, and
          files Git ignores can change at any time.
        </p>
        <p className="m-0 mt-1.5 text-fg-secondary">
          SAM keeps the end of the output, including any data fetched with the key. The agent, its
          AI provider and project members can see it, and revoking approval does not delete it. SAM
          replaces the key in it, but not a partial, encoded or altered copy.
        </p>
      </div>
    </div>
  );
}

function FieldValue({
  field,
  command,
}: {
  field: CommandField;
  command: ApprovedCommandDefinition;
}) {
  switch (field) {
    case 'argv':
      return <code className={MONO_TEXT}>{formatArgv(command.argv)}</code>;
    case 'setupArgv':
      return command.setupArgv ? (
        <code className={MONO_TEXT}>{formatArgv(command.setupArgv)}</code>
      ) : (
        <span className="text-fg-muted">None</span>
      );
    case 'requires':
      return command.requires.length ? (
        <span className="flex min-w-0 flex-wrap gap-1.5">
          {command.requires.map((name) => (
            <code
              key={name}
              className="min-w-0 max-w-full rounded-xl border border-[var(--sam-hairline)] px-2 py-0.5 text-xs [overflow-wrap:anywhere]"
            >
              {name}
            </code>
          ))}
        </span>
      ) : (
        <span className="text-fg-muted">None</span>
      );
    case 'timeoutMs':
      return <span>{formatTimeout(command.timeoutMs)}</span>;
    case 'secretName':
      return command.secretName ? (
        <code className={MONO_TEXT}>{command.secretName}</code>
      ) : (
        <span className="text-fg-muted">None</span>
      );
  }
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-0.5 sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:gap-3">
      <dt className="text-xs font-medium text-fg-muted sm:pt-0.5">{label}</dt>
      <dd className="m-0 min-w-0 text-[13px] text-fg-primary">{children}</dd>
    </div>
  );
}

const ROW_FIELDS: CommandField[] = ['argv', 'setupArgv', 'timeoutMs', 'requires'];

function CommandCard({ entry, revisionId }: { entry: CommandDiffEntry; revisionId: string }) {
  const { command, change, previous, changedFields } = entry;
  const meta = change === 'unchanged' ? null : CHANGE_META[change];
  const removed = change === 'removed';
  return (
    <li
      className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-[var(--sam-hairline)] px-3 py-3"
      data-testid="approved-command-definition"
      data-command={command.name}
      data-change={change}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h4 className="m-0 min-w-0 font-mono text-sm font-semibold break-all text-fg-primary">
          {command.name}
        </h4>
        {meta && (
          <Chip size="sm" tone={meta.tone}>
            {meta.label}
          </Chip>
        )}
      </div>
      {removed ? (
        <p className="m-0 text-[13px] text-fg-muted">
          The agent can no longer request it once this revision is approved.
        </p>
      ) : (
        <dl className="m-0 flex min-w-0 flex-col gap-2">
          {ROW_FIELDS.map((field) => (
            <Row key={field} label={COMMAND_FIELD_LABEL[field]}>
              <FieldValue field={field} command={command} />
              {previous && changedFields.includes(field) && (
                <span className="mt-1 flex min-w-0 flex-wrap items-baseline gap-1.5 text-xs text-fg-muted">
                  <span className="shrink-0">Was</span>
                  <span className="min-w-0 line-through decoration-fg-muted/60">
                    <FieldValue field={field} command={previous} />
                  </span>
                </span>
              )}
            </Row>
          ))}
          <Row label="Secret">
            {command.secretName ? (
              <span className="flex min-w-0 flex-col gap-1">
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <KeyRound size={13} aria-hidden="true" className="shrink-0 text-fg-muted" />
                  <code className={MONO_TEXT}>{command.secretName}</code>
                  <span className="text-xs text-fg-muted">
                    · version {revisionVersion(revisionId)}
                  </span>
                </span>
                <span className="text-xs text-fg-secondary">
                  If the output contains this exact value, SAM replaces it with [REDACTED].
                </span>
              </span>
            ) : (
              <span className="text-fg-secondary">None</span>
            )}
            {previous && changedFields.includes('secretName') && (
              <span className="mt-1 block text-xs text-fg-muted">
                Was{' '}
                <span className="line-through [overflow-wrap:anywhere]">
                  {previous.secretName ?? 'none'}
                </span>
              </span>
            )}
          </Row>
        </dl>
      )}
    </li>
  );
}

/**
 * A revision's commands with the shared rules and, when `previous` is set, what each command
 * changes relative to it (removed commands are listed last).
 */
export function CommandRevisionDetails({
  revision,
  previous = null,
}: {
  revision: CommandRevision;
  previous?: CommandRevision | null;
}) {
  const entries = diffRevisions(previous, revision);
  const changedCount = previous
    ? entries.filter((entry) => entry.change !== 'unchanged').length
    : 0;
  const keyed = secretLabels(revision).length > 0;
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="command-revision-details">
      {previous && (
        <p
          className="m-0 text-[13px] text-fg-secondary"
          data-testid="command-revision-diff-summary"
        >
          {changedCount === 0
            ? 'Same commands as the approved revision.'
            : `${changedCount} ${changedCount === 1 ? 'change' : 'changes'} from the approved revision.`}
        </p>
      )}
      {keyed && <SameContainerWarning />}
      <CommandRules />
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {entries.map((entry) => (
          <CommandCard
            key={`${entry.change}:${entry.name}`}
            entry={entry}
            revisionId={revision.id}
          />
        ))}
      </ul>
    </div>
  );
}
