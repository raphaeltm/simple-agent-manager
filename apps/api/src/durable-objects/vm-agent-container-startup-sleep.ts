/** Scoped startup sleep fence. SDK stop sends SIGTERM; only !running proves release. */
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { maybeJsonRecord } from '../lib/runtime-validation';
import {
  loadInstantStartupFailureAgent,
  sameInstantStartupFailureIntentScope,
} from '../services/instant-startup-preservation';
import { signNodeManagementToken } from '../services/jwt';

export const STARTUP_SLEEP_STOP_KEY = 'startupSleepStop';
export interface VmAgentContainerStartupSleepScope {
  workspaceId: string;
  agentSessionId: string;
  workspaceMutationFenceId: string;
  userId: string;
  nodeRuntimeIncarnationId: string;
  workspaceGeneration: string | null;
  snapshotGeneration: string | null;
  sleepClaimId: string;
  startupFailureIntentJson: string;
}
export interface StartupSleepStopInput {
  scope: VmAgentContainerStartupSleepScope;
  deadlineAt: number;
}

export async function assertStartupSleepAdmission(storage: DurableObjectStorage): Promise<void> {
  if (await storage.get(STARTUP_SLEEP_STOP_KEY))
    throw new Error('Startup sleep stop is awaiting confirmed container release');
}

export async function stopContainerForStartupSleep(input: {
  env: Env;
  storage: DurableObjectStorage;
  expected: StartupSleepStopInput;
  nodeId: string;
  workspaceId: string;
  isRunning: () => boolean;
  stop: () => Promise<void>;
  endActiveWork: () => Promise<void>;
  clearRecovery: () => Promise<void>;
  verifyMutationFence: (
    scope: VmAgentContainerStartupSleepScope,
    deadlineAt: number
  ) => Promise<void>;
}): Promise<void> {
  const { scope, deadlineAt } = input.expected;
  if (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt)
    throw new Error('Startup container sleep deadline expired before admission');
  if (
    scope.workspaceId !== input.workspaceId ||
    !scope.sleepClaimId ||
    !scope.agentSessionId ||
    !scope.workspaceMutationFenceId ||
    !scope.snapshotGeneration ||
    !scope.nodeRuntimeIncarnationId
  )
    throw new Error('Startup container sleep identity changed');
  const snapshot = await drizzle(input.env.DATABASE, { schema })
    .select()
    .from(schema.sessionSnapshots)
    .where(
      and(
        eq(schema.sessionSnapshots.workspaceId, scope.workspaceId),
        eq(schema.sessionSnapshots.nodeId, input.nodeId),
        eq(schema.sessionSnapshots.userId, scope.userId),
        eq(schema.sessionSnapshots.sleepClaimId, scope.sleepClaimId)
      )
    )
    .get();
  if (
    !snapshot ||
    snapshot.nodeId !== input.nodeId ||
    snapshot.agentSessionId !== scope.agentSessionId ||
    snapshot.userId !== scope.userId ||
    snapshot.sleepStatus !== 'stopping' ||
    snapshot.sleepClaimId !== scope.sleepClaimId ||
    snapshot.snapshotGeneration !== scope.snapshotGeneration ||
    !sameInstantStartupFailureIntentScope(
      snapshot.startupFailureIntentJson,
      scope.startupFailureIntentJson
    ) ||
    !(await loadInstantStartupFailureAgent(input.env, snapshot))
  )
    throw new Error('Startup container sleep claim changed');
  const manifest = maybeJsonRecord(JSON.parse(snapshot.manifestJson ?? '{}') as unknown);
  if (manifest?.workspaceMutationFenceId !== scope.workspaceMutationFenceId)
    throw new Error('Startup container sleep mutation fence changed');
  const grant = maybeJsonRecord(JSON.parse(scope.startupFailureIntentJson) as unknown);
  if (
    !grant ||
    grant.nodeRuntimeIncarnationId !== scope.nodeRuntimeIncarnationId ||
    grant.workspaceGeneration !== (scope.workspaceGeneration ?? '')
  )
    throw new Error('Startup container sleep runtime changed');
  const existing =
    await input.storage.get<VmAgentContainerStartupSleepScope>(STARTUP_SLEEP_STOP_KEY);
  if (
    existing &&
    (existing.workspaceMutationFenceId !== scope.workspaceMutationFenceId ||
      existing.agentSessionId !== scope.agentSessionId ||
      existing.sleepClaimId !== scope.sleepClaimId ||
      existing.snapshotGeneration !== scope.snapshotGeneration ||
      !sameInstantStartupFailureIntentScope(
        existing.startupFailureIntentJson,
        scope.startupFailureIntentJson
      ))
  )
    throw new Error('Another startup container sleep owns the pending stop');
  await input.storage.put(STARTUP_SLEEP_STOP_KEY, scope);
  await input.storage.put('lifecycleStatus', 'sleep-preparing');
  await input.clearRecovery();
  await input.endActiveWork();
  // No accepted stop can signal after its caller deadline while waiting on the mutex.
  if (Date.now() >= deadlineAt)
    throw new Error('Startup container sleep deadline expired before signal');
  if (input.isRunning()) {
    await input.verifyMutationFence(scope, deadlineAt);
    if (Date.now() >= deadlineAt)
      throw new Error('Startup container sleep deadline expired before signal');
    await input.stop();
  }
  if (input.isRunning()) throw new Error('Startup container stop is awaiting confirmed release');
  await input.storage.put('lifecycleStatus', 'sleeping');
  await input.storage.delete(STARTUP_SLEEP_STOP_KEY);
}

/** Direct TCP only: verifying a stop capability must never wake compute. */
export async function verifyStartupSleepMutationFence(input: {
  env: Env;
  nodeId: string;
  port: number;
  scope: VmAgentContainerStartupSleepScope;
  deadlineAt: number;
  fetch: (request: Request) => Promise<Response>;
}): Promise<void> {
  const { token } = await signNodeManagementToken(
    input.scope.userId,
    input.nodeId,
    input.scope.workspaceId,
    input.env
  );
  const remainingMs = input.deadlineAt - Date.now();
  if (remainingMs <= 0) throw new Error('Startup mutation fence verification deadline expired');
  const response = await input.fetch(
    new Request(
      `http://localhost:${input.port}/workspaces/${encodeURIComponent(input.scope.workspaceId)}/agent-sessions/${encodeURIComponent(input.scope.agentSessionId)}/preservation-fence/verify`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-SAM-Node-Id': input.nodeId,
          'X-SAM-Workspace-Id': input.scope.workspaceId,
        },
        body: JSON.stringify({
          mutationFenceId: input.scope.workspaceMutationFenceId,
          snapshotGeneration: input.scope.snapshotGeneration,
        }),
        signal: AbortSignal.timeout(remainingMs),
      }
    )
  );
  if (!response.ok)
    throw new Error(`Startup workspace mutation fence is not held (${response.status})`);
}
