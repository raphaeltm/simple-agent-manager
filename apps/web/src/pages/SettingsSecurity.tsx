import {
  Alert,
  Button,
  Dialog,
  Input,
  Pane,
  PaneSeparator,
  Spinner,
} from '@simple-agent-manager/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Plus, Smartphone, Trash2 } from 'lucide-react';
import { type FormEvent, useCallback, useId, useState } from 'react';

import { ConfirmDialog } from '../components/ConfirmDialog';
import { RecoveryCodesDialog } from '../components/two-factor/RecoveryCodesDialog';
import { describeTwoFactorError } from '../components/two-factor/SecondFactorForm';
import { StepUpCancelledError, useStepUp } from '../components/two-factor/StepUp';
import { TotpSetupDialog } from '../components/two-factor/TotpSetupDialog';
import { useQueryScope } from '../hooks/useQueryScope';
import { useToast } from '../hooks/useToast';
import {
  addPasskey,
  type PasskeySummary,
  regenerateRecoveryCodes,
  removePasskey,
  removeTotp,
  startTotpSetup,
} from '../lib/api/two-factor';
import { twoFactorQueryKeys, twoFactorStatusQueryOptions } from '../lib/query-options';

type PendingRemoval = { kind: 'totp' } | { kind: 'passkey'; passkey: PasskeySummary };

function formatDate(ms: number | null): string {
  return ms === null ? 'never' : new Date(ms).toLocaleDateString();
}

const passkeysSupported = () =>
  typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function';

