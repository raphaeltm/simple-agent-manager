import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import { loadInstantStartupFailureAgent } from './instant-startup-preservation';
import {
  handoffInstantStartupSleepRetry,
  startupSleepRetryMatches,
  startupSleepRetryOwner,
  type StartupSleepRetryScope,
} from './instant-startup-sleep-retry';
import { getNodeAgentBackgroundRequestTimeoutMs } from './node-agent';
import * as projectDataService from './project-data';
import {
  sessionSleepDeferralReason,
  sleepStateChanged,
  sleepTeardownSafetyGate,
} from './session-sleep-eligibility';
import {
  isBlockedSleepEpisode,
  serializeSessionSleepFallbackRecord,
  sessionSleepEpisodeConfig,
  sessionSleepEpisodeTrigger,
} from './session-sleep-episode';
import { SessionSleepError, snapshotExceedsSizeLimit } from './session-sleep-errors';
import { persistSessionSleepFallbackNotice } from './session-sleep-fallback-notices';
import { askAgentBeforeSleep, SleepQuestionAskedError } from './session-sleep-question';
import { confirmSessionSleepFallbackStopping } from './session-sleep-recovery-point';
import { endAgentTurnForRequiredSleep } from './session-sleep-required-turn-end';
import {
  isPersonRequiredSleepEpisode,
  resolveSleepRequirement,
  type SleepRequirement,
} from './session-sleep-requirement';
import {
  sessionSleepRuntimeChanged,
  SessionSleepRuntimeChangedError,
} from './session-sleep-runtime-identity';
import { waitForFinalSessionSnapshot } from './session-sleep-snapshot-wait';
import {
  completeSleepTeardown,
  finishAlreadySleeping,
  finishSleepCleanup,
  loadResumableAgentSession,
  loadSleepWorkspace,
  type SleepWorkspace,
  type SleepWorkspaceSessionResult,
} from './session-sleep-teardown';
import { WORKSPACE_CANNOT_SLEEP_FROM_STATUS_PREFIX } from './session-sleep-workspace';
import { sanitizeSessionLifecycleMessage } from './session-snapshot-persistence';
import {
  beginSessionSnapshotStopping,
  claimSessionSnapshotSleep,
  deferSessionSnapshotStopping,
  ensureSessionSnapshotForSleep,
  failSessionSnapshotSleepBeforeTeardown,
  getRestorableSessionSnapshot,
  isSessionSnapshotSleepReleasable,
  verifySessionSnapshotArtifactsForSleep,
} from './session-snapshots';

export type { SleepWorkspaceSessionResult } from './session-sleep-teardown';

/** Something newer, a message or another save, took the sleep back. Nothing was stopped. */
const SLEEP_CLAIM_CANCELLED =
  'Sleep was cancelled because this chat was used or saved again in the meantime. Try again when it is idle.';

