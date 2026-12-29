import type { Machine } from '@simple-agent-manager/shared';
import { Alert, Button, Dialog, Input } from '@simple-agent-manager/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { sendLockPasskey } from '../../lib/api/machines';
import {
  createLockPasskey,
  lockPasskeyLabel,
  lockSetupHash,
  readLockCode,
} from '../../lib/machine-lock';
import { MACHINE_LOCK_COMMAND } from '../../lib/own-machine';
import { MACHINE_LOCK_ANSWER_MS } from '../../lib/poll-intervals';
import { machineQueryKeys, machinesQueryOptions } from '../../lib/query-options';
import { describeTwoFactorError, passkeyError } from '../two-factor/SecondFactorForm';
import { MachineCommand } from './MachineCommand';

/** Something about the code, which the person can correct in its field. */
class CodeError extends Error {}

function describe(error: unknown): string {
  return passkeyError(error)?.name === 'InvalidStateError'
    ? 'This device already has a passkey for this machine.'
    : describeTwoFactorError(error);
}

/** Make a passkey for the lock of a machine, with the code that `machine lock` shows there. */
export function AddLockPasskey({
  machine,
  nodeId,
  onFollow,
  onClose,
}: {
  machine: Machine;
  nodeId: string;
  onFollow: (follow: boolean) => void;
  onClose: () => void;
}) {
  const queryScope = useQueryScope();
  const queryClient = useQueryClient();
  // As it was when the dialog opened: a new passkey must not change the title meanwhile.
  const [{ locked, defaultName }] = useState(() => ({
    locked: machine.lock?.state === 'on',
    defaultName: `Passkey ${(machine.lock?.passkeys.length ?? 0) + 1}`,
  }));
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; code: boolean } | null>(null);
  const [made, setMade] = useState<{ id: string; name: string } | null>(null);
  const [sent, setSent] = useState(false);
  const [late, setLate] = useState(false);
  const id = useId();
  const codeField = useRef<HTMLInputElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  // Only the machine knows, also when SAM's answer to sending the passkey got lost.
  const done = !!made && !!machine.lock?.passkeys.some((passkey) => passkey.id === made.id);
  const over = sent || done;
  const label = lockPasskeyLabel(machine);

  useEffect(() => {
    onFollow(true);
    return () => onFollow(false);
  }, [onFollow]);

  // Its command may have ended meanwhile. Then no answer comes.
  useEffect(() => {
    if (!sent || done) return;
    const timer = setTimeout(() => setLate(true), MACHINE_LOCK_ANSWER_MS);
    return () => clearTimeout(timer);
  }, [sent, done]);

  // What had the focus was disabled meanwhile, or is gone.
  useEffect(() => {
    if (busy) return;
    if (over) closeButton.current?.focus();
    else if (error) (error.code ? codeField : submitButton).current?.focus();
  }, [busy, error, over]);

  async function add() {
    const secret = readLockCode(code);
    if (!secret) {
      throw new CodeError('The code has 16 letters and digits. Check it on the machine.');
    }
    // A wrong code shows before a passkey exists that would open nothing.
    const { machines } = await queryClient.fetchQuery({
      ...machinesQueryOptions(queryScope),
      staleTime: 0,
    });
    const now = machines.find((entry) => entry.nodeId === nodeId);
    if (!now?.lockSetupHash) {
      throw new CodeError(
        'The machine is not waiting for a passkey. Run the command there again, then enter its new code.'
      );
    }
    if (now.lockSetupHash !== (await lockSetupHash(secret))) {
      throw new CodeError('This is not the code that the machine shows now. Check it there.');
    }
    const passkey = await createLockPasskey(now, nodeId, secret, name.trim() || defaultName);
    setMade({ id: passkey.passkeyId, name: passkey.name });
    await sendLockPasskey(nodeId, passkey);
    setSent(true);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await add();
    } catch (err) {
      setError({ text: describe(err), code: err instanceof CodeError });
    } finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: machineQueryKeys.all(queryScope) });
    }
  }

  function again() {
    setSent(false);
    setLate(false);
    setCode('');
  }

  return (
    <Dialog
      isOpen
      onClose={busy ? () => {} : onClose}
      maxWidth="md"
      aria-labelledby={`${id}-title`}
    >
      <div className="grid min-w-0 gap-4 [overflow-wrap:anywhere]">
        <div>
          <h2 id={`${id}-title`} className="m-0 text-lg font-semibold text-fg-primary">
            {locked
              ? `Add another passkey to the lock of ${machine.name}`
              : `Lock ${machine.name} with a passkey`}
          </h2>
          {/* Always there, so that a screen reader hears what appears in it. */}
          <div aria-live="polite">
            {done && (
              <Alert variant="success" role={null} className="mt-4">
                Done. “{made.name}” can now approve changes of your tools on this machine.
              </Alert>
            )}
            {sent && !done && !late && (
              <p className="m-0 mt-4 text-sm text-fg-muted">
                The machine is checking the passkey. Its terminal says how that went.
              </p>
            )}
            {sent && !done && late && (
              <Alert variant="warning" role={null} className="mt-4">
                The machine has not confirmed the passkey yet. Look at its terminal. If the command
                ended there without it, run it again and choose “Try again” here. The passkey “
                {label}” that you just made then opens nothing, so you can delete it from your
                device.
              </Alert>
            )}
          </div>
        </div>
        {over ? (
          <div className="flex flex-wrap justify-end gap-2">
            {late && !done && (
              <Button type="button" variant="accent" onClick={again}>
                Try again
              </Button>
            )}
            <Button ref={closeButton} type="button" variant="raised" onClick={onClose}>
              Close
            </Button>
          </div>
        ) : (
          <form className="grid min-w-0 gap-4" onSubmit={(event) => void submit(event)}>
            <div className="grid min-w-0 gap-2 text-sm text-fg-muted">
              <p className="m-0">Run this on the machine. It shows a code and waits.</p>
              <MachineCommand label="lock command" command={MACHINE_LOCK_COMMAND} />
            </div>
            <div className="grid gap-2">
              <label htmlFor={`${id}-code`} className="text-sm font-medium text-fg-primary">
                Code from the machine
              </label>
              <Input
                ref={codeField}
                id={`${id}-code`}
                value={code}
                required
                disabled={busy}
                onChange={(event) => setCode(event.target.value)}
                placeholder="XXXX-XXXX-XXXX-XXXX"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                aria-invalid={error?.code || undefined}
                aria-describedby={`${error?.code ? `${id}-error ` : ''}${id}-code-help`}
                className="font-mono text-base"
              />
              <p id={`${id}-code-help`} className="m-0 text-xs text-fg-muted">
                It stays in this browser. Never type it anywhere else.
              </p>
            </div>
            <div className="grid gap-2">
              <label htmlFor={`${id}-name`} className="text-sm font-medium text-fg-primary">
                Name of the passkey (optional)
              </label>
              <Input
                id={`${id}-name`}
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
                placeholder={defaultName}
                maxLength={64}
                aria-describedby={`${id}-name-help`}
                className="text-base"
              />
              <p id={`${id}-name-help`} className="m-0 text-xs text-fg-muted">
                For this page. Your device saves the passkey as “{label}”.
              </p>
            </div>
            <div>
              <p className="m-0 text-sm text-fg-muted">
                This passkey is only for this machine. If you lose it, an administrator can remove
                the lock on the machine. The lock does not protect against the people who run this
                SAM installation.
              </p>
              <div role="alert" id={`${id}-error`}>
                {error && (
                  <Alert variant="error" role={null} className="mt-4">
                    {error.text}
                  </Alert>
                )}
              </div>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="raised" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button ref={submitButton} type="submit" variant="accent" loading={busy}>
                {busy ? 'Creating…' : 'Create passkey'}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Dialog>
  );
}
