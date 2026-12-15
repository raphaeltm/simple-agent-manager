/**
 * The teardown half of a session sleep: release the live runtime once a sleep
 * claim has crossed its point of no return (`stopping`), and the cleanup that
 * follows. Shared by the full-snapshot sleep (`session-sleep-execution.ts`) and
 * the bounded fallback sleep (`session-sleep-fallback.ts`) so both release a
 * workspace through the same idempotent lifecycle. Split out of
 * `session-sleep-execution.ts` (`.claude/rules/18-file-size-limits.md`).
 */
import { and, desc, eq, exists, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { expectJsonRecord } from '../lib/runtime-validation';
import { ulid } from '../lib/ulid';
import { loadInstantStartupFailureAgent } from './instant-startup-preservation';
import { NodeAgentHttpError, stopWorkspaceOnNode } from './node-agent';
import { handOffEmptyWorkspaceNode } from './node-warm-handoff';
import * as projectDataService from './project-data';
import { finishConfirmedSleepAttention } from './session-sleep-attention';
import { finishSleepingWorkspaceComputeCleanup } from './session-sleep-cleanup';
import { sessionSleepDeferralReason, sleepTeardownSafetyGate } from './session-sleep-eligibility';
import { sleptFallbackRecord } from './session-sleep-episode';
import { SessionSleepError } from './session-sleep-errors';
import type { SleepRequirement } from './session-sleep-requirement';
import {
  assertSleepRuntimeIdentity,
  sessionSleepRuntimeChanged,
  SessionSleepRuntimeChangedError,
  sleepFinalizationClaim,
  sleepRuntimeIdentity,
} from './session-sleep-runtime-identity';
import type { SleepWorkspace } from './session-sleep-workspace';
import {
  finalizeSessionSnapshotSleeping,
  getRestorableSessionSnapshot,
  isSessionSnapshotSleepReleasable,
} from './session-snapshots';
import { sleepVmAgentContainer } from './vm-agent-container';

export interface SleepWorkspaceSessionResult {
  status: 'sleeping';
  workspaceId: string;
  chatSessionId: string;
  snapshotExpiresAt: string;
}

export { loadSleepWorkspace, type SleepWorkspace } from './session-sleep-workspace';

// handleStopWorkspace in packages/vm-agent/internal/server/workspaces.go emits
// this response; TestWorkspaceStopAlreadyStoppedResponseContract pins its JSON.
function workspaceStopAlreadyConfirmed(error: unknown): boolean {
  if (!(error instanceof NodeAgentHttpError) || error.statusCode !== 409) return false;
  try {
    const body: unknown = JSON.parse(error.responseBody);
    return (
      !!body &&
      typeof body === 'object' &&
      'message' in body &&
      body.message === 'Workspace cannot be stopped from current state: stopped'
    );
  } catch {
    return false;
  }
}

/** The workspace's latest agent session that a sleep can snapshot and stop. */
export async function loadResumableAgentSession(
  db: ReturnType<typeof drizzle<typeof schema>>,
  workspaceId: string
): Promise<{ id: string; agentType: string | null }> {
  const [agentSession] = await db
    .select({ id: schema.agentSessions.id, agentType: schema.agentSessions.agentType })
    .from(schema.agentSessions)
    .where(
      and(
        eq(schema.agentSessions.workspaceId, workspaceId),
        inArray(schema.agentSessions.status, ['running', 'recovery', 'sleeping'])
      )
    )
    .orderBy(desc(schema.agentSessions.createdAt))
    .limit(1);
  if (!agentSession) {
    throw new SessionSleepError('no_agent_session', 'Workspace has no resumable agent session');
  }
  return agentSession;
}

export async function scheduleSleepingWorkspaceDeletion(
  env: Env,
  workspace: SleepWorkspace,
  logEvent: string
): Promise<void> {
  if (workspace.nodeRuntime === 'cf-container') return;
  const stub = env.NODE_LIFECYCLE.get(env.NODE_LIFECYCLE.idFromName(workspace.nodeId));
  await (stub as unknown as import('../durable-objects/node-lifecycle').NodeLifecycle)
    // A verified sleeping source must release its bytes before replacement can
    // wake. The queue still verifies preservation and every deletion fence;
    // delaying it by the ordinary stopped-workspace TTL only delays wake.
    .scheduleWorkspaceDeletion(workspace.nodeId, workspace.id, workspace.userId, {
      retryAfterMs: 0,
    })
    .catch((error) => {
      log.warn(logEvent, {
        workspaceId: workspace.id,
        nodeId: workspace.nodeId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

export async function finishSleepComputeCleanup(
  db: ReturnType<typeof drizzle<typeof schema>>,
  env: Env,
  workspace: SleepWorkspace
): Promise<void> {
  // Instant is released by completeSleepTeardown's exact-owned transaction.
  // Generic task cleanup re-reads the same IDs and could act on an in-place wake.
  if (workspace.nodeRuntime === 'cf-container') return;
  await finishSleepingWorkspaceComputeCleanup(db, env, {
    workspaceId: workspace.id,
    taskId: workspace.taskId ?? null,
    warmNodeTimeoutMs: workspace.warmNodeTimeoutMs ?? null,
  });
  await handOffEmptyWorkspaceNode(env, {
    nodeId: workspace.nodeId,
    expectedUserId: workspace.userId,
    warmTimeoutOverrideMs: workspace.warmNodeTimeoutMs ?? null,
    reason: 'session_sleep',
  });
}

export async function ensureProjectDataSleeping(
  env: Env,
  workspace: SleepWorkspace,
  claimId?: string,
  allowFailedStartup = false
): Promise<void> {
  const chatSession = await projectDataService.getSession(
    env,
    workspace.projectId,
    workspace.chatSessionId
  );
  await assertSleepRuntimeIdentity(env, workspace);
  if (!chatSession) throw new Error('ProjectData chat session is missing');
  if (chatSession.status === 'sleeping') return;
  const slept = await projectDataService.sleepSession(
    env,
    workspace.projectId,
    workspace.chatSessionId,
    ...(claimId
      ? ([
          {
            ...(allowFailedStartup && chatSession.status === 'failed' ? { failedOnly: true } : {}),
            runtimeGuard: {
              ...(allowFailedStartup ? { allowFailedStartup: true } : {}),
              projectId: workspace.projectId,
              userId: workspace.userId,
              workspaceId: workspace.id,
              nodeId: workspace.nodeId,
              evictionGeneration: workspace.evictionGeneration ?? null,
              claimId,
            },
          },
        ] as const)
      : ([] as const))
  );
  if (slept) return;
  if (claimId) throw new SessionSleepRuntimeChangedError();
  const repaired = await projectDataService.getSession(
    env,
    workspace.projectId,
    workspace.chatSessionId
  );
  if (repaired?.status !== 'sleeping') {
    throw new Error('ProjectData refused the durable sleeping transition');
  }
}

export async function completeSleepTeardown(
  env: Env,
  workspace: SleepWorkspace,
  agentSession: { id: string },
  claimId: string,
  verified: Awaited<ReturnType<typeof getRestorableSessionSnapshot>>,
  options: { fallback?: boolean; requestTimeoutMs?: number; requirement?: SleepRequirement } = {}
) {
  const db = drizzle(env.DATABASE, { schema });
  if (verified?.startupFailureIntentJson && options.fallback)
    throw new Error(
      'Startup preservation requires a complete held-fence checkpoint; lossy fallback is forbidden'
    );
  await assertSleepRuntimeIdentity(env, workspace);
  const activity = await projectDataService.getSessionState(
    env,
    workspace.projectId,
    agentSession.id
  );
  const safe = await sleepTeardownSafetyGate(env, workspace, options.requirement)(activity);
  if (!safe.idle) throw new Error(sessionSleepDeferralReason(safe, activity));
  if (verified?.startupFailureIntentJson && !(await loadInstantStartupFailureAgent(env, verified)))
    throw new Error('Startup preservation runtime changed or sibling agent is retained');

  // `stopping` is durable before this I/O. An interrupted or ambiguous stop
  // is retried forward; it is never rolled back to a deliverable active chat.
  if (workspace.nodeRuntime === 'cf-container') {
    if (verified?.startupFailureIntentJson) {
      const startupIntent = expectJsonRecord(
        JSON.parse(verified.startupFailureIntentJson),
        'startup sleep intent'
      );
      if (typeof startupIntent.nodeRuntimeIncarnationId !== 'string')
        throw new Error('Startup sleep runtime incarnation is unavailable');
      const manifest = expectJsonRecord(
        JSON.parse(verified.manifestJson ?? '{}'),
        'startup snapshot manifest'
      );
      if (
        typeof manifest.workspaceMutationFenceId !== 'string' ||
        !manifest.workspaceMutationFenceId ||
        !verified.agentSessionId
      )
        throw new Error('Startup snapshot has no held workspace mutation fence');
      await sleepVmAgentContainer(env, workspace.nodeId, {
        requestTimeoutMs: options.requestTimeoutMs,
        startupScope: {
          workspaceId: workspace.id,
          agentSessionId: verified.agentSessionId,
          workspaceMutationFenceId: manifest.workspaceMutationFenceId,
          userId: workspace.userId,
          nodeRuntimeIncarnationId: startupIntent.nodeRuntimeIncarnationId,
          workspaceGeneration: workspace.evictionGeneration ?? null,
          snapshotGeneration: verified.snapshotGeneration,
          sleepClaimId: claimId,
          startupFailureIntentJson: verified.startupFailureIntentJson,
        },
      });
    } else
      await sleepVmAgentContainer(env, workspace.nodeId, {
        requestTimeoutMs: options.requestTimeoutMs,
      });
  } else {
    try {
      await stopWorkspaceOnNode(workspace.nodeId, workspace.id, env, workspace.userId, {
        expectedEvictionGeneration: workspace.evictionGeneration ?? '',
        requestTimeoutMs: options.requestTimeoutMs,
        beforeExternalMutation: () => assertSleepRuntimeIdentity(env, workspace),
      });
    } catch (error) {
      // A lost stop response is retried against the same workspace. Only the
      // runtime's exact terminal-state response confirms that retry succeeded.
      if (sessionSleepRuntimeChanged(error)) throw new SessionSleepRuntimeChangedError();
      if (!workspaceStopAlreadyConfirmed(error)) throw error;
    }
  }

  // Publish sleeping only after the runtime has acknowledged its stop. The
  // durable stopping claim already fences prompt delivery during the gap.
  await ensureProjectDataSleeping(
    env,
    workspace,
    claimId,
    Boolean(verified?.startupFailureIntentJson)
  );

  const now = new Date().toISOString();
  const finalizationClaim = sleepFinalizationClaim(workspace, claimId, verified);
  const confirmedRuntime = and(
    finalizationClaim,
    exists(
      db
        .select({ id: schema.workspaces.id })
        .from(schema.workspaces)
        .where(and(sleepRuntimeIdentity(workspace), eq(schema.workspaces.status, 'sleeping')))
    )
  );
  const workspaceSleeping = db
    .update(schema.workspaces)
    .set({ status: 'sleeping', errorMessage: null, updatedAt: now })
    .where(
      and(
        sleepRuntimeIdentity(workspace),
        finalizationClaim,
        inArray(schema.workspaces.status, ['running', 'recovery', 'sleeping', 'stopped'])
      )
    );
  const agentSleeping = db
    .update(schema.agentSessions)
    .set({ status: 'sleeping', errorMessage: null, updatedAt: now })
    .where(and(eq(schema.agentSessions.id, agentSession.id), confirmedRuntime));
  // Instant wakes its existing runtime in place and keeps the task active.
  // Only VM recovery reactivates a sleeping task through TaskRunner.
  const taskSleeping =
    workspace.nodeRuntime !== 'cf-container' && workspace.taskId
      ? db
          .update(schema.tasks)
          .set({
            status: 'sleeping',
            executionStep: null,
            errorMessage: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.tasks.id, workspace.taskId),
              confirmedRuntime,
              inArray(schema.tasks.status, ['queued', 'delegated', 'in_progress', 'sleeping'])
            )
          )
      : null;
  // Capture the previous status in the same transaction before updating it.
  // The predicate excludes already-sleeping and terminal rows so retries neither
  // duplicate events nor invent a transition for completed conversations.
  const taskSleepEvent =
    taskSleeping && workspace.taskId
      ? db.insert(schema.taskStatusEvents).select(
          db
            .select({
              id: sql<string>`${ulid()}`.as('id'),
              taskId: schema.tasks.id,
              fromStatus: schema.tasks.status,
              toStatus: sql<string>`'sleeping'`.as('to_status'),
              actorType: sql<string>`'system'`.as('actor_type'),
              actorId: sql<string | null>`NULL`.as('actor_id'),
              reason: sql<string>`'VM conversation sleep completed'`.as('reason'),
              createdAt: sql<string>`${now}`.as('created_at'),
            })
            .from(schema.tasks)
            .where(
              and(
                eq(schema.tasks.id, workspace.taskId),
                confirmedRuntime,
                inArray(schema.tasks.status, ['queued', 'delegated', 'in_progress'])
              )
            )
        )
      : null;
  let workspaceChanges: number;
  if (workspace.nodeRuntime === 'cf-container') {
    const nodeSleeping = db
      .update(schema.nodes)
      .set({
        status: 'sleeping',
        healthStatus: 'unhealthy',
        errorMessage: null,
        updatedAt: now,
        cleanupBlockedSince: null,
        cleanupBlockedReason: null,
        cleanupBlockedAlertedAt: null,
      })
      .where(and(eq(schema.nodes.id, workspace.nodeId), confirmedRuntime));
    const usageEnded = db
      .update(schema.computeUsage)
      .set({ endedAt: now })
      .where(
        and(
          eq(schema.computeUsage.workspaceId, workspace.id),
          sql`${schema.computeUsage.endedAt} IS NULL`,
          confirmedRuntime
        )
      );
    const result = await db.batch([workspaceSleeping, agentSleeping, nodeSleeping, usageEnded]);
    workspaceChanges = result[0].meta.changes ?? 0;
  } else if (taskSleeping && taskSleepEvent) {
    const result = await db.batch([workspaceSleeping, agentSleeping, taskSleepEvent, taskSleeping]);
    workspaceChanges = result[0].meta.changes ?? 0;
  } else {
    const result = await db.batch([workspaceSleeping, agentSleeping]);
    workspaceChanges = result[0].meta.changes ?? 0;
  }
  if (!workspaceChanges) throw new SessionSleepRuntimeChangedError();
  const sleepWarning = options.fallback
    ? `Workspace slept through the bounded sleep fallback (conversation and available backups, snapshot ${verified?.status ?? 'unknown'}/${verified?.degradation ?? 'unknown'})`
    : verified?.status === 'degraded'
      ? `Workspace slept with degraded snapshot (${verified.degradation})`
      : null;
  const finalized = await finalizeSessionSnapshotSleeping(
    db,
    env,
    workspace.chatSessionId,
    claimId,
    new Date(),
    {
      sleepWarning,
      expectedGeneration: verified?.snapshotGeneration ?? undefined,
      fallback: options.fallback ?? false,
      runtimeGuard: confirmedRuntime,
    }
  );
  if (!finalized) {
    await assertSleepRuntimeIdentity(env, workspace);
    const snapshot = await getRestorableSessionSnapshot(db, workspace.chatSessionId);
    if (!snapshot?.sleepingAt || snapshot.sleepStatus !== 'sleeping') {
      throw new Error('Verified snapshot lost availability before sleep commit');
    }
  }
  const completed = await getRestorableSessionSnapshot(db, workspace.chatSessionId);
  if (!completed?.sleepingAt || completed.sleepStatus !== 'sleeping') {
    throw new Error('Workspace sleep finalization was not durably verified');
  }
  await finishConfirmedSleepAttention(
    env,
    workspace.projectId,
    workspace.chatSessionId,
    workspace.id
  );
  return completed;
}

export async function finishAlreadySleeping(
  db: ReturnType<typeof drizzle<typeof schema>>,
  env: Env,
  workspace: SleepWorkspace,
  snapshot: Awaited<ReturnType<typeof getRestorableSessionSnapshot>>
): Promise<SleepWorkspaceSessionResult | null> {
  if (
    workspace.status === 'sleeping' &&
    snapshot &&
    (isSessionSnapshotSleepReleasable(snapshot) || sleptFallbackRecord(snapshot)) &&
    snapshot.sleepStatus === 'sleeping' &&
    snapshot.sleepingAt
  ) {
    // Instant can already be awake again by this retry. Its original owner
    // committed ProjectData before physical stop; do not replay a new sleep.
    if (workspace.nodeRuntime !== 'cf-container')
      await projectDataService.sleepSession(env, workspace.projectId, workspace.chatSessionId);
    await finishConfirmedSleepAttention(
      env,
      workspace.projectId,
      workspace.chatSessionId,
      workspace.id
    );
    await scheduleSleepingWorkspaceDeletion(
      env,
      workspace,
      'session_sleep.workspace_deletion_reschedule_failed'
    );
    await finishSleepComputeCleanup(db, env, workspace);
    return {
      status: 'sleeping',
      workspaceId: workspace.id,
      chatSessionId: workspace.chatSessionId,
      snapshotExpiresAt: snapshot.expiresAt,
    };
  }
  return null;
}

export async function finishSleepCleanup(
  db: ReturnType<typeof drizzle<typeof schema>>,
  env: Env,
  workspace: SleepWorkspace,
  agentSession: { id: string },
  verified: NonNullable<Awaited<ReturnType<typeof getRestorableSessionSnapshot>>>,
  reason: string
): Promise<SleepWorkspaceSessionResult> {
  const acpSession = await projectDataService
    .getAcpSession(env, workspace.projectId, agentSession.id)
    .catch(() => null);
  // Instant wakes this ACP ID in place. Like the DO's idle-sleep path, leave
  // its retained ACP mirror alone; a delayed interruption could hit the successor.
  if (workspace.nodeRuntime !== 'cf-container' && acpSession?.status === 'running') {
    await projectDataService
      .transitionAcpSession(env, workspace.projectId, agentSession.id, 'interrupted', {
        actorType: 'system',
        actorId: null,
        reason: `Session sleeping: ${reason}`,
      })
      .catch((error) => {
        log.warn('session_sleep.acp_transition_failed', {
          workspaceId: workspace.id,
          agentSessionId: agentSession.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  await scheduleSleepingWorkspaceDeletion(
    env,
    workspace,
    'session_sleep.workspace_deletion_schedule_failed'
  );
  await finishSleepComputeCleanup(db, env, workspace);

  log.info('session_sleep.completed', {
    workspaceId: workspace.id,
    chatSessionId: workspace.chatSessionId,
    nodeId: workspace.nodeId,
    runtime: workspace.nodeRuntime,
    expiresAt: verified.expiresAt,
    snapshotStatus: verified.status,
    snapshotDegradation: verified.degradation,
    reason: reason,
  });
  return {
    status: 'sleeping',
    workspaceId: workspace.id,
    chatSessionId: workspace.chatSessionId,
    snapshotExpiresAt: verified.expiresAt,
  };
}
