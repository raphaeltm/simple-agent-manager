import { VmAgentResponseError } from './vm-agent-response-error';

/**
 * What the agent is told when the VM agent refuses a job. Fixed text only: an upstream message can
 * carry credential material. The keys are the VM agent's codes
 * (packages/vm-agent/internal/server/mcp_secret_exec_policy.go).
 */
export const SECRET_EXEC_FAILURES = {
  invalid_request:
    'the workspace refused the request. Check names, cwd, env and timeoutMs against the tool description.',
  secret_unavailable: 'a selected secret was not available for this session.',
  session_inactive:
    'this agent session is not running in its workspace. Execution never wakes a session.',
  container_changed:
    'the workspace container was replaced after this session started. Start a new chat.',
  container_unavailable:
    'the workspace container could not be reached. Retry shortly; if it continues, start a new chat.',
  workspace_busy: 'this workspace already runs as many commands as it may. Wait for one to finish.',
  node_busy:
    'the machine already runs as many commands as it may, including other workspaces’. Retry shortly.',
  key_conflict: 'this idempotencyKey was already used for a different request. Use a new key.',
  job_not_found: 'this session has no job with that jobId.',
  storage_unavailable: 'the workspace could not read or save the job.',
} as const;
export type SecretExecFailure = keyof typeof SECRET_EXEC_FAILURES;

const isFailure = (code: string | null): code is SecretExecFailure =>
  code !== null && Object.hasOwn(SECRET_EXEC_FAILURES, code);

/** The cause the VM agent named. Agents older than the codes only answer with a status. */
export function secretExecFailure(err: unknown): SecretExecFailure | null {
  if (!(err instanceof VmAgentResponseError)) return null;
  if (isFailure(err.code)) return err.code;
  return err.status === 429 ? 'node_busy' : null;
}

const UNAVAILABLE =
  'Secret execution unavailable: verify the active session, selected names and VM compatibility';

/**
 * The agent's answer to a failed call. `sentJobId` is the job a start sent: when the outcome is
 * unknown (a request that timed out may have been accepted), only this answer can carry its ID.
 */
export function secretExecErrorMessage(err: unknown, sentJobId: string | null): string {
  const failure = secretExecFailure(err);
  const timedOut = err instanceof Error && ['TimeoutError', 'AbortError'].includes(err.name);
  let message = UNAVAILABLE;
  if (failure) message = `Secret execution refused (${failure}): ${SECRET_EXEC_FAILURES[failure]}`;
  else if (timedOut) message = 'Secret execution did not answer in time.';
  if (!sentJobId || !(timedOut || failure === 'storage_unavailable')) return message;
  return `${message} The command may be running or finished. Check exec_with_secrets_status with jobId ${sentJobId} before repeating it.`;
}

/** Safe to log: never the upstream message. */
export function secretExecFailureCause(err: unknown): Record<string, unknown> {
  if (err instanceof VmAgentResponseError) {
    // A node's owner controls this text, so only a known code is repeated.
    return { status: err.status, code: isFailure(err.code) ? err.code : null };
  }
  return { errorName: err instanceof Error ? err.name : typeof err };
}
