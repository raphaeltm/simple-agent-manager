/** People's own machines in SAM (`/api/machines`). */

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
  /** Its owner's tools that chats depend on. Null until the machine has named them. */
  tools: MachineTool[] | null;
  /** The last update of one of them that was asked for. */
  toolUpdate: MachineToolUpdate | null;
  /** Null where nothing can be locked: SAM changes no tool there, or the machine is of an earlier release. */
  lock: MachineLock | null;
  /**
   * `machine lock` runs on the machine and waits for a passkey. The SHA-256 of the id of this set-up:
   * enough to tell a wrong code, too little to answer without the code.
   */
  lockSetupHash: string | null;
}

/** Tools that a machine can update itself. The machine has the same list, and its list decides. */
export const UPDATABLE_MACHINE_TOOLS = ['docker'] as const;
export type UpdatableMachineTool = (typeof UPDATABLE_MACHINE_TOOLS)[number];

/** All that a machine can be asked to do: update a tool, or switch the Docker of a Mac. */
export const MACHINE_TOOL_ACTIONS = [
  ...UPDATABLE_MACHINE_TOOLS,
  'docker-on',
  'docker-off',
] as const;
export type MachineToolAction = (typeof MACHINE_TOOL_ACTIONS)[number];

export interface MachineTool {
  id: string;
  version: string;
  /** Newer package version, or published stable Xcode release. Null can also mean unknown; see checkStatus. */
  latest: string | null;
  /** Its makers no longer look after this version. Chats run on the machine all the same. */
  old: boolean;
  canUpdate: boolean;
  /** Docker of a Mac, which SAM installs and its owner switches. Absent for what they installed. */
  switch?: 'on' | 'off';
  /** Apple discovery only; absent on older reports. No credential or installation capability. */
  checkStatus?: 'unknown' | 'current' | 'available' | 'failed';
  fileVault?: 'on' | 'off' | 'unknown';
  /** Apple's machine-specific macOS offers. Absent means unknown; [] means none found. */
  osUpdates?: { version: string; restartRequired?: boolean; sizeKB?: number }[];
  /** Minimum macOS for the published Xcode release, not account-specific App Store eligibility. */
  minimumOS?: string;
  selection?: 'xcode' | 'command_line_tools' | 'unknown';
}

export type MachineToolUpdateStatus =
  | 'requested'
  | 'running'
  | 'succeeded'
  /** There was nothing newer. */
  | 'current'
  | 'failed'
  /** The machine did not collect it in time, so it never runs. */
  | 'expired'
  /** The machine began and never said how it ended. */
  | 'lost';

export interface MachineToolUpdate {
  id: string;
  /** What was asked for (`MachineToolAction`). */
  tool: string;
  status: MachineToolUpdateStatus;
  fromVersion: string | null;
  toVersion: string | null;
  /** Why it failed, in the machine's words for it (`packages/vm-agent/internal/machine/host_tools.go`). */
  problem: string | null;
  /** The packages the problem is about. */
  packages: string[];
  requestedAt: string;
  finishedAt: string | null;
}

export interface RequestMachineToolUpdate {
  tool: MachineToolAction;
  /** For a machine with a lock. */
  signature?: MachineSignature;
}

/** What a machine says about its lock. It checks the passkeys itself; SAM only shows this. */
export interface MachineLock {
  /** `broken`: the machine cannot read its lock, and refuses every update until that is repaired. */
  state: 'off' | 'on' | 'broken';
  passkeys: { id: string; name: string; addedAt: string }[];
  /** The machine wants this in the next signature. It counts once. */
  nonce: string | null;
}

/** An assertion of a passkey, each part base64url. */
export interface MachineSignature {
  passkeyId: string;
  authenticatorData: string;
  clientData: string;
  signature: string;
}

/** A new passkey for a machine, signed with the code that the machine's terminal shows. */
export interface MachineLockAnswer {
  /** Made from the code, without giving it away. */
  setupId: string;
  passkeyId: string;
  publicKey: string;
  algorithm: -7 | -257;
  name: string;
  mac: string;
}

export interface MachinesResponse {
  machines: Machine[];
  toolUpdates: {
    /** Whether an administrator lets people update tools from here. */
    enabled: boolean;
    /** Whether this person has a second factor, which every update needs. */
    secondFactor: boolean;
    /** Hours without updates after a change of the second factor, and the end of them if they run. */
    waitHours: number;
    waitUntil: string | null;
  };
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