/** Settings → Security: authenticator app, passkeys and recovery codes. */
export function SettingsSecurity() {
  const scope = useQueryScope();
  const queryClient = useQueryClient();
  const toast = useToast();
  const status = useQuery(twoFactorStatusQueryOptions(scope));
  const { withStepUp, stepUpDialog } = useStepUp();

  const [totpSetup, setTotpSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [removal, setRemoval] = useState<PendingRemoval | null>(null);
  const [addingPasskey, setAddingPasskey] = useState(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: twoFactorQueryKeys.all(scope) }),
    [queryClient, scope]
  );

  /**
   * Run a change; a cancelled step-up prompt is not an error. The controls stay disabled until the
   * fresh status has arrived: removing a factor changes which one is the last, and the removal
   * warning must not be computed from the factor count before the change (the page stays visible
   * meanwhile; a refetch never unmounts it).
   */
  async function change(label: string, action: () => Promise<void>) {
    setBusy(label);
    try {
      await action();
    } catch (err) {
      if (!(err instanceof StepUpCancelledError)) toast.error(describeTwoFactorError(err));
    } finally {
      try {
        await refresh();
      } finally {
        setBusy(null);
      }
    }
  }

  const data = status.data;
  const isLastFactor = data ? (data.totp.enabled ? 1 : 0) + data.passkeys.length === 1 : false;

  return (
    <div className="min-w-0 space-y-[var(--sam-space-gutter)]">
      {stepUpDialog}

      <Pane className="space-y-2 p-4" aria-labelledby="two-factor-heading">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="two-factor-heading" className="text-lg font-semibold text-fg-primary">
            Two-factor authentication
          </h2>
          {data && (
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                data.enabled ? 'bg-success-tint text-success' : 'bg-inset text-fg-secondary'
              }`}
            >
              {data.enabled ? 'On' : 'Off'}
            </span>
          )}
        </div>
        <p className="text-sm text-fg-secondary">
          After you sign in, SAM also asks for a code from your authenticator app or a passkey.
          {data && !data.enabled ? ' Add either one to turn it on.' : ''}
        </p>
      </Pane>

      {status.error && !data && (
        <Alert variant="error">
          {status.error instanceof Error
            ? status.error.message
            : 'Could not load security settings'}
        </Alert>
      )}
      {!data && !status.error && (
        <div className="flex justify-center py-8" role="status" aria-label="Loading">
          <Spinner />
        </div>
      )}

      {data && (
        <>
          <Pane className="p-4" aria-labelledby="totp-heading">
            <div className="flex flex-wrap items-start gap-3">
              <Smartphone
                className="mt-0.5 h-5 w-5 shrink-0 text-fg-secondary"
                aria-hidden="true"
              />
              <div className="min-w-[12rem] flex-1">
                <h3 id="totp-heading" className="font-semibold text-fg-primary">
                  Authenticator app
                </h3>
                <p className="text-sm text-fg-secondary">
                  {data.totp.enabled
                    ? 'On. Codes come from your authenticator app.'
                    : 'Use an app such as 1Password, Google Authenticator or Authy.'}
                </p>
              </div>
              {data.totp.enabled ? (
                <Button
                  variant="raised"
                  size="sm"
                  className="ml-auto"
                  disabled={busy !== null}
                  onClick={() => setRemoval({ kind: 'totp' })}
                >
                  Remove
                </Button>
              ) : (
                <Button
                  variant="accent"
                  size="sm"
                  className="ml-auto"
                  loading={busy === 'totp-setup'}
                  disabled={busy !== null}
                  onClick={() =>
                    void change('totp-setup', async () => {
                      setTotpSetup(await withStepUp(startTotpSetup));
                    })
                  }
                >
                  Set up
                </Button>
              )}
            </div>
          </Pane>

          <Pane className="p-4" aria-labelledby="passkeys-heading">
            <div className="flex flex-wrap items-start gap-3">
              <KeyRound className="mt-0.5 h-5 w-5 shrink-0 text-fg-secondary" aria-hidden="true" />
              <div className="min-w-[12rem] flex-1">
                <h3 id="passkeys-heading" className="font-semibold text-fg-primary">
                  Passkeys
                </h3>
                <p className="text-sm text-fg-secondary">
                  Confirm with your fingerprint, face, device PIN or a security key.
                </p>
              </div>
              <Button
                variant={data.passkeys.length === 0 && !data.totp.enabled ? 'accent' : 'raised'}
                size="sm"
                className="ml-auto"
                loading={busy === 'passkey-add'}
                disabled={busy !== null || !passkeysSupported()}
                onClick={() => setAddingPasskey(true)}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                Add a passkey
              </Button>
            </div>
            {!passkeysSupported() && (
              <p className="mt-3 text-sm text-fg-secondary">
                This browser does not support passkeys.
              </p>
            )}
            {data.passkeys.length > 0 && (
              <ul className="mt-3" aria-label="Registered passkeys">
                {data.passkeys.map((passkey, index) => (
                  <li key={passkey.id}>
                    {index > 0 && <PaneSeparator />}
                    <div className="flex items-center gap-3 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="break-words font-medium text-fg-primary">{passkey.name}</p>
                        <p className="text-xs text-fg-secondary">
                          Added {formatDate(passkey.createdAt)} · Last used{' '}
                          {formatDate(passkey.lastUsedAt)}
                          {passkey.backedUp ? ' · Synced' : ''}
                        </p>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Remove passkey ${passkey.name}`}
                        disabled={busy !== null}
                        onClick={() => setRemoval({ kind: 'passkey', passkey })}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Pane>

          {data.enabled && (
            <Pane className="p-4" aria-labelledby="recovery-heading">
              <div className="flex flex-wrap items-start gap-3">
                <div className="min-w-[12rem] flex-1">
                  <h3 id="recovery-heading" className="font-semibold text-fg-primary">
                    Recovery codes
                  </h3>
                  <p className="text-sm text-fg-secondary">
                    {data.recoveryCodesRemaining} unused. Each one signs you in once if you lose
                    your devices.
                  </p>
                </div>
                <Button
                  variant="raised"
                  size="sm"
                  className="ml-auto"
                  loading={busy === 'recovery'}
                  disabled={busy !== null}
                  onClick={() => setConfirmRegenerate(true)}
                >
                  Generate new codes
                </Button>
              </div>
              {data.recoveryCodesRemaining <= 2 && (
                <Alert variant="warning" className="mt-3">
                  You are running out of recovery codes. Generate a new set.
                </Alert>
              )}
            </Pane>
          )}
        </>
      )}

      <TotpSetupDialog
        setup={totpSetup}
        onClose={() => setTotpSetup(null)}
        onConfirmed={(codes) => {
          setTotpSetup(null);
          if (codes) setRecoveryCodes(codes);
          toast.success('Authenticator app added');
          void refresh();
        }}
      />

      <AddPasskeyDialog
        isOpen={addingPasskey}
        defaultName={`Passkey ${(data?.passkeys.length ?? 0) + 1}`}
        onClose={() => setAddingPasskey(false)}
        onSubmit={(name) => {
          setAddingPasskey(false);
          void change('passkey-add', async () => {
            const result = await withStepUp(() => addPasskey(name));
            if (result.recoveryCodes) setRecoveryCodes(result.recoveryCodes);
            toast.success('Passkey added');
          });
        }}
      />

      {/* Keyed by the set shown, so a new set never inherits the last one's "Copied" state. */}
      <RecoveryCodesDialog
        key={recoveryCodes?.[0] ?? 'closed'}
        codes={recoveryCodes}
        onClose={() => setRecoveryCodes(null)}
      />

      <ConfirmDialog
        isOpen={confirmRegenerate}
        onClose={() => setConfirmRegenerate(false)}
        title="Generate new recovery codes?"
        message="Your current recovery codes stop working as soon as the new ones are made."
        confirmLabel="Generate new codes"
        variant="warning"
        onConfirm={() => {
          setConfirmRegenerate(false);
          void change('recovery', async () => {
            const result = await withStepUp(regenerateRecoveryCodes);
            setRecoveryCodes(result.recoveryCodes);
          });
        }}
      />

      <ConfirmDialog
        isOpen={removal !== null}
        onClose={() => setRemoval(null)}
        title={
          removal?.kind === 'passkey'
            ? `Remove the passkey “${removal.passkey.name}”?`
            : 'Remove the authenticator app?'
        }
        message={
          isLastFactor
            ? 'This is your last second factor: two-factor authentication will turn off, your recovery codes will be deleted, and sessions still waiting for a second factor will be signed out.'
            : 'It will no longer work as your second factor.'
        }
        confirmLabel="Remove"
        variant="danger"
        onConfirm={() => {
          const target = removal;
          setRemoval(null);
          if (!target) return;
          void change('remove', async () => {
            await withStepUp(() =>
              target.kind === 'totp' ? removeTotp() : removePasskey(target.passkey.id)
            );
            toast.success(target.kind === 'totp' ? 'Authenticator app removed' : 'Passkey removed');
          });
        }}
      />
    </div>
  );
}

function AddPasskeyDialog({
  isOpen,
  defaultName,
  onClose,
  onSubmit,
}: {
  readonly isOpen: boolean;
  readonly defaultName: string;
  readonly onClose: () => void;
  readonly onSubmit: (name: string) => void;
}) {
  const [name, setName] = useState('');
  const inputId = useId();
  function submit(event: FormEvent) {
    event.preventDefault();
    onSubmit(name.trim() || defaultName);
    setName('');
  }
  return (
    <Dialog isOpen={isOpen} onClose={onClose} maxWidth="sm" aria-labelledby="add-passkey-title">
      <form className="space-y-4" onSubmit={submit}>
        <h2 id="add-passkey-title" className="text-lg font-semibold text-fg-primary">
          Add a passkey
        </h2>
        <div className="space-y-2">
          <label htmlFor={inputId} className="block text-sm font-medium text-fg-primary">
            Name
          </label>
          <Input
            id={inputId}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={defaultName}
            maxLength={64}
            className="text-base"
          />
          <p className="text-xs text-fg-secondary">So you can tell your passkeys apart later.</p>
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="raised" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="accent">
            Continue
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
