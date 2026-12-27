import { Alert, Pane } from '@simple-agent-manager/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { useFocusOnStep } from '../../hooks/useFocusHandoff';
import { useQueryScope } from '../../hooks/useQueryScope';
import { deleteNode } from '../../lib/api';
import { MACHINE_UNINSTALL_COMMAND } from '../../lib/own-machine';
import { capacityPoolQueryKeys, machineQueryKeys, nodeQueryKeys } from '../../lib/query-options';
import { ConfirmDialog } from '../ConfirmDialog';
import { MachineCommand } from './MachineCommand';

/** Asks, then removes a machine of the person's own from SAM. */
export function RemoveMachineDialog({
  machine,
  onRemoved,
  onClose,
}: {
  /** The machine to remove, or null while the dialog is closed. */
  machine: { id: string; name: string } | null;
  onRemoved: (name: string) => void;
  onClose: () => void;
}) {
  const queryScope = useQueryScope();
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: (target: { id: string; name: string }) => deleteNode(target.id),
    onSuccess: (_result, target) => {
      for (const keys of [nodeQueryKeys, machineQueryKeys, capacityPoolQueryKeys]) {
        void queryClient.invalidateQueries({ queryKey: keys.all(queryScope) });
      }
      onRemoved(target.name);
    },
  });

  return (
    <ConfirmDialog
      isOpen={machine !== null}
      onClose={() => {
        remove.reset();
        onClose();
      }}
      onConfirm={() => {
        if (machine && !remove.isPending) remove.mutate(machine);
      }}
      loading={remove.isPending}
      confirmLabel="Remove machine"
      title={`Remove ${machine?.name ?? ''}?`}
      message={
        <div className="grid gap-3 [overflow-wrap:anywhere]">
          <p className="m-0">
            Chats that are open on it stop and cannot go on, so let their agents push first. SAM
            starts no new ones there. Chats that sleep there can only go on from their backup,
            without what a backup leaves out. The files of all of them stay on the machine until you
            uninstall SAM on it.
          </p>
          {remove.isError && (
            <Alert variant="error">
              {remove.error instanceof Error
                ? remove.error.message
                : 'Could not remove the machine.'}
            </Alert>
          )}
        </div>
      }
    />
  );
}

/** What is left to do on the machine itself, which SAM can no longer reach. */
export function MachineRemovedNotice({ name, onClose }: { name: string; onClose: () => void }) {
  // The machine's row, where the person was, is gone; this also brings the command into view.
  const message = useFocusOnStep<HTMLParagraphElement>(name);
  return (
    <Pane as="div" className="grid min-w-0 gap-3 p-4">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <p
          ref={message}
          tabIndex={-1}
          className="m-0 min-w-0 self-center text-sm text-fg-primary outline-none [overflow-wrap:anywhere]"
        >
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
