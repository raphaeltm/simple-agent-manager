import { Alert, Pane } from '@simple-agent-manager/ui';

import { MACHINE_UNINSTALL_COMMAND } from '../../lib/own-machine';
import { ConfirmDialog } from '../ConfirmDialog';
import { MachineCommand } from './MachineCommand';

export function RemoveMachineDialog({
  name,
  removing,
  error,
  onConfirm,
  onClose,
}: {
  /** The machine to remove, or null while the dialog is closed. */
  name: string | null;
  removing: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <ConfirmDialog
      isOpen={name !== null}
      onClose={onClose}
      onConfirm={onConfirm}
      loading={removing}
      confirmLabel="Remove machine"
      title={`Remove ${name ?? ''}?`}
      message={
        <div className="grid gap-3 [overflow-wrap:anywhere]">
          <p className="m-0">
            Chats that are open on it stop, and SAM starts no new ones there. Their files stay on
            the machine until you uninstall SAM on it.
          </p>
          {error && <Alert variant="error">{error}</Alert>}
        </div>
      }
    />
  );
}

/** What is left to do on the machine itself, which SAM can no longer reach. */
export function MachineRemovedNotice({ name, onClose }: { name: string; onClose: () => void }) {
  return (
    <Pane as="div" role="status" className="grid min-w-0 gap-3 p-4">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <p className="m-0 min-w-0 self-center text-sm text-fg-primary [overflow-wrap:anywhere]">
          <strong>{name}</strong> is removed. To delete SAM and the files of its chats too, run this
          on the machine:
        </p>
        <button
          type="button"
          onClick={onClose}
          className="min-h-11 shrink-0 cursor-pointer rounded-[var(--sam-radius-control)] border-0 bg-transparent px-3 text-sm text-fg-muted hover:text-fg-primary"
        >
          Dismiss
        </button>
      </div>
      <MachineCommand label="uninstall command" command={MACHINE_UNINSTALL_COMMAND} />
    </Pane>
  );
}
