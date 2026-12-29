/** How the app describes a person's own machine, in the same words everywhere. */
import type { Machine, MachinePool, MachinesResponse } from '@simple-agent-manager/shared';
import type { ChipTone } from '@simple-agent-manager/ui';

/** Run on the machine itself; removing it in SAM cannot reach the files there. */
export const MACHINE_UNINSTALL_COMMAND = 'sudo /opt/sam/bin/vm-agent machine uninstall';
export const MACHINE_LOCK_COMMAND = 'sudo /opt/sam/bin/vm-agent machine lock';
export const MACHINE_UNLOCK_COMMAND = 'sudo /opt/sam/bin/vm-agent machine unlock';

/** Docker of a Mac, which the page can switch too. Only this command chooses how much it gets. */
export const machineDockerCommand = (to: 'on' | 'off'): string =>
  `sudo /opt/sam/bin/vm-agent machine docker ${to}`;

export const ADD_MACHINE_PARAM = 'machine';

/** The Nodes page with the "Add a machine" form open, on this pool. */
export function addMachineHref(pool: MachinePool): string {
  const target = pool.scope === 'project' ? pool.projectId : 'user';
  return `/nodes?${new URLSearchParams({ add: ADD_MACHINE_PARAM, pool: target }).toString()}`;
}

interface MachineSigns {
  status: string | null;
  healthStatus?: string | null;
  lastHeartbeatAt: string | null;
}

export interface MachineStatus {
  label: 'Online' | 'Offline' | 'Joining';
  tone: ChipTone;
  dot: boolean;
}

/** Null while the machine is being removed or failed: those read like any other node. */
export function machineStatus(machine: MachineSigns): MachineStatus | null {
  if (machine.status !== 'running' && machine.status !== 'creating') return null;
  if (!machine.lastHeartbeatAt || machine.status === 'creating') {
    return { label: 'Joining', tone: 'info', dot: true };
  }
  return machine.healthStatus === 'healthy'
    ? { label: 'Online', tone: 'success', dot: true }
    : { label: 'Offline', tone: 'warning', dot: false };
}

/** The pool of a machine that has joined, or null when its pool is gone. */
export function machinePool(machine: Pick<Machine, 'poolScope' | 'projectId'>): MachinePool | null {
  if (machine.poolScope === 'user') return { scope: 'user' };
  return machine.poolScope === 'project' && machine.projectId
    ? { scope: 'project', projectId: machine.projectId }
    : null;
}

export function samePool(a: MachinePool | null, b: MachinePool | null): boolean {
  const project = (pool: MachinePool | null) => (pool?.scope === 'project' ? pool.projectId : null);
  return a?.scope === b?.scope && project(a) === project(b);
}

/** Which chats the machine takes: "All your chats", "Your chats in Website". */
export function machineUse(machine: Pick<Machine, 'poolScope' | 'projectName'>): string {
  if (machine.poolScope === 'user') return 'All your chats';
  // Without a name the project is gone, or the person is no longer in it.
  return machine.projectName ? `Your chats in ${machine.projectName}` : 'No chats at the moment';
}

/** Machines that count towards the limit: the ones that have joined and are not on their way out. */
export function countMachines(data: MachinesResponse | undefined): number {
  return (data?.machines ?? []).filter(
    (machine) => machine.nodeId && machine.status !== 'deleted' && machine.status !== 'destroying'
  ).length;
}

/** The caller's machines that have joined and are in this pool. */
export function machinesInPool(data: MachinesResponse | undefined, pool: MachinePool): Machine[] {
  return (data?.machines ?? []).filter(
    (machine) => machine.nodeId && samePool(machinePool(machine), pool)
  );
}
