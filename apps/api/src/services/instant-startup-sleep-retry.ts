/** Hand an ambiguous initial-startup stop to the existing bounded NodeLifecycle queue.
 * Typed ownership is journaled in the exact startup grant before cross-DO I/O.
 */
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import { WORKSPACE_DELETION_QUARANTINE_MESSAGE } from '../durable-objects/node-lifecycle-workspace-deletion-support';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { parsePositiveInt } from '../lib/route-helpers';
import { expectJsonRecord, maybeJsonRecord } from '../lib/runtime-validation';
import {
  loadInstantStartupFailureAgent,
  sameInstantStartupFailureIntentScope,
} from './instant-startup-preservation';
import { getNodeAgentBackgroundRequestTimeoutMs } from './node-agent';
import { persistError } from './observability';
import { withTimeout } from './sandbox';
import { sessionSleepEpisodeConfig, sessionSleepEpisodeTrigger } from './session-sleep-episode';
import {
  DEFAULT_SESSION_SLEEP_RETRY_DELAY_MS,
  sessionLifecycleError,
} from './session-snapshot-artifacts';

export interface StartupSleepRetryScope {
  snapshotGeneration: string | null;
  sleepClaimId: string;
  startupFailureIntentJson: string;
}

interface RetryOwner {
  owner: 'handoff_pending' | 'node_lifecycle' | 'handoff_quarantined';
  snapshotGeneration: string | null;
  sleepClaimId: string;
}

export function startupSleepRetryOwner(json: string | null | undefined): RetryOwner | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    const value = maybeJsonRecord(maybeJsonRecord(parsed)?.sleepRetry);
    if (
      !value ||
      (value.owner !== 'handoff_pending' &&
        value.owner !== 'node_lifecycle' &&
        value.owner !== 'handoff_quarantined') ||
      typeof value.sleepClaimId !== 'string' ||
      !value.sleepClaimId ||
      (value.snapshotGeneration !== null && typeof value.snapshotGeneration !== 'string')
    )
      return null;
    return {
      owner: value.owner,
      sleepClaimId: value.sleepClaimId,
      snapshotGeneration: value.snapshotGeneration,
    };
  } catch {
    return null;
  }
}

export function startupSleepRetryMatches(
  snapshot: schema.SessionSnapshot,
  scope: StartupSleepRetryScope
): boolean {
  const owner = startupSleepRetryOwner(snapshot.startupFailureIntentJson);
  return Boolean(
    owner &&
    owner.owner !== 'handoff_quarantined' &&
    snapshot.startupFailureIntentJson &&
    snapshot.sleepStatus === 'stopping' &&
    !snapshot.sleepingAt &&
    owner.sleepClaimId === scope.sleepClaimId &&
    snapshot.sleepClaimId === scope.sleepClaimId &&
    owner.snapshotGeneration === scope.snapshotGeneration &&
    snapshot.snapshotGeneration === scope.snapshotGeneration &&
    sameInstantStartupFailureIntentScope(
      snapshot.startupFailureIntentJson,
      scope.startupFailureIntentJson
    )
  );
}

