import type { Env } from '../env';
import { sameInstantStartupFailureIntentScope } from '../services/instant-startup-preservation';
import { startupSleepRetryOwner } from '../services/instant-startup-sleep-retry';
import { getNodeAgentBackgroundRequestTimeoutMs } from '../services/node-agent';
import { sleepWorkspaceSession } from '../services/session-sleep-execution';
import { loadWorkspaceDeletionSnapshot } from '../services/workspace-deletion';
import { deletionEntryMatchesScheduledIdentity } from './node-lifecycle-workspace-deletion-entry';
import {
  deletionIdentityFromEntry,
  sameDeletionIdentity,
} from './node-lifecycle-workspace-deletion-entry';
import type { PendingWorkspaceDeletion } from './node-lifecycle-workspace-deletion-support';
import {
  type StartupSleepRetryIdentity,
  type WorkspaceDeletionAttemptDispatcher,
  workspaceDeletionMaxResidenceMs,
  workspaceDeletionRetryDelayMs,
} from './node-lifecycle-workspace-deletion-support';

/** A queue entry owns only one captured sleep episode on one runtime incarnation. */
export async function startupSleepRetryMatches(
  env: Env,
  entry: PendingWorkspaceDeletion
): Promise<boolean> {
  const scope = entry.startupSleepRetry;
  const expected = deletionIdentityFromEntry(entry);
  if (!scope || !expected || !entry.chatSessionId || !scope.sleepClaimId) return false;
  const [current, snapshot] = await Promise.all([
    loadWorkspaceDeletionSnapshot(env.DATABASE, entry.workspaceId),
    env.DATABASE.prepare(
      `SELECT startup_failure_intent_json AS intent, snapshot_generation AS generation,
      sleep_claim_id AS claimId, sleep_status AS status FROM session_snapshots
      WHERE chat_session_id = ? AND workspace_id = ? AND node_id = ? AND user_id = ?`
    )
      .bind(entry.chatSessionId, entry.workspaceId, entry.nodeId, entry.userId)
      .first<{
        intent: string | null;
        generation: string | null;
        claimId: string | null;
        status: string;
      }>(),
  ]);
  const owner = startupSleepRetryOwner(snapshot?.intent);
  return Boolean(
    owner &&
    ['handoff_pending', 'node_lifecycle'].includes(owner.owner) &&
    owner.snapshotGeneration === scope.snapshotGeneration &&
    owner.sleepClaimId === scope.sleepClaimId &&
    current &&
    sameDeletionIdentity(current, expected) &&
    current.chatSessionId === entry.chatSessionId &&
    snapshot &&
    snapshot.status === 'stopping' &&
    snapshot.generation === scope.snapshotGeneration &&
    snapshot.claimId === scope.sleepClaimId &&
    sameInstantStartupFailureIntentScope(snapshot.intent, scope.startupFailureIntentJson)
  );
}

/** Uses canonical sleep finalization; never writes deletion proof or retires the wake target. */
export async function runStartupSleepRetry(
  env: Env,
  entry: PendingWorkspaceDeletion
): Promise<void> {
  const scope = entry.startupSleepRetry;
  if (!scope || !(await startupSleepRetryMatches(env, entry))) return;
  await sleepWorkspaceSession(env, {
    workspaceId: entry.workspaceId,
    userId: entry.userId,
    reason: 'Startup failure sleep retry',
    sleepClaimId: scope.sleepClaimId,
    startupSleepRetry: scope,
    stopRequestTimeoutMs: getNodeAgentBackgroundRequestTimeoutMs(env),
  });
}

