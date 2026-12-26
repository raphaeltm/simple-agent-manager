import type {
  MachineJoinCode,
  MachinePool,
  MachinesResponse,
  UpdateMachineRequest,
} from '@simple-agent-manager/shared';

import { request } from './client';

export async function listMachines(): Promise<MachinesResponse> {
  return request<MachinesResponse>('/api/machines');
}

/** A one-time code, and the command that joins a machine with it. */
export async function createMachineJoinCode(data: {
  name: string;
  pool: MachinePool;
}): Promise<MachineJoinCode> {
  return request<MachineJoinCode>('/api/machines', { method: 'POST', body: JSON.stringify(data) });
}

export async function updateMachine(nodeId: string, change: UpdateMachineRequest): Promise<void> {
  await request<{ success: boolean }>(`/api/machines/${encodeURIComponent(nodeId)}`, {
    method: 'PATCH',
    body: JSON.stringify(change),
  });
}
