import type { MachinePool, MachinesResponse } from '@simple-agent-manager/shared';
import { Input, Select } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';
import { useId } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import {
  projectDefaultCapacityPoolsQueryOptions,
  userDefaultCapacityPoolsQueryOptions,
} from '../../lib/query-options/capacity-pools';
import { Notice } from '../page-kit/page';

/** Matches the server's limit for a machine's name. */
const MACHINE_NAME_MAX_LENGTH = 64;
const USER_POOL = 'user';

/** The name and the pool of a machine: the same two fields when adding one and when changing it. */
export function MachineFields({
  name,
  onNameChange,
  pool,
  onPoolChange,
  projects,
  joining,
}: {
  name: string;
  onNameChange: (name: string) => void;
  /** Null when the machine's own pool is gone, so one has to be picked. */
  pool: MachinePool | null;
  onPoolChange: (pool: MachinePool) => void;
  projects: MachinesResponse['poolProjects'];
  /** The pool is new for this machine, so say what changes for the person's chats. */
  joining: boolean;
}) {
  const id = useId();
  const value = pool?.scope === 'project' ? pool.projectId : (pool?.scope ?? '');
  const known = value === '' || value === USER_POOL || projects.some((p) => p.id === value);
  return (
    <>
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <div className="min-w-0">
          <label htmlFor={`${id}-name`} className="mb-1 block text-sm font-medium text-fg-muted">
            Name
          </label>
          <Input
            id={`${id}-name`}
            value={name}
            required
            pattern=".*\S.*"
            title="Give the machine a name."
            maxLength={MACHINE_NAME_MAX_LENGTH}
            placeholder="Office workstation"
            autoComplete="off"
            onChange={(event) => onNameChange(event.target.value)}
          />
        </div>
        <div className="min-w-0">
          <label htmlFor={`${id}-pool`} className="mb-1 block text-sm font-medium text-fg-muted">
            Use it for
          </label>
          <Select
            id={`${id}-pool`}
            className="min-w-0 max-w-full"
            value={known ? value : ''}
            required
            aria-describedby={`${id}-pool-help`}
            onChange={(event) =>
              onPoolChange(
                event.target.value === USER_POOL
                  ? { scope: 'user' }
                  : { scope: 'project', projectId: event.target.value }
              )
            }
          >
            {(!known || value === '') && (
              <option value="" disabled>
                Choose which chats
              </option>
            )}
            <option value={USER_POOL}>All your chats</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                Your chats in {project.name}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <p id={`${id}-pool-help`} className="m-0 text-[13px] text-fg-muted">
        {pool?.scope === 'project'
          ? 'Only your own chats run on it, also when others work in this project.'
          : 'Chats in a project with its own compute pool use that pool instead.'}
      </p>
      {joining && pool && <PoolChangeNotice pool={pool} />}
    </>
  );
}

const NOW_ON = {
  user: 'your own compute pool',
  project: "this project's compute pool",
  installation: "this installation's cloud machines",
} as const;

/** A pool that starts with this machine takes over from the one that serves the chats today. */
function PoolChangeNotice({ pool }: { pool: MachinePool }) {
  const queryScope = useQueryScope();
  const own = useQuery({
    ...userDefaultCapacityPoolsQueryOptions(queryScope),
    enabled: Boolean(queryScope) && pool.scope === 'user',
  });
  const project = useQuery({
    ...projectDefaultCapacityPoolsQueryOptions(
      queryScope,
      pool.scope === 'project' ? pool.projectId : ''
    ),
    enabled: Boolean(queryScope) && pool.scope === 'project',
  });
  const now = (pool.scope === 'user' ? own : project).data?.effectiveSummary?.scope;
  if (!now || now === pool.scope) return null;
  return (
    <Notice tone="info">
      Today {pool.scope === 'user' ? 'your chats' : 'your chats in this project'} run on{' '}
      {NOW_ON[now]}. With this machine, new ones run only on your own machines, and stop with a
      message when none is on or has room.
    </Notice>
  );
}