export async function handoffInstantStartupSleepRetry(
  env: Env,
  chatSessionId: string,
  expectedClaimId: string
): Promise<boolean> {
  const db = drizzle(env.DATABASE, { schema });
  const snapshot = await db
    .select()
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.chatSessionId, chatSessionId))
    .get();
  if (
    !snapshot?.startupFailureIntentJson ||
    !snapshot.nodeId ||
    !snapshot.workspaceId ||
    snapshot.sleepStatus !== 'stopping' ||
    snapshot.sleepClaimId !== expectedClaimId ||
    snapshot.sleepingAt ||
    !(await loadInstantStartupFailureAgent(env, snapshot))
  )
    return false;
  const existingOwner = startupSleepRetryOwner(snapshot.startupFailureIntentJson);
  if (
    existingOwner &&
    (existingOwner.sleepClaimId !== expectedClaimId ||
      existingOwner.snapshotGeneration !== snapshot.snapshotGeneration)
  )
    return false;
  if (existingOwner?.owner === 'node_lifecycle') return true;
  if (existingOwner?.owner === 'handoff_quarantined') return false;
  const intent = expectJsonRecord(
    JSON.parse(snapshot.startupFailureIntentJson),
    'startup failure intent'
  );
  const pendingJson = JSON.stringify({
    ...intent,
    sleepRetry: {
      owner: 'handoff_pending',
      snapshotGeneration: snapshot.snapshotGeneration,
      sleepClaimId: expectedClaimId,
    },
  });
  const pending = await db
    .update(schema.sessionSnapshots)
    .set({
      startupFailureIntentJson: pendingJson,
      sleepAfter: new Date().toISOString(),
    })
    .where(
      and(
        eq(schema.sessionSnapshots.id, snapshot.id),
        eq(schema.sessionSnapshots.sleepStatus, 'stopping'),
        eq(schema.sessionSnapshots.sleepClaimId, expectedClaimId),
        sql`${schema.sessionSnapshots.startupFailureIntentJson} IS ${snapshot.startupFailureIntentJson}`,
        sql`${schema.sessionSnapshots.snapshotGeneration} IS ${snapshot.snapshotGeneration}`
      )
    )
    .run();
  if (!pending.meta.changes) return false;
  const lifecycle = env.NODE_LIFECYCLE.get(
    env.NODE_LIFECYCLE.idFromName(snapshot.nodeId)
  ) as DurableObjectStub<import('../durable-objects/node-lifecycle').NodeLifecycle>;
  try {
    const scheduled = await withTimeout(
      lifecycle.scheduleStartupSleepRetry(snapshot.nodeId, snapshot.workspaceId, snapshot.userId, {
        snapshotGeneration: snapshot.snapshotGeneration,
        sleepClaimId: expectedClaimId,
        startupFailureIntentJson: pendingJson,
      }),
      getNodeAgentBackgroundRequestTimeoutMs(env),
      'Startup sleep retry handoff timed out'
    );
    if (!scheduled) throw new Error('Startup sleep retry handoff was fenced');
  } catch (error) {
    await recordHandoffFailure(env, snapshot, pendingJson, error);
    throw error;
  }
  const ownedJson = JSON.stringify({
    ...intent,
    sleepRetry: {
      owner: 'node_lifecycle',
      snapshotGeneration: snapshot.snapshotGeneration,
      sleepClaimId: expectedClaimId,
    },
  });
  await db
    .update(schema.sessionSnapshots)
    .set({ startupFailureIntentJson: ownedJson, sleepAfter: null })
    .where(
      and(
        eq(schema.sessionSnapshots.id, snapshot.id),
        eq(schema.sessionSnapshots.sleepStatus, 'stopping'),
        eq(schema.sessionSnapshots.sleepClaimId, expectedClaimId),
        eq(schema.sessionSnapshots.startupFailureIntentJson, pendingJson)
      )
    )
    .run();
  return true;
}

/** Enqueue outages spend the existing episode budget, never a new lifetime clock. */
async function recordHandoffFailure(
  env: Env,
  snapshot: schema.SessionSnapshot,
  pendingJson: string,
  error: unknown
): Promise<void> {
  const failures = (snapshot.sleepEpisodeFailures ?? 0) + 1;
  const trigger = sessionSleepEpisodeTrigger(
    { ...snapshot, sleepEpisodeFailures: failures },
    new Date(),
    sessionSleepEpisodeConfig(env)
  );
  const intent = expectJsonRecord(JSON.parse(pendingJson), 'startup failure intent');
  const retry = startupSleepRetryOwner(pendingJson);
  if (!retry) throw new Error('Startup sleep handoff ownership is unavailable');
  const nextJson = trigger
    ? JSON.stringify({ ...intent, sleepRetry: { ...retry, owner: 'handoff_quarantined' } })
    : pendingJson;
  const retryDelay = parsePositiveInt(
    env.SESSION_SLEEP_RETRY_DELAY_MS,
    DEFAULT_SESSION_SLEEP_RETRY_DELAY_MS
  );
  const reason = sessionLifecycleError(env, `Startup sleep retry handoff failed: ${String(error)}`);
  const updated = await drizzle(env.DATABASE, { schema })
    .update(schema.sessionSnapshots)
    .set({
      startupFailureIntentJson: nextJson,
      sleepEpisodeFailures: failures,
      sleepAfter: trigger ? null : new Date(Date.now() + retryDelay).toISOString(),
      sleepError: reason,
    })
    .where(
      and(
        eq(schema.sessionSnapshots.id, snapshot.id),
        eq(schema.sessionSnapshots.sleepStatus, 'stopping'),
        eq(schema.sessionSnapshots.startupFailureIntentJson, pendingJson),
        sql`${schema.sessionSnapshots.sleepEpisodeFailures} IS ${snapshot.sleepEpisodeFailures}`
      )
    )
    .run();
  if (!updated.meta.changes || !trigger) return;
  log.error('session_sleep.startup_handoff_quarantined', {
    chatSessionId: snapshot.chatSessionId,
    workspaceId: snapshot.workspaceId,
    nodeId: snapshot.nodeId,
    failures,
    trigger,
    action: 'checkpoint_retained_without_compute_release_proof',
  });
  await persistError(
    env.OBSERVABILITY_DATABASE,
    {
      source: 'api',
      level: 'error',
      message: WORKSPACE_DELETION_QUARANTINE_MESSAGE,
      context: { operation: 'startup_sleep_handoff', reason, failures, trigger },
      workspaceId: snapshot.workspaceId,
      nodeId: snapshot.nodeId,
      userId: snapshot.userId,
    },
    env
  ).catch((alertError) =>
    log.error('session_sleep.startup_handoff_alert_failed', { error: String(alertError) })
  );
}