async function verifyAndBeginSleepTeardown(
  env: Env,
  workspace: SleepWorkspace,
  agentSession: { id: string; agentType: string | null },
  claimId: string,
  requirement: SleepRequirement,
  freshHarnessExpected = false
) {
  const db = drizzle(env.DATABASE, { schema });
  const stateBefore = await projectDataService.getSessionState(
    env,
    workspace.projectId,
    agentSession.id
  );
  const classifyGate = sleepTeardownSafetyGate(env, workspace, requirement);
  // A required sleep has already ended the turn; an unknown state must not block it.
  const stateMissingBlocks = requirement !== 'required';
  const idlenessBefore = await classifyGate(stateBefore);
  if ((!stateBefore && stateMissingBlocks) || !idlenessBefore.idle) {
    throw new Error(sessionSleepDeferralReason(idlenessBefore, stateBefore));
  }
  const acpSessionBefore = await projectDataService
    .getAcpSession(env, workspace.projectId, agentSession.id)
    .catch(() => null);

  const finalGeneration = await waitForFinalSessionSnapshot(db, env, {
    nodeId: workspace.nodeId,
    workspaceId: workspace.id,
    agentSessionId: agentSession.id,
    chatSessionId: workspace.chatSessionId,
    runtime: workspace.nodeRuntime,
    agentType: agentSession.agentType ?? undefined,
    acpSessionId: typeof acpSessionBefore?.id === 'string' ? acpSessionBefore.id : undefined,
    userId: workspace.userId,
    ...(freshHarnessExpected ? { freshHarnessExpected: true } : {}),
  });

  const verified = await getRestorableSessionSnapshot(db, workspace.chatSessionId);
  if (
    !isSessionSnapshotSleepReleasable(verified) ||
    verified.status !== 'available' ||
    verified.degradation !== 'none' ||
    verified.workspaceId !== workspace.id ||
    verified.agentSessionId !== agentSession.id ||
    verified.nodeId !== workspace.nodeId ||
    verified.runtime !== workspace.nodeRuntime ||
    verified.snapshotGeneration !== finalGeneration ||
    verified.captureGeneration
  ) {
    throw new SessionSleepError(
      snapshotExceedsSizeLimit(verified?.manifestJson)
        ? 'snapshot_size_limit'
        : 'snapshot_incomplete',
      'Workspace snapshot completion was not durably verified (complete final generation required)'
    );
  }
  if (freshHarnessExpected && !(await loadInstantStartupFailureAgent(env, verified)))
    throw new Error('Startup preservation runtime changed or sibling agent is retained');
  const stateAfter = await projectDataService.getSessionState(
    env,
    workspace.projectId,
    agentSession.id
  );
  if (
    (!stateAfter && stateMissingBlocks) ||
    !(await classifyGate(stateAfter)).idle ||
    sleepStateChanged(stateBefore, stateAfter, requirement)
  ) {
    throw new Error('Workspace activity changed while the final snapshot was captured');
  }
  if (!(await verifySessionSnapshotArtifactsForSleep(env, verified))) {
    throw new Error('Workspace snapshot artifacts failed durable R2 verification');
  }
  // R2 verification is asynchronous. Re-read immediately before the
  // stopping CAS; an active/settling callback also cancels the preparing
  // claim, so either boundary prevents newly hidden harness work from
  // crossing the point of no return.
  const stateAtStop = await projectDataService.getSessionState(
    env,
    workspace.projectId,
    agentSession.id
  );
  if (
    (!stateAtStop && stateMissingBlocks) ||
    !(await classifyGate(stateAtStop)).idle ||
    sleepStateChanged(stateAfter, stateAtStop, requirement)
  ) {
    throw new Error('Workspace activity changed during snapshot artifact verification');
  }
  if (
    !freshHarnessExpected &&
    (await askAgentBeforeSleep(env, { workspace, requirement, claimId, snapshot: verified }))
  ) {
    throw new SleepQuestionAskedError();
  }
  if (
    !(await beginSessionSnapshotStopping(db, workspace.chatSessionId, claimId, finalGeneration))
  ) {
    throw new Error(SLEEP_CLAIM_CANCELLED);
  }
  return verified;
}

/**
 * Persist a sleep intent without touching the live runtime. Terminal completion
 * uses a zero delay while it is still inside the final ACP prompt; the scheduled
 * sweep performs the snapshot and teardown after ProjectData reports idle.
 */
const SAFE_SLEEP_DEFERRAL_MESSAGES = new Set([
  'Harness-owned background work is active',
  'Workspace idle interval has not elapsed',
  'Workspace activity changed while the final snapshot was captured',
  'Workspace activity changed during snapshot artifact verification',
  SLEEP_CLAIM_CANCELLED,
]);

/** An explicit sleep refused for a safe, retryable reason (the routes answer 409). */
export function isSafeSleepDeferral(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  if (SAFE_SLEEP_DEFERRAL_MESSAGES.has(error.message)) return true;
  return error.message.startsWith('Workspace agent is not idle (');
}

