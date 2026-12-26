import type { Machine, MachinesResponse } from '@simple-agent-manager/shared';
import { Alert, Button, Pane } from '@simple-agent-manager/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { useFocusOnStep } from '../../hooks/useFocusHandoff';
import { useQueryScope } from '../../hooks/useQueryScope';
import { updateMachine } from '../../lib/api/machines';
import { machinePool, samePool } from '../../lib/own-machine';
import { capacityPoolQueryKeys, machineQueryKeys, nodeQueryKeys } from '../../lib/query-options';
import { MachineFields } from './MachineFields';

/** Rename a machine of your own, or give it to other chats. */
export function EditMachinePane({
  machine,
  nodeId,
  projects,
  onSaved,
  onClose,
}: {
  machine: Machine;
  nodeId: string;
  projects: MachinesResponse['poolProjects'];
  onSaved: () => void;
  onClose: () => void;
}) {
  const queryScope = useQueryScope();
  const queryClient = useQueryClient();
  // Pinned when the form opens, so a refetch cannot turn an untouched field into a change.
  const [before] = useState(() => ({ name: machine.name, pool: machinePool(machine) }));
  const [name, setName] = useState(before.name);
  const [pool, setPool] = useState(before.pool);
  // The project it is in stays a choice for someone who may no longer add machines there, so that a
  // new name alone can be saved.
  const current = before.pool?.scope === 'project' ? before.pool.projectId : null;
  const choices =
    current === null || projects.some((project) => project.id === current)
      ? projects
      : [{ id: current, name: machine.projectName ?? 'a project you cannot open' }, ...projects];
  const heading = useFocusOnStep<HTMLHeadingElement>('form');
  const trimmed = name.trim();
  const renamed = trimmed !== '' && trimmed !== before.name;
  const moved = pool !== null && !samePool(pool, before.pool);

  const save = useMutation({
    mutationFn: () =>
      updateMachine(nodeId, {
        ...(renamed ? { name: trimmed } : {}),
        ...(moved && pool ? { pool } : {}),
      }),
    onSuccess: async () => {
      await Promise.all(
        [machineQueryKeys, nodeQueryKeys, capacityPoolQueryKeys].map((keys) =>
          queryClient.invalidateQueries({ queryKey: keys.all(queryScope) })
        )
      );
      onSaved();
    },
  });

  return (
    <Pane aria-labelledby="edit-machine-title" className="grid min-w-0 gap-4 p-4">
      <h2
        ref={heading}
        id="edit-machine-title"
        tabIndex={-1}
        className="m-0 text-[15px] font-semibold text-fg-primary outline-none"
      >
        Rename or move
      </h2>
      <form
        className="grid min-w-0 gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <MachineFields
          name={name}
          onNameChange={setName}
          pool={pool}
          onPoolChange={setPool}
          projects={choices}
          joining={moved}
        />
        {moved && (
          <p className="m-0 text-[13px] text-fg-muted">Chats that are open on it keep running.</p>
        )}
        {save.isError && (
          <Alert variant="error">
            {save.error instanceof Error ? save.error.message : 'Could not save the machine.'}
          </Alert>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="raised" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="accent"
            disabled={!trimmed || !(renamed || moved)}
            loading={save.isPending}
          >
            Save
          </Button>
        </div>
      </form>
    </Pane>
  );
}
