import type { Machine, MachineLock as Lock } from '@simple-agent-manager/shared';
import { Alert, Button, Chip } from '@simple-agent-manager/ui';
import { useState } from 'react';

import { MAX_LOCK_PASSKEYS } from '../../lib/machine-lock';
import { MACHINE_UNLOCK_COMMAND } from '../../lib/own-machine';
import { AddLockPasskey } from './AddLockPasskey';
import { MachineCommand } from './MachineCommand';

const quoted = new Intl.ListFormat('en', { type: 'disjunction' });

/** The lock is on, but the machine could not prepare anything for a passkey to sign. */
export const cannotAsk = (lock: Lock | null): boolean => lock?.state === 'on' && !lock.nonce;

/** Whether changes from here need a passkey that the machine checks itself, and how to change that. */
export function MachineLock({
  machine,
  nodeId,
  enabled,
  disabled,
  onFollow,
}: {
  machine: Machine;
  nodeId: string;
  /** Whether this installation lets people change tools from here at all. */
  enabled: boolean;
  disabled: boolean;
  /** Whether what the machine says is needed soon. */
  onFollow: (follow: boolean) => void;
}) {
  const [adding, setAdding] = useState(false);
  const { lock, tools } = machine;
  if (!lock) return null;
  // Somebody who runs the command needs the place for its code, whatever can be updated now.
  const useful =
    tools?.some((tool) => tool.canUpdate || (tool.switch && enabled)) || machine.lockSetupHash;
  if (lock.state === 'off' && !useful && !adding) return null;

  if (lock.state === 'broken') {
    return (
      <Alert variant="error" className="mt-4">
        <div className="grid min-w-0 gap-3">
          <span>
            The machine cannot read its lock, so it refuses changes from here. Run this on the
            machine to remove the lock, then add your passkey again:
          </span>
          <MachineCommand label="unlock command" command={MACHINE_UNLOCK_COMMAND} />
        </div>
      </Alert>
    );
  }
  const on = lock.state === 'on';
  const full = lock.passkeys.length >= MAX_LOCK_PASSKEYS;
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
            ? `Changing a tool from this page also needs ${quoted.format(lock.passkeys.map(({ name }) => `“${name}”`))}. This machine checks that itself.`
            : 'Optional. With a lock, changing a tool from this page also needs a passkey that this machine checks itself. Then someone who gets into your SAM account cannot do it.'}
          {full && ' More passkeys do not fit.'}
        </p>
        {cannotAsk(lock) && (
          <p className="m-0 text-sm text-fg-primary">
            The machine cannot ask for a passkey now, so nothing can be changed from here. Check
            that its disk is not full.
          </p>
        )}
      </div>
      {!full && (
        <Button variant="secondary" disabled={disabled} onClick={() => setAdding(true)}>
          {on ? 'Add another passkey' : 'Add a passkey'}
        </Button>
      )}
      {on && (
        <details className="w-full min-w-0 text-sm text-fg-muted">
          <summary className="min-h-11 w-fit cursor-pointer content-center text-accent underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
            Lost a passkey?
          </summary>
          <div className="grid gap-2">
            <p className="m-0">
              Run this on the machine. It removes the lock with all its passkeys. Then add the ones
              you still have.
            </p>
            <MachineCommand label="unlock command" command={MACHINE_UNLOCK_COMMAND} />
          </div>
        </details>
      )}
      {/* Mounted per use, so a code or an answer never stays for the next one. */}
      {adding && (
        <AddLockPasskey
          machine={machine}
          nodeId={nodeId}
          onFollow={onFollow}
          onClose={() => setAdding(false)}
        />
      )}
    </div>
  );
}
