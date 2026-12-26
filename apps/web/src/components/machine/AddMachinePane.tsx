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

import { useFocusOnStep } from '../../hooks/useFocusHandoff';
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

/** Judged at the last answer, so a machine that joined in the last second is not missed. */
function isExpired(machine: Machine | undefined, code: MachineJoinCode, checkedAt: number) {
  return !machine && checkedAt >= Date.parse(code.expiresAt);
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
    refetchInterval: ({ state }) => {
      if (!code) return false;
      const entry = joined(state.data, code);
      return isOnline(entry) || isExpired(entry, code, state.dataUpdatedAt)
        ? false
        : MACHINE_JOIN_POLL_MS;
    },
  });
  const machine = joined(data, code);
  const online = isOnline(machine);
  const expired = Boolean(code && isExpired(machine, code, dataUpdatedAt));
  const heading = useFocusOnStep<HTMLHeadingElement>(
    !code ? 'form' : online ? 'online' : expired ? 'expired' : 'command'
  );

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

  return (
    <Pane aria-labelledby="add-machine-title" className="grid min-w-0 gap-4 p-4">
      <h2
        ref={heading}
        id="add-machine-title"
        tabIndex={-1}
        className="m-0 text-[15px] font-semibold text-fg-primary outline-none [overflow-wrap:anywhere]"
      >
        {code ? `Add ${join.variables.name}` : 'Add a machine of your own'}
      </h2>
      {code ? (
        <JoinSteps
          code={code}
          machine={machine}
          online={online}
          expired={expired}
          checkFailed={isError}
          onAgain={() => join.mutate(join.variables)}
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
            if (trimmed && poolAllowed && !join.isPending) join.mutate({ name: trimmed, pool });
          }}
        >
          <p className="m-0 text-sm text-fg-muted">
            For a Linux computer with Docker and at least 8 GB of memory. You need administrator
            rights on it to set it up; the agents run in containers without them.
          </p>
          {isError && !data && (
            <Alert variant="error">
              Could not load your machines and projects. Reload the page to try again.
            </Alert>
          )}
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
            <Button type="submit" variant="accent" loading={join.isPending}>
              Get the command
            </Button>
          </div>
        </form>
      )}
    </Pane>
  );
}

/** What to tell the person while their machine is on its way, from what the list says about it. */
function joinMessage(machine: Machine | undefined, checkFailed: boolean) {
  if (checkFailed) return { waiting: true, text: 'Could not check for the machine. Trying again…' };
  if (!machine?.nodeId) return { waiting: true, text: 'Waiting for your machine…' };
  switch (machineStatus(machine)?.label) {
    case 'Joining':
      return {
        waiting: true,
        text: 'The machine has joined and is starting up. If this takes more than a few minutes, look for an error in the terminal on it.',
      };
    case 'Offline':
      return {
        waiting: false,
        text: 'The machine has joined but does not answer now. Check that it is on and connected.',
      };
    default:
      return { waiting: false, text: 'The machine has joined but cannot be used now.' };
  }
}

function JoinSteps({
  code,
  machine,
  online,
  expired,
  checkFailed,
  onAgain,
  onClose,
}: {
  code: MachineJoinCode;
  /** What the list says about this code; missing once the code has expired unused. */
  machine: Machine | undefined;
  online: boolean;
  expired: boolean;
  checkFailed: boolean;
  onAgain: () => void;
  onClose: () => void;
}) {
  const now = joinMessage(machine, checkFailed);
  return (
    <>
      {!online && !expired && (
        <>
          <p className="m-0 text-sm text-fg-primary">
            Run this in a terminal on the machine. If you are on another device, send it there.
          </p>
          <MachineCommand label="join command" command={code.command} />
          <p className="m-0 text-[13px] text-fg-muted">
            It works once, until{' '}
            {new Date(code.expiresAt).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}
            . Keep it to yourself: whoever runs it adds their machine to your account.
          </p>
        </>
      )}
      {/* One element for every state: a screen reader announces changes in it, not a new one. */}
      <p role="status" className="m-0 flex min-w-0 items-center gap-2 text-sm text-fg-primary">
        {online ? (
          <Check size={18} aria-hidden="true" className="shrink-0 text-success-fg" />
        ) : (
          !expired &&
          now.waiting && (
            // The words beside it say what it waits for.
            <span aria-hidden="true">
              <Spinner size="sm" />
            </span>
          )
        )}
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {online && machine
            ? `${machine.name} is online. Used for: ${machineUse(machine)}.`
            : expired
              ? 'The command was not used in time and no longer works.'
              : now.text}
        </span>
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        {machine?.nodeId && (
          <Link to={`/nodes/${machine.nodeId}`} className={buttonClassName({ variant: 'raised' })}>
            Open the machine
          </Link>
        )}
        {online ? (
          <Button variant="accent" onClick={onClose}>
            Done
          </Button>
        ) : (
          <Button variant="raised" onClick={onClose}>
            Close
          </Button>
        )}
        {expired && (
          <Button variant="accent" onClick={onAgain}>
            Get a new command
          </Button>
        )}
      </div>
    </>
  );
}