/** Journal one exact scoped sleep in the existing deletion queue/index, without deletion authority. */
export async function scheduleStartupSleepRetry(input: {
  env: Env;
  storage: DurableObjectStorage;
  nodeId: string;
  workspaceId: string;
  userId: string;
  scope: StartupSleepRetryIdentity;
  warmAlarmTime: () => Promise<number | null>;
  persist: (
    tx: DurableObjectTransaction,
    key: string,
    entry: PendingWorkspaceDeletion,
    warm: number | null,
    now: number
  ) => Promise<void>;
}): Promise<boolean> {
  const { env, storage, nodeId, workspaceId, userId, scope } = input;
  const identity = await loadWorkspaceDeletionSnapshot(env.DATABASE, workspaceId);
  if (
    !identity ||
    identity.nodeId !== nodeId ||
    identity.userId !== userId ||
    identity.nodeRuntime !== 'cf-container' ||
    identity.nodeUserId !== userId ||
    !identity.nodeRuntimeIncarnationId ||
    !identity.chatSessionId
  )
    return false;
  const key = `ws-delete:${workspaceId}`;
  const now = Date.now();
  const entry: PendingWorkspaceDeletion = {
    ...identity,
    nodeId,
    operation: 'startup_sleep',
    startupSleepRetry: scope,
    deleteAt: now + workspaceDeletionRetryDelayMs(env, 1),
    firstScheduledAt: now,
    attemptCount: 0,
    claimId: crypto.randomUUID(),
  };
  if (!(await startupSleepRetryMatches(env, entry))) return false;
  const warmAlarmTime = await input.warmAlarmTime();
  return storage.transaction(async (transaction) => {
    const existing = await transaction.get<PendingWorkspaceDeletion>(key);
    if (existing) {
      // Replayed handoffs must not reset attempts, deadline or operator quarantine.
      return (
        existing.operation === 'startup_sleep' &&
        existing.startupSleepRetry?.snapshotGeneration === scope.snapshotGeneration &&
        existing.startupSleepRetry?.sleepClaimId === scope.sleepClaimId &&
        deletionEntryMatchesScheduledIdentity(existing, identity) &&
        !existing.deadLetteredAt
      );
    }
    await input.persist(transaction, key, entry, warmAlarmTime, now);
    return true;
  });
}

export async function processStartupSleepRetry(input: {
  env: Env;
  key: string;
  entry: PendingWorkspaceDeletion;
  now: number;
  dispatch: WorkspaceDeletionAttemptDispatcher;
  claim: (
    expected: PendingWorkspaceDeletion,
    claimed: PendingWorkspaceDeletion
  ) => Promise<boolean>;
  remove: (claimId: string | null) => Promise<void>;
  quarantine: (claimId: string | null, reason: string) => Promise<void>;
  update: (claimId: string, update: Partial<PendingWorkspaceDeletion>) => Promise<boolean>;
  recalculate: () => Promise<void>;
}): Promise<void> {
  const { env, entry, now, dispatch } = input;
  if (!(await startupSleepRetryMatches(env, entry))) {
    await input.remove(entry.claimId ?? null);
    return;
  }
  if (now - (entry.firstScheduledAt ?? now) >= workspaceDeletionMaxResidenceMs(env)) {
    dispatch(
      input.quarantine(entry.claimId ?? null, 'maximum startup sleep retry residence exceeded')
    );
    return;
  }
  const attempt = (entry.attemptCount ?? 0) + 1;
  const claimId = crypto.randomUUID();
  const claimed = {
    ...entry,
    attemptCount: attempt,
    claimId,
    lastAttemptAt: now,
    deleteAt: now + workspaceDeletionRetryDelayMs(env, attempt),
  };
  if (!(await input.claim(entry, claimed))) return;
  dispatch(
    (async () => {
      try {
        await runStartupSleepRetry(env, claimed);
        await input.remove(claimId);
      } catch (error) {
        await input.update(claimId, {
          lastError: error instanceof Error ? error.message : String(error),
          deleteAt: Date.now() + workspaceDeletionRetryDelayMs(env, attempt),
        });
      } finally {
        await input.recalculate();
      }
    })()
  );
}

export async function getWorkspaceDeletionAttemptState(
  storage: DurableObjectStorage,
  workspaceId: string
): Promise<{ pending: boolean; attemptStarted: boolean }> {
  const entry = await storage.get<PendingWorkspaceDeletion>(`ws-delete:${workspaceId}`);
  return {
    pending: Boolean(entry),
    attemptStarted: Boolean((entry?.attemptCount ?? 0) > 0 || entry?.lastAttemptAt != null),
  };
}
