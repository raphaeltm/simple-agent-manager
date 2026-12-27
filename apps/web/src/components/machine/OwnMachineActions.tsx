import type { NodeResponse } from '@simple-agent-manager/shared';
import { Alert, Button } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useNavigate } from 'react-router';

import { useReturnFocus } from '../../hooks/useFocusHandoff';
import { useQueryScope } from '../../hooks/useQueryScope';
import { useToast } from '../../hooks/useToast';
import { machinesQueryOptions } from '../../lib/query-options';
import { EditMachinePane } from './EditMachinePane';
import { RemoveMachineDialog } from './RemoveMachineDialog';

/** What a person can do with their own machine on its page: rename, move, remove. */
export function OwnMachineActions({
  node,
  onChanged,
}: {
  node: NodeResponse;
  onChanged: () => void;
}) {
  const navigate = useNavigate();
  const toast = useToast();
  const queryScope = useQueryScope();
  const { data, isError } = useQuery(machinesQueryOptions(queryScope));
  const machine = data?.machines.find((entry) => entry.nodeId === node.id);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const editButton = useReturnFocus<HTMLButtonElement>(editing);

  return (
    <div className="mb-6 grid min-w-0 gap-4">
      {isError && !data && (
        <Alert variant="error">
          Could not load this machine&apos;s name and pool, so they cannot be changed now. Reload
          the page to try again.
        </Alert>
      )}
      {editing && machine ? (
        <EditMachinePane
          machine={machine}
          nodeId={node.id}
          projects={data?.poolProjects ?? []}
          onSaved={() => {
            setEditing(false);
            toast.success('Machine saved');
            onChanged();
          }}
          onClose={() => setEditing(false)}
        />
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            ref={editButton}
            variant="secondary"
            disabled={!machine}
            onClick={() => setEditing(true)}
          >
            Rename or move
          </Button>
          <Button variant="danger" onClick={() => setConfirming(true)}>
            Remove machine
          </Button>
        </div>
      )}
      <RemoveMachineDialog
        machine={confirming ? node : null}
        onRemoved={(name) => navigate('/nodes', { state: { removedMachine: name } })}
        onClose={() => setConfirming(false)}
      />
    </div>
  );
}
