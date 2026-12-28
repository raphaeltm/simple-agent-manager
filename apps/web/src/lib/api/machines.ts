import type {
  MachineJoinCode,
  MachineLockAnswer,
  MachinePool,
  MachinesResponse,
  RequestMachineToolUpdate,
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

/** Ask a machine to update one of its owner's tools. Needs a second factor used for this update. */
export async function requestMachineToolUpdate(
  nodeId: string,
  update: RequestMachineToolUpdate
): Promise<void> {
  await request<{ id: string }>(`/api/machines/${encodeURIComponent(nodeId)}/tool-updates`, {
    method: 'POST',
    body: JSON.stringify(update),
  });
}

/** Send a new passkey to a machine that runs `machine lock`. */
export async function sendLockPasskey(nodeId: string, passkey: MachineLockAnswer): Promise<void> {
  await request<{ success: boolean }>(
    `/api/machines/${encodeURIComponent(nodeId)}/lock-setup/answer`,
    { method: 'POST', body: JSON.stringify(passkey) }
  );
}
