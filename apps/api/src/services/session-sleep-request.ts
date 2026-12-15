/** Explicit Sleep runs in NodeLifecycle, outside the browser request lifetime. */
import type { NodeLifecycle } from '../durable-objects/node-lifecycle';
import type { Env } from '../env';
import { parseJsonRecord } from '../lib/runtime-validation';
import { AppError } from '../middleware/error';
import { getNodeAgentRequestTimeoutMs } from './node-agent';
import { SessionSleepError, type SessionSleepErrorKind } from './session-sleep-errors';
import { isSafeSleepDeferral, sleepWorkspaceSession } from './session-sleep-execution';
import type { SleepWorkspaceSessionResult } from './session-sleep-teardown';

export interface SessionSleepRequest {
  nodeId: string;
  workspaceId: string;
  userId: string;
  reason: string;
}

type SessionSleepRequestOutcome =
  | { status: 'completed'; result: SleepWorkspaceSessionResult }
  | { status: 'refused'; kind: SessionSleepErrorKind | null; message: string }
  | {
      status: 'app_error';
      statusCode: number;
      error: string;
      message: string;
      detailsJson: string | null;
    };

/** Called in the receiving DO, never with the HTTP request's ExecutionContext. */
export function runSessionSleepRequest(
  env: Env,
  ctx: Pick<DurableObjectState, 'waitUntil'>,
  input: SessionSleepRequest
): Promise<SessionSleepRequestOutcome> {
  const operation = sleepWorkspaceSession(env, {
    workspaceId: input.workspaceId,
    userId: input.userId,
    reason: input.reason,
    // A user-requested runtime stop keeps its interactive budget; the DO owns
    // this work independently of the shorter browser disconnect grace.
    stopRequestTimeoutMs: getNodeAgentRequestTimeoutMs(env),
  }).then(
    (result): SessionSleepRequestOutcome => ({ status: 'completed', result }),
    (error: unknown): SessionSleepRequestOutcome => {
      // Workers RPC preserves Error name/message, but not custom kind properties.
      // Carry designed refusals as data; unrelated faults still become real 500s.
      if (error instanceof SessionSleepError || isSafeSleepDeferral(error))
        return {
          status: 'refused',
          kind: error instanceof SessionSleepError ? error.kind : null,
          message: error.message,
        };
      if (error instanceof AppError)
        return {
          status: 'app_error',
          statusCode: error.statusCode,
          error: error.error,
          message: error.message,
          // RPC's Serializable type excludes Record<string, unknown>; HTTP error
          // details are JSON too, so carry that same representation explicitly.
          detailsJson: error.details ? JSON.stringify(error.details) : null,
        };
      throw error;
    }
  );
  // durable_object_io_tasks_prevent_eviction keeps this promise alive after the
  // caller goes away (DO retention is up to 15min, versus HTTP's 30s). Snapshot
  // and stop retain their configurable phase bounds and durable failure writes;
  // the existing stopping-claim sweep remains the backstop for an isolate crash.
  ctx.waitUntil(operation.catch(() => undefined));
  return operation;
}

export async function sleepWorkspaceSessionForRequest(
  env: Env,
  input: SessionSleepRequest
): Promise<SleepWorkspaceSessionResult> {
  const lifecycle = env.NODE_LIFECYCLE.get(
    env.NODE_LIFECYCLE.idFromName(input.nodeId)
  ) as DurableObjectStub<NodeLifecycle>;
  const outcome = await lifecycle.sleepWorkspaceSession(input);
  if (outcome.status === 'completed') return outcome.result;
  if (outcome.status === 'app_error')
    throw new AppError(
      outcome.statusCode,
      outcome.error,
      outcome.message,
      outcome.detailsJson ? parseJsonRecord(outcome.detailsJson, 'sleep error details') : undefined
    );
  if (outcome.kind) throw new SessionSleepError(outcome.kind, outcome.message);
  throw new Error(outcome.message);
}