export async function sleepWorkspaceSession(
  env: Env,
  input: {
    workspaceId: string;
    userId: string;
    reason: string;
    sleepClaimId?: string;
    stopRequestTimeoutMs?: number;
    /** Internal NodeLifecycle owner only, never populated from a public body. */
    startupSleepRetry?: StartupSleepRetryScope;
  }
): Promise<SleepWorkspaceSessionResult> {
  const db = drizzle(env.DATABASE, { schema });
  const workspace = await loadSleepWorkspace(env, input.workspaceId, input.userId);
  // Only the explicit sleep route (the Sleep button) calls without a claim id.
  const requestedByPerson = !input.sleepClaimId;
  const snapshot = await getRestorableSessionSnapshot(db, workspace.chatSessionId, new Date(), {
    includeIncomplete: true,
  });
  if (input.startupSleepRetry) {
    if (!snapshot || !startupSleepRetryMatches(snapshot, input.startupSleepRetry))
      throw new SessionSleepRuntimeChangedError();
  } else if (startupSleepRetryOwner(snapshot?.startupFailureIntentJson)) {
    throw new Error('Startup sleep retry belongs to NodeLifecycle');
  }
  // A sweep or fallback retry of a person's failed Sleep is still required.
  const requirement = await resolveSleepRequirement(env, workspace, new Date(), {
    requestedByPerson: requestedByPerson || isPersonRequiredSleepEpisode(snapshot),
  });
  const alreadySleeping = await finishAlreadySleeping(db, env, workspace, snapshot);
  if (alreadySleeping) return alreadySleeping;

  if (
    !['running', 'recovery', 'sleeping'].includes(workspace.status) &&
    !(workspace.status === 'stopped' && snapshot?.sleepStatus === 'stopping')
  ) {
    throw new Error(`${WORKSPACE_CANNOT_SLEEP_FROM_STATUS_PREFIX}${workspace.status}`);
  }

  // After teardown a late callback may already have stopped the D1 agent row.
  // Resume the exact captured owner; never choose a newer, unrelated agent.
  const startupAgent = snapshot?.startupFailureIntentJson
    ? await loadInstantStartupFailureAgent(env, snapshot)
    : null;
  if (snapshot?.startupFailureIntentJson && !startupAgent)
    throw new Error('Startup preservation runtime changed or sibling agent is retained');
  const agentSession =
    startupAgent ??
    (snapshot?.sleepStatus === 'stopping' && snapshot.agentSessionId
      ? await db
          .select({ id: schema.agentSessions.id, agentType: schema.agentSessions.agentType })
          .from(schema.agentSessions)
          .where(
            and(
              eq(schema.agentSessions.id, snapshot.agentSessionId),
              eq(schema.agentSessions.workspaceId, workspace.id)
            )
          )
          .get()
      : await loadResumableAgentSession(db, workspace.id));
  if (!agentSession) throw new Error('Stopping snapshot agent owner is missing');

  await ensureSessionSnapshotForSleep(db, env, {
    workspaceId: workspace.id,
    nodeId: workspace.nodeId,
    projectId: workspace.projectId,
    userId: workspace.userId,
    chatSessionId: workspace.chatSessionId,
    agentSessionId: agentSession.id,
    runtime: workspace.nodeRuntime,
  });

  const claimId = input.sleepClaimId ?? ulid();
  const claim = await claimSessionSnapshotSleep(db, env, {
    chatSessionId: workspace.chatSessionId,
    claimId,
    force: requestedByPerson,
    reopenBlockedEpisode: requestedByPerson,
    markRequired: requestedByPerson,
  });
  if (claim.status === 'unavailable') {
    throw new SessionSleepError(
      'claim_unavailable',
      `Workspace sleep claim unavailable: ${claim.reason}`
    );
  }

  const sleepPhaseStartedAt = Date.now();
  let teardownStartedAt: number | null = null;
  let pointOfNoReturn = claim.phase === 'stopping';
  let verified = snapshot;
  let fallback = false;
  try {
    if (!pointOfNoReturn) {
      if (requirement === 'required') {
        // A required sleep must not wait for a turn that may never return (policy a3780107).
        // Once the attempt budget is spent, the turn end is recorded even if the agent cannot
        // confirm it, so the bounded fallback can tear the runtime down.
        await endAgentTurnForRequiredSleep(env, workspace, agentSession.id, {
          reason: input.reason,
          requestTimeoutMs: requestedByPerson
            ? undefined
            : getNodeAgentBackgroundRequestTimeoutMs(env),
          // A person's claim reopens a blocked episode with a fresh budget, which this
          // pre-claim read does not show yet; such an attempt is not past its budget.
          confirmWithoutAgent: Boolean(
            snapshot &&
            !(requestedByPerson && isBlockedSleepEpisode(snapshot)) &&
            sessionSleepEpisodeTrigger(snapshot, new Date(), sessionSleepEpisodeConfig(env))
          ),
        });
      }
      verified = await verifyAndBeginSleepTeardown(
        env,
        workspace,
        agentSession,
        claimId,
        requirement,
        Boolean(startupAgent)
      );
      pointOfNoReturn = true;
    } else {
      // A stopping claim can survive a Worker crash or an older deployment.
      // Recheck it before retrying the runtime stop; a legacy degraded claim
      // must not become an authority to discard the still-live agent home.
      // A bounded fallback's claim carries its own recorded recovery point,
      // which is re-verified instead (`confirmSessionSleepFallbackStopping`).
      verified = await getRestorableSessionSnapshot(db, workspace.chatSessionId, new Date(), {
        includeIncomplete: true,
      });
      const identityMatches =
        Boolean(verified) &&
        verified?.workspaceId === workspace.id &&
        verified.agentSessionId === agentSession.id &&
        verified.nodeId === workspace.nodeId &&
        verified.runtime === workspace.nodeRuntime &&
        !verified.captureGeneration;
      let fallbackRecord =
        identityMatches && verified?.sleepFallbackJson
          ? await confirmSessionSleepFallbackStopping(env, verified, new Date())
          : null;
      const episodeTrigger = verified
        ? sessionSleepEpisodeTrigger(verified, new Date(), sessionSleepEpisodeConfig(env))
        : null;
      if (
        !fallbackRecord &&
        !startupAgent &&
        identityMatches &&
        verified &&
        episodeTrigger &&
        (Date.parse(verified.expiresAt) <= Date.now() ||
          verified.status !== 'available' ||
          verified.degradation !== 'none' ||
          !(await verifySessionSnapshotArtifactsForSleep(env, verified).catch(() => false)))
      ) {
        // A full stop may outlive its backup or an R2 outage. Once the same
        // bounded budget is exhausted, roll forward with honest transcript recovery.
        const record = {
          version: 1 as const,
          outcome: 'slept' as const,
          trigger: episodeTrigger,
          blockedReason: null,
          decidedAt: new Date().toISOString(),
          episodeStartedAt: verified.sleepEpisodeStartedAt,
          failedAttempts: verified.sleepEpisodeFailures ?? 0,
          lastError: sanitizeSessionLifecycleMessage(env, verified.sleepError),
          recoveryPoint: null,
        };
        const promoted = await db
          .update(schema.sessionSnapshots)
          .set({ sleepFallbackJson: serializeSessionSleepFallbackRecord(record) })
          .where(
            and(
              eq(schema.sessionSnapshots.id, verified.id),
              eq(schema.sessionSnapshots.sleepStatus, 'stopping'),
              eq(schema.sessionSnapshots.sleepClaimId, claimId)
            )
          );
        if ((promoted.meta.changes ?? 0) > 0) fallbackRecord = record;
      }
      if (fallbackRecord && verified) {
        // The notice may not have landed before the crash; the write is idempotent.
        await persistSessionSleepFallbackNotice(env, {
          projectId: workspace.projectId,
          chatSessionId: workspace.chatSessionId,
          record: fallbackRecord,
        });
        fallback = true;
      } else if (
        !identityMatches ||
        !verified ||
        Date.parse(verified.expiresAt) <= Date.now() ||
        verified.status !== 'available' ||
        verified.degradation !== 'none' ||
        !(await verifySessionSnapshotArtifactsForSleep(env, verified))
      ) {
        throw new Error('Stopping claim lacks a complete verified workspace snapshot');
      }
    }

    teardownStartedAt = Date.now();
    log.info('session_lifecycle.sleep_phase', {
      workspaceId: workspace.id,
      phase: 'snapshot_verify',
      durationMs: teardownStartedAt - sleepPhaseStartedAt,
      outcome: 'success',
    });
    verified = await completeSleepTeardown(env, workspace, agentSession, claimId, verified, {
      fallback,
      requestTimeoutMs: input.stopRequestTimeoutMs,
      requirement,
    });
    log.info('session_lifecycle.sleep_phase', {
      workspaceId: workspace.id,
      phase: 'teardown',
      durationMs: Date.now() - teardownStartedAt,
      outcome: 'success',
    });
  } catch (error) {
    // Not a failure: the question released the claim and scheduled the next attempt.
    if (error instanceof SleepQuestionAskedError) throw error;
    log.info('session_lifecycle.sleep_phase', {
      workspaceId: workspace.id,
      phase: teardownStartedAt === null ? 'snapshot_verify' : 'teardown',
      durationMs: Date.now() - (teardownStartedAt ?? sleepPhaseStartedAt),
      outcome: 'error',
    });
    const message = error instanceof Error ? error.message : String(error);
    if (pointOfNoReturn) {
      if (startupAgent && !input.startupSleepRetry && !sessionSleepRuntimeChanged(error)) {
        await handoffInstantStartupSleepRetry(env, workspace.chatSessionId, claimId);
      }
      await deferSessionSnapshotStopping(db, env, workspace.chatSessionId, claimId, message);
      if (sessionSleepRuntimeChanged(error)) {
        const { settleUnconfirmedSleepStop } = await import('./session-sleep-stopping-failure');
        await settleUnconfirmedSleepStop(env, workspace.chatSessionId, claimId, error, new Date());
      }
    } else {
      await failSessionSnapshotSleepBeforeTeardown(
        db,
        env,
        workspace.chatSessionId,
        claimId,
        message
      );
    }
    throw error;
  }

  return finishSleepCleanup(db, env, workspace, agentSession, verified, input.reason);
}
