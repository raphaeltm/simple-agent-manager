import type { Machine, MachinePool } from '@simple-agent-manager/shared';
import { Chip } from '@simple-agent-manager/ui';
import { Link } from 'react-router';

import { addMachineHref, machineStatus } from '../../lib/own-machine';
import { TEXT_LINK_CLASS } from '../compute-pool/styles';

/** Failed, or on its way out: its page says which. */
const UNUSABLE = { label: 'Not in use', tone: 'muted', dot: false } as const;

/** The person's own machines in a compute pool, above the cloud machines it may start. */
export function PoolMachines({
  pool,
  machines,
  canAdd,
}: {
  pool: MachinePool;
  machines: Machine[];
  canAdd: boolean;
}) {
  if (machines.length === 0 && !canAdd) return null;
  return (
    <section aria-label="Your own machines" className="grid min-w-0 gap-2">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4">
        <h3 className="m-0 text-sm font-semibold text-fg-primary">Your own machines</h3>
        {canAdd && (
          <Link
            to={addMachineHref(pool)}
            className={`inline-flex min-h-11 items-center text-sm ${TEXT_LINK_CLASS}`}
          >
            Add a machine
          </Link>
        )}
      </div>
      {machines.length > 0 ? (
        <ul className="m-0 grid min-w-0 list-none divide-y divide-border-default rounded-md border border-border-default bg-inset p-0">
          {machines.map((machine) => {
            const status = machineStatus(machine) ?? UNUSABLE;
            return (
              <li key={machine.id}>
                <Link
                  to={`/nodes/${machine.nodeId}`}
                  className="flex min-h-11 min-w-0 items-center justify-between gap-3 px-3 py-2 text-sm text-fg-primary no-underline hover:underline"
                >
                  <span className="min-w-0 [overflow-wrap:anywhere]">{machine.name}</span>
                  <Chip tone={status.tone} size="sm" dot={status.dot}>
                    {status.label}
                  </Chip>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="m-0 text-sm text-fg-muted">
          None yet. Agents can also run on a Linux computer or a Mac you already have.
        </p>
      )}
    </section>
  );
}
