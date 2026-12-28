import type { Machine } from '@simple-agent-manager/shared';
import { Alert, Button, Chip, Dialog, Input } from '@simple-agent-manager/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { sendLockPasskey } from '../../lib/api/machines';
import {
  createLockPasskey,
  lockSetupId,
  MAX_LOCK_PASSKEYS,
  readLockCode,
} from '../../lib/machine-lock';
import { MACHINE_LOCK_COMMAND, MACHINE_UNLOCK_COMMAND } from '../../lib/own-machine';
import { machineQueryKeys, machinesQueryOptions } from '../../lib/query-options';
import { describeTwoFactorError } from '../two-factor/SecondFactorForm';
import { MachineCommand } from './MachineCommand';

const quoted = new Intl.ListFormat('en', { type: 'conjunction' });

/** Whether updates from here need a passkey that the machine checks itself, and how to change that. */
export function MachineLock({
  machine,
  nodeId,
  disabled,
  onOpenChange,
}: {
  machine: Machine;
  nodeId: string;
  disabled: boolean;
  /** The dialog follows the machine while it is open. */
  onOpenChange: (open: boolean) => void;
}) {
  const [adding, setAdding] = useState(false);
  const { lock, tools } = machine;
  const open = (next: boolean) => {
    setAdding(next);
    onOpenChange(next);
  };
  if (!lock || (lock.state === 'off' && !tools?.some((tool) => tool.canUpdate))) return null;

  if (lock.state === 'broken') {
    return (
      <Alert variant="error" className="mt-4">
        <div className="grid min-w-0 gap-3">
          <span>
            The machine cannot read its lock, so it refuses updates from here. Run this on the
            machine to remove the lock, then add your passkey again:
          </span>
          <MachineCommand label="unlock command" command={MACHINE_UNLOCK_COMMAND} />
        </div>
      </Alert>
    );
  }
  const on = lock.state === 'on';
  return (
    <div className="mt-4 flex flex-wrap items-center gap-3 border-0 border-t border-solid border-border-default pt-4">
      <div className="grid min-w-0 flex-[1_1_16rem] gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-semibold text-fg-primary">Machine lock</span>
          <Chip tone={on ? 'success' : 'neutral'} size="sm">
            {on ? 'On' : 'Off'}
          </Chip>
        </div>
        <p className="m-0 text-sm text-fg-muted [overflow-wrap:anywhere]">
          {on
            ? `An update from here also needs ${quoted.format(lock.passkeys.map(({ name }) => `“${name}”`))}. The machine checks that itself.`
            : 'Optional. An update from here then also needs a passkey that the machine checks itself, so getting into your SAM account is not enough.'}
        </p>
      </div>
      {lock.passkeys.length < MAX_LOCK_PASSKEYS && (
        <Button variant="secondary" disabled={disabled} onClick={() => open(true)}>
          {on ? 'Add another passkey' : 'Add a passkey'}
        </Button>
      )}
      {/* Mounted per use, so a code or an answer never stays for the next one. */}
      {adding && <AddLockPasskey machine={machine} nodeId={nodeId} onClose={() => open(false)} />}
    </div>
  );
}

const CREATE_ERRORS: Record<string, string> = {
  InvalidStateError: 'This device already has a passkey for this machine.',
};

function AddLockPasskey({
  machine,
  nodeId,
  onClose,
}: {
  machine: Machine;
  nodeId: string;
  onClose: () => void;
}) {
  const queryScope = useQueryScope();
  const queryClient = useQueryClient();
  const defaultName = `Passkey ${(machine.lock?.passkeys.length ?? 0) + 1}`;
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ id: string; name: string } | null>(null);
  const id = useId();
  const done = sent && machine.lock?.passkeys.some((passkey) => passkey.id === sent.id);

  async function add() {
    const secret = readLockCode(code);
    if (!secret) return 'The code has 16 letters and digits. Check it on the machine.';
    // A wrong code shows before a passkey exists that would open nothing.
    const { machines } = await queryClient.fetchQuery({
      ...machinesQueryOptions(queryScope),
      staleTime: 0,
    });
    const now = machines.find((entry) => entry.nodeId === nodeId);
    if (!now?.lockSetupId) {
      return 'The machine is not waiting for a passkey. Run the command there again, then enter its new code.';
    }
    if (now.lockSetupId !== (await lockSetupId(secret))) {
      return 'This is not the code that the machine shows now. Check it there.';
    }
    const passkey = await createLockPasskey(now, nodeId, secret, name.trim() || defaultName);
    await sendLockPasskey(nodeId, passkey);
    setSent({ id: passkey.passkeyId, name: passkey.name });
    return null;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setError(await add());
    } catch (err) {
      setError((err instanceof Error && CREATE_ERRORS[err.name]) || describeTwoFactorError(err));
    } finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: machineQueryKeys.all(queryScope) });
    }
  }

  return (
    <Dialog
      isOpen
      onClose={busy ? () => {} : onClose}
      maxWidth="md"
      aria-labelledby={`${id}-title`}
    >
      <div className="grid min-w-0 gap-4 [overflow-wrap:anywhere]">
        <h2 id={`${id}-title`} className="m-0 text-lg font-semibold text-fg-primary">
          Lock {machine.name} with a passkey
        </h2>
        {sent ? (
          <>
            <div aria-live="polite" className="grid gap-4">
              {done ? (
                <Alert variant="success" role={null}>
                  Done. An update of your tools now also needs “{sent.name}”.
                </Alert>
              ) : (
                <p className="m-0 text-sm text-fg-muted">
                  The machine is checking the passkey. Its terminal says how that went.
                </p>
              )}
            </div>
            <Button type="button" variant="raised" onClick={onClose}>
              Close
            </Button>
          </>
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
                id={`${id}-code`}
                value={code}
                required
                disabled={busy}
                onChange={(event) => setCode(event.target.value)}
                placeholder="XXXX-XXXX-XXXX-XXXX"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                aria-describedby={`${id}-code-help`}
                className="font-mono text-base"
              />
              <p id={`${id}-code-help`} className="m-0 text-xs text-fg-muted">
                It stays in this browser. Never type it anywhere else.
              </p>
            </div>
            <div className="grid gap-2">
              <label htmlFor={`${id}-name`} className="text-sm font-medium text-fg-primary">
                Name of the passkey
              </label>
              <Input
                id={`${id}-name`}
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
                placeholder={defaultName}
                maxLength={64}
                className="text-base"
              />
            </div>
            <p className="m-0 text-sm text-fg-muted">
              This passkey is only for this machine. If you lose it, an administrator can remove the
              lock on the machine. The lock does not protect against the people who run this SAM
              installation.
            </p>
            <div role="alert">
              {error && (
                <Alert variant="error" role={null}>
                  {error}
                </Alert>
              )}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="raised" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" variant="accent" loading={busy}>
                Create passkey
              </Button>
            </div>
          </form>
        )}
      </div>
    </Dialog>
  );
}
