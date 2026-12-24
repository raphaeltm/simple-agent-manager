/**
 * The owner's decision on one pending revision: a secure field for each reserved secret, then
 * Approve or Decline. The decision is bound to this exact revision id; the server refuses it if
 * the pending revision has moved on.
 *
 * Secret values live only in this component's state. They are not put in any query or mutation
 * cache, never logged, and cleared as soon as the server answers. Remounting for a new revision
 * (callers key this on `revision.id`) drops them too.
 */
import type { ApprovedCommandsAction, CommandRevision } from '@simple-agent-manager/shared';
import { Button } from '@simple-agent-manager/ui';
import { type FormEvent, useId, useState } from 'react';

import { secretLabels } from './approved-commands-model';
import { revisionVersion } from './CommandRevisionDetails';
import type { ApprovedCommandsBusy } from './useApprovedCommands';

export interface CommandApprovalFormProps {
  revision: CommandRevision;
  busy: ApprovedCommandsBusy;
  error: string | null;
  /** Resolves with whether the server accepted the decision. */
  onDecide: (action: ApprovedCommandsAction) => Promise<boolean>;
}

function SecretField({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const id = useId();
  const [reveal, setReveal] = useState(false);
  const multiline = /[\r\n]/.test(value);
  const Field = reveal && multiline ? 'textarea' : 'input';
  return (
    <div className="grid min-w-0 gap-1">
      <label htmlFor={id} className="min-w-0 text-xs text-fg-muted">
        Value for <code className="font-mono font-semibold break-all text-fg-primary">{label}</code>
      </label>
      <div className="flex min-w-0 gap-2">
        <Field
          id={id}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData('text/plain');
            if (multiline || /[\r\n]/.test(pasted)) {
              // Password inputs silently remove line breaks. Keep a pasted key intact.
              event.preventDefault();
              onChange(pasted);
            }
          }}
          onKeyDown={(event) => {
            if (multiline && !reveal && ['Backspace', 'Delete'].includes(event.key)) onChange('');
          }}
          type={reveal ? 'text' : 'password'}
          value={multiline && !reveal ? '' : value}
          disabled={disabled}
          onChange={(event) => onChange(event.currentTarget.value)}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          data-form-type="other"
          placeholder={multiline && !reveal ? 'Multiline value hidden' : 'Paste the value'}
          className="sam-well block min-h-11 min-w-0 flex-1 rounded-[var(--sam-radius-control)] border-0 px-3 font-mono text-base text-fg-primary sm:text-[0.8125rem]"
        />
        <Button
          type="button"
          variant="raised"
          size="sm"
          className="min-h-11"
          onClick={() => setReveal((shown) => !shown)}
          aria-controls={id}
          aria-label={reveal ? `Hide ${label}` : `Show ${label}`}
        >
          {reveal ? 'Hide' : 'Show'}
        </Button>
      </div>
    </div>
  );
}

export function CommandApprovalForm({ revision, busy, error, onDecide }: CommandApprovalFormProps) {
  const labels = secretLabels(revision);
  const [values, setValues] = useState<Record<string, string>>({});
  const deciding = busy !== null;
  const complete = labels.every(
    (label) => Object.hasOwn(values, label) && (values[label] ?? '').length > 0
  );

  async function approve(event: FormEvent) {
    event.preventDefault();
    if (!complete || deciding) return;
    const secrets: Record<string, string> = {};
    for (const label of labels) secrets[label] = values[label] ?? '';
    const accepted = await onDecide({
      action: 'approve',
      revisionId: revision.id,
      secrets,
      // The review above this form says so (`SameContainerWarning`).
      ...(labels.length > 0 && { outputReturned: true as const }),
    });
    // Cleared either way: a refused approval is retried with freshly entered values.
    setValues({});
    return accepted;
  }

  return (
    <form
      className="flex min-w-0 flex-col gap-3"
      onSubmit={(event) => void approve(event)}
      autoComplete="off"
      aria-label="Decide on this revision"
      data-testid="command-approval-form"
    >
      {labels.length > 0 && (
        <fieldset className="m-0 flex min-w-0 flex-col gap-2.5 border-0 p-0">
          <legend className="mb-1 p-0 text-[13px] text-fg-secondary">
            Enter each reserved value for version {revisionVersion(revision.id)}. SAM stores it for
            this revision only.
          </legend>
          {labels.map((label) => (
            <SecretField
              key={label}
              label={label}
              value={Object.hasOwn(values, label) ? (values[label] ?? '') : ''}
              disabled={deciding}
              onChange={(value) => setValues((current) => ({ ...current, [label]: value }))}
            />
          ))}
        </fieldset>
      )}
      <p className="m-0 text-[13px] text-fg-secondary">
        Approving this revision lets{' '}
        <span className="font-semibold break-words text-fg-primary">{revision.agent}</span> request
        these commands in this chat, as often as it needs, until you revoke it.
      </p>
      {error && (
        <p role="alert" className="m-0 text-sm text-danger-fg [overflow-wrap:anywhere]">
          {error}
        </p>
      )}
      <div className="flex min-w-0 flex-wrap gap-2">
        <Button
          type="submit"
          variant="accent"
          className="min-h-11"
          disabled={!complete || deciding}
          loading={busy === `approve:${revision.id}`}
        >
          Approve this revision
        </Button>
        <Button
          type="button"
          variant="raised"
          className="min-h-11"
          disabled={deciding}
          loading={busy === `decline:${revision.id}`}
          onClick={() => {
            setValues({});
            void onDecide({ action: 'decline', revisionId: revision.id });
          }}
        >
          Decline
        </Button>
      </div>
    </form>
  );
}
