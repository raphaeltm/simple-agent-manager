/** How long a job may run when the request names no timeout. The VM agent applies the same default. */
export const DEFAULT_SECRET_EXEC_TIMEOUT_MS = 10 * 60 * 1000;

/** Managed runtime env secrets are delivered only to the selected job process. */
export interface SecretExecRequest {
  argv?: string[];
  command?: string;
  shell?: 'bash' | 'sh';
  secretNames: string[];
  /** Mint a provider-neutral identity only for this execution. */
  oidc?: { audience: string };
  /** Mint a GitHub token for the project's repository only for this execution. */
  github?: { access: 'read' | 'write' };
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** How long the call may wait for the command to finish before it answers `running`. */
  waitMs?: number;
  idempotencyKey?: string;
}
export interface SecretExecResult {
  jobId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted';
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  /** A value given to this command was masked. */
  redacted: boolean;
  /** Other text that looks like a credential was masked. Absent from older VM agents. */
  patternRedacted?: boolean;
  truncated: boolean;
  execution: {
    containerId: string;
    user: string;
    cwd: string;
    environmentMode: 'placeholder' | 'legacy';
    secretNames?: string[];
    actorUserId?: string;
    workspaceId?: string;
    agentSessionId?: string;
    projectId?: string;
    taskId?: string;
    commandMode?: 'argv' | 'bash' | 'sh';
    commandFingerprint?: string;
    startedAt?: string;
    completedAt?: string;
  };
}
