/** People's own machines in SAM (`GET`, `POST` and `PATCH /api/machines`). */

/** The compute pool a machine is in, or will join. */
export type MachinePool = { scope: 'user' } | { scope: 'project'; projectId: string };

/** A machine, or a join code that still waits for one (`nodeId` is null). */
export interface Machine {
  /** The join record. The machine itself is `nodeId`. */
  id: string;
  nodeId: string | null;
  name: string;
  poolScope: string | null;
  projectId: string | null;
  projectName: string | null;
  codeExpiresAt: string | null;
  status: string | null;
  healthStatus: string | null;
  lastHeartbeatAt: string | null;
  agentVersion: string | null;
  os: string | null;
  arch: string | null;
}

export interface MachinesResponse {
  machines: Machine[];
  /** Whether an admin lets people add machines. */
  registrationEnabled: boolean;
  /** Most machines one person can have. */
  maxMachines: number;
  /** Projects whose pool this person may add a machine to. */
  poolProjects: { id: string; name: string }[];
}

export interface MachineJoinCode {
  id: string;
  code: string;
  expiresAt: string;
  /** What to run on the machine. It contains the code. */
  command: string;
}

export interface UpdateMachineRequest {
  name?: string;
  pool?: MachinePool;
}
