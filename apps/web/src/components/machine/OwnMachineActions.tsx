import type { NodeResponse } from '@simple-agent-manager/shared';
import { Button } from '@simple-agent-manager/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useNavigate } from 'react-router';

import { useQueryScope } from '../../hooks/useQueryScope';
import { deleteNode } from '../../lib/api';
import {
  capacityPoolQueryKeys,
  machineQueryKeys,
  machinesQueryOptions,
  nodeQueryKeys,
} from '../../lib/query-options';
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
  const queryScope = useQueryScope();
  const queryClient = useQueryClient();
  const { data } = useQuery(machinesQueryOptions(queryScope));
  const machine = data?.machines.find((entry) => entry.nodeId === node.id);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remove = async () => {
    setRemoving(true);
    setError(null);
    try {
      await deleteNode(node.id);
      for (const keys of [nodeQueryKeys, machineQueryKeys, capacityPoolQueryKeys]) {
        void queryClient.invalidateQueries({ queryKey: keys.all(queryScope) });
      }
      navigate('/nodes', { state: { removedMachine: node.name } });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove the machine');
      setRemoving(false);
    }
  };

  return (
    <div className="mb-6 grid min-w-0 gap-4">
      <div className="flex flex-wrap items-center gap-3">
        {!editing && (
          <Button variant="secondary" disabled={!machine} onClick={() => setEditing(true)}>
            Rename or move
          </Button>
        )}
        <Button variant="danger" onClick={() => setConfirming(true)}>
          Remove machine
        </Button>
      </div>
      {editing && machine && (
        <EditMachinePane
          machine={machine}
          nodeId={node.id}
          projects={data?.poolProjects ?? []}
          onSaved={() => {
            setEditing(false);
            onChanged();
          }}
          onClose={() => setEditing(false)}
        />
      )}
      <RemoveMachineDialog
        name={confirming ? node.name : null}
        removing={removing}
        error={error}
        onConfirm={() => void remove()}
        onClose={() => {
          setConfirming(false);
          setError(null);
        }}
      />
    </div>
  );
}
