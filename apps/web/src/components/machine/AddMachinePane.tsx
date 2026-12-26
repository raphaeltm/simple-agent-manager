import type {
  Machine,
  MachineJoinCode,
  MachinePool,
  MachinesResponse,
} from '@simple-agent-manager/shared';
import { Alert, Button, buttonClassName, Pane, Spinner } from '@simple-agent-manager/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';

import { useQueryScope } from '../../hooks/useQueryScope';
import { createMachineJoinCode } from '../../lib/api/machines';
import { countMachines, machineStatus, machineUse } from '../../lib/own-machine';
import { MACHINE_JOIN_POLL_MS } from '../../lib/poll-intervals';
import {
  capacityPoolQueryKeys,
  machinesQueryOptions,
  nodeQueryKeys,
} from '../../lib/query-options';
import { MachineCommand } from './MachineCommand';
import { MachineFields } from './MachineFields';

function joined(data: MachinesResponse | undefined, code: MachineJoinCode | undefined) {
  return code && data?.machines.find((entry) => entry.id === code.id);
}

function isOnline(machine: Machine | undefined): boolean {
  return Boolean(machine && machineStatus(machine)?.label === 'Online');
}

/** Adds a machine of your own: a name and a pool, then one command, then the machine is online. */
export function AddMachinePane({
  initialPool,
  onClose,
}: {
  initialPool: MachinePool;
  onClose: () => void;
}) {
  const queryScope = useQueryScope();
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [pool, setPool] = useState<MachinePool>(initialPool);
  const join = useMutation({
    mutationFn: createMachineJoinCode,
    onSuccess: () => queryClient.invalidateQueries(machinesQueryOptions(queryScope)),
  });
  const code = join.data;
  const { data, isError, dataUpdatedAt } = useQuery({
    ...machinesQueryOptions(queryScope),
    refetchInterval: (query) =>
      code && !isOnline(joined(query.state.data, code)) ? MACHINE_JOIN_POLL_MS : false,
  });
  const machine = joined(data, code);
  const online = isOnline(machine);

  useEffect(() => {
    if (!online) return;
    void queryClient.invalidateQueries({ queryKey: nodeQueryKeys.all(queryScope) });
    void queryClient.invalidateQueries({ queryKey: capacityPoolQueryKeys.all(queryScope) });
  }, [online, queryClient, queryScope]);

  const owned = countMachines(data);
  const refusal = !data
    ? null
    : !data.registrationEnabled
      ? 'An admin has turned off adding machines on this installation.'
      : owned >= data.maxMachines
        ? `You have ${owned} of ${data.maxMachines} machines. Remove one to add another.`
        : null;
  const trimmed = name.trim();
  // A link can name a project whose pool this person may not add to.
  const poolAllowed =
    pool.scope === 'user' || data?.poolProjects.some((project) => project.id === pool.projectId);
  const ready = Boolean(trimmed && poolAllowed);

  return (
    <Pane aria-labelledby="add-machine-title" className="grid min-w-0 gap-4 p-4">
      <h2 id="add-machine-title" className="m-0 text-[15px] font-semibold text-fg-primary">
        {code ? `Add ${join.variables.name}` : 'Add a machine of your own'}
      </h2>
      {code ? (
        <JoinSteps
          code={code}
          machine={machine}
          online={online}
          checkedAt={dataUpdatedAt}
          checkFailed={isError}
          onAgain={() => join.reset()}
          onClose={onClose}
        />
      ) : refusal ? (
        <>
          <p className="m-0 text-sm text-fg-primary">{refusal}</p>
          <div className="flex justify-end">
            <Button variant="raised" onClick={onClose}>
              Close
            </Button>
          </div>
        </>
      ) : (
        <form
          className="grid min-w-0 gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (ready && !join.isPending) join.mutate({ name: trimmed, pool });
          }}
        >
          <p className="m-0 text-sm text-fg-muted">
            Any Linux computer with Docker works. Agents run there in containers, without
            administrator rights.
          </p>
          <MachineFields
            name={name}
            onNameChange={setName}
            pool={pool}
            onPoolChange={setPool}
            projects={data?.poolProjects ?? []}
            joining
          />
          {join.isError && (
            <Alert variant="error">
              {join.error instanceof Error ? join.error.message : 'Could not get a command.'}
            </Alert>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="raised" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="accent" disabled={!ready} loading={join.isPending}>
              Get the command
            </Button>
          </div>
        </form>
      )}
    </Pane>
  );
}

function JoinSteps({
  code,
  machine,
  online,
  checkedAt,
  checkFailed,
  onAgain,
  onClose,
}: {
  code: MachineJoinCode;
  /** What the list says about this code; missing once the code has expired unused. */
  machine: Machine | undefined;
  online: boolean;
  checkedAt: number;
  checkFailed: boolean;
  onAgain: () => void;
  onClose: () => void;
}) {
  const expiresAt = Date.parse(code.expiresAt);
  // Judged at the last answer, so a machine that joined in the last second is not missed.
  const expired = !machine && checkedAt >= expiresAt;

  if (online) {
    return (
      <>
        <p role="status" className="m-0 flex items-center gap-2 text-sm text-fg-primary">
          <Check size={18} aria-hidden="true" className="shrink-0 text-success-fg" />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {machine?.name ?? 'Your machine'} is online.{' '}
            {machine && `It takes: ${machineUse(machine).toLowerCase()}.`}
          </span>
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          {machine?.nodeId && (
            <Link
              to={`/nodes/${machine.nodeId}`}
              className={buttonClassName({ variant: 'raised' })}
            >
              Open the machine
            </Link>
          )}
          <Button variant="accent" onClick={onClose}>
            Done
          </Button>
        </div>
      </>
    );
  }
  if (expired) {
    return (
      <>
        <p role="status" className="m-0 text-sm text-fg-primary">
          The command was not used in time and no longer works.
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="raised" onClick={onClose}>
            Close
          </Button>
          <Button variant="accent" onClick={onAgain}>
            Get a new command
          </Button>
        </div>
      </>
    );
  }
  return (
    <>
      <p className="m-0 text-sm text-fg-primary">Run this in a terminal on the machine:</p>
      <MachineCommand label="join command" command={code.command} />
      <p className="m-0 text-[13px] text-fg-muted">
        It works once, until{' '}
        {new Date(expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Keep
        it to yourself: whoever runs it adds their machine to your account.
      </p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="m-0 flex min-w-0 items-center gap-2 text-sm text-fg-primary">
          <Spinner size="sm" />
          {checkFailed
            ? 'Could not check for the machine. Trying again…'
            : machine?.nodeId
              ? 'The machine has joined and is starting up…'
              : 'Waiting for your machine…'}
        </p>
        <Button variant="raised" onClick={onClose}>
          Close
        </Button>
      </div>
    </>
  );
}
