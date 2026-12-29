import { and, eq, inArray, isNotNull, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { parsePositiveInt } from '../lib/route-helpers';
import { DEFAULT_SESSION_SNAPSHOT_TTL_DAYS } from './admin-settings-session-snapshot-definitions';
import {
  instantSleepCredentialRetirementStatements,
  retirementOutcome,
} from './instant-sleep-credential-retirement';
import { closedSleepQuestionSql } from './session-sleep-question-record';
import {
  DEFAULT_SESSION_SLEEP_RETRY_DELAY_MS,
  sessionLifecycleError,
} from './session-snapshot-artifacts';
import { resolveSessionSnapshotLimits } from './session-snapshot-limits';
import { preservationReceiptStatement } from './workspace-preservation-receipt';

type Db = ReturnType<typeof drizzle<typeof schema>>;

type SnapshotLeaseEnv = Env & {
  SESSION_SLEEP_RETRY_DELAY_MS?: string;
  SESSION_LIFECYCLE_ERROR_MAX_LENGTH?: string;
};

function snapshotExpiry(now: Date, ttlDays: number): string {
  return new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
}

export async function beginSessionSnapshotStopping(
  db: Db,
  chatSessionId: string,
  claimId: string,
  expectedGeneration: string,
  now = new Date()
): Promise<boolean> {
  const nowIso = now.toISOString();
  const result = await db
    .update(schema.sessionSnapshots)
    .set({
      sleepStatus: 'stopping',
      sleepAfter: null,
      sleepClaimedAt: nowIso,
      sleepStoppingSince: sql`COALESCE(${schema.sessionSnapshots.sleepStoppingSince}, ${nowIso})`,
      updatedAt: nowIso,
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, chatSessionId),
        eq(schema.sessionSnapshots.sleepStatus, 'preparing'),
        eq(schema.sessionSnapshots.sleepClaimId, claimId),
        eq(schema.sessionSnapshots.snapshotGeneration, expectedGeneration),
        eq(schema.sessionSnapshots.status, 'available'),
        eq(schema.sessionSnapshots.degradation, 'none'),
        isNull(schema.sessionSnapshots.captureGeneration),
        isNull(schema.sessionSnapshots.sleepingAt)
      )
    );
  return (result.meta.changes ?? 0) > 0;
}

export async function deferSessionSnapshotStopping(
  db: Db,
  env: Env,
  chatSessionId: string,
  claimId: string | null,
  error: string,
  now = new Date()
): Promise<boolean> {
  const retryDelayMs = parsePositiveInt(
    (env as SnapshotLeaseEnv).SESSION_SLEEP_RETRY_DELAY_MS,
    DEFAULT_SESSION_SLEEP_RETRY_DELAY_MS
  );
  const result = await db
    .update(schema.sessionSnapshots)
    .set({
      sleepAfter: new Date(now.getTime() + retryDelayMs).toISOString(),
      sleepError: sessionLifecycleError(env, error),
      sleepEpisodeFailures: sql`COALESCE(${schema.sessionSnapshots.sleepEpisodeFailures}, 0) + 1`,
      sleepClaimedAt: now.toISOString(),
      updatedAt: now.toISOString(),
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, chatSessionId),
        eq(schema.sessionSnapshots.sleepStatus, 'stopping'),
        sql`CASE WHEN json_valid(${schema.sessionSnapshots.startupFailureIntentJson})
          THEN json_extract(${schema.sessionSnapshots.startupFailureIntentJson}, '$.sleepRetry.owner') IS NULL
          ELSE 1 END`,
        isNull(schema.sessionSnapshots.sleepAfter),
        claimId === null
          ? isNull(schema.sessionSnapshots.sleepClaimId)
          : eq(schema.sessionSnapshots.sleepClaimId, claimId)
      )
    );
  return (result.meta.changes ?? 0) > 0;
}

export { failSessionSnapshotSleepBeforeTeardown } from './session-snapshot-sleep-failure';

/**
 * Defer an automatic sleep before a claim is consumed. Activity/idle
 * preconditions are expected to change and must not spend the bounded budget
 * reserved for actual snapshot or teardown failures.
 */
export async function deferSessionSnapshotSleepBeforeClaim(
  db: Db,
  env: Env,
  chatSessionId: string,
  error: string,
  retryAt?: Date,
  now = new Date(),
  options: { expectedPreparingClaimId?: string | null } = {}
): Promise<boolean> {
  const retryDelayMs = parsePositiveInt(
    (env as SnapshotLeaseEnv).SESSION_SLEEP_RETRY_DELAY_MS,
    DEFAULT_SESSION_SLEEP_RETRY_DELAY_MS
  );
  const dueAt = retryAt ?? new Date(now.getTime() + retryDelayMs);
  const result = await db
    .update(schema.sessionSnapshots)
    .set({
      sleepStatus: 'scheduled',
      sleepAfter: dueAt.toISOString(),
      sleepError: sessionLifecycleError(env, error),
      sleepClaimId: null,
      sleepClaimedAt: null,
      updatedAt: now.toISOString(),
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, chatSessionId),
        or(
          inArray(schema.sessionSnapshots.sleepStatus, ['scheduled', 'failed']),
          ...(options.expectedPreparingClaimId !== undefined
            ? [
                and(
                  eq(schema.sessionSnapshots.sleepStatus, 'preparing'),
                  options.expectedPreparingClaimId === null
                    ? isNull(schema.sessionSnapshots.sleepClaimId)
                    : eq(schema.sessionSnapshots.sleepClaimId, options.expectedPreparingClaimId)
                ),
              ]
            : [])
        ),
        isNull(schema.sessionSnapshots.sleepingAt)
      )
    );
  return (result.meta.changes ?? 0) > 0;
}

export async function markSessionSnapshotSleeping(
  db: Db,
  chatSessionId: string,
  now?: Date
): Promise<boolean>;
export async function markSessionSnapshotSleeping(
  db: Db,
  env: Env,
  chatSessionId: string,
  now?: Date,
  expectedGeneration?: string
): Promise<boolean>;
export async function markSessionSnapshotSleeping(
  db: Db,
  envOrChatSessionId: Env | string,
  chatSessionIdOrNow?: string | Date,
  maybeNow = new Date(),
  expectedGeneration?: string
): Promise<boolean> {
  const env = typeof envOrChatSessionId === 'string' ? undefined : envOrChatSessionId;
  const chatSessionId =
    typeof envOrChatSessionId === 'string' ? envOrChatSessionId : String(chatSessionIdOrNow);
  const now = chatSessionIdOrNow instanceof Date ? chatSessionIdOrNow : maybeNow;
  return markSessionSnapshotSleepingWithConfig(
    db,
    env,
    chatSessionId,
    now,
    undefined,
    undefined,
    expectedGeneration
  );
}

async function markSessionSnapshotSleepingWithConfig(
  db: Db,
  env: Env | undefined,
  chatSessionId: string,
  now: Date,
  claimId?: string,
  sleepWarning?: string | null,
  expectedGeneration?: string,
  fallback = false,
  runtimeGuard?: SQL,
  receipt?: { database: D1Database; nowIso: string }
): Promise<boolean> {
  const ttlDays = env
    ? (await resolveSessionSnapshotLimits(env)).ttlDays
    : DEFAULT_SESSION_SNAPSHOT_TTL_DAYS;
  const warning = sleepWarning && env ? sessionLifecycleError(env, sleepWarning) : null;
  const grant = db
    .update(schema.sessionSnapshots)
    .set({
      // Transcript-only termination is wakeable, while original backup keys/manifest stay retained.
      ...(fallback
        ? {
            status: sql`CASE WHEN json_extract(${schema.sessionSnapshots.sleepFallbackJson}, '$.recoveryPoint') IS NULL THEN 'degraded' ELSE ${schema.sessionSnapshots.status} END`,
            degradation: sql`CASE WHEN json_extract(${schema.sessionSnapshots.sleepFallbackJson}, '$.recoveryPoint') IS NULL THEN 'transcript-only' ELSE ${schema.sessionSnapshots.degradation} END`,
          }
        : {}),
      // A verified full sleep grants preservation authority here. Degraded fallback
      // writers must never turn an old checkpoint into proof that the source runtime's
      // latest dirty/untracked data was captured. The only other grant is an eviction
      // whose final capture was quiesced (`evictedWorkspaceSnapshotSleepStatement`).
      ...(!fallback && expectedGeneration
        ? {
            cleanupIdentityJson: sql`CASE WHEN json_valid(${schema.sessionSnapshots.cleanupIdentityJson})
          AND json_extract(${schema.sessionSnapshots.cleanupIdentityJson}, '$.snapshotGeneration') = ${expectedGeneration}
          THEN json_set(${schema.sessionSnapshots.cleanupIdentityJson}, '$.preserved', 1)
          ELSE NULL END`,
          }
        : {}),
      sleepingAt: now.toISOString(),
      expiresAt: snapshotExpiry(now, ttlDays),
      recoveryStatus: null,
      recoveryAttemptId: null,
      recoveryError: null,
      recoveryAttempts: 0,
      recoveryFailedAt: null,
      sleepStatus: 'sleeping',
      sleepAfter: null,
      sleepError: warning,
      sleepClaimId: null,
      sleepClaimedAt: null,
      // The sleep happened: the failure episode is over (`session-sleep-episode.ts`).
      // `sleep_fallback_json` stays, so the wake can tell what was not saved.
      sleepEpisodeStartedAt: null,
      sleepEpisodeFailures: 0,
      sleepQuestionJson: closedSleepQuestionSql(),
      updatedAt: now.toISOString(),
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, chatSessionId),
        ...(runtimeGuard ? [runtimeGuard] : []),
        ...(expectedGeneration
          ? [
              eq(schema.sessionSnapshots.snapshotGeneration, expectedGeneration),
              // A full sleep needs the complete generation it verified. A fallback sleep
              // releases compute with the restorable recovery point it recorded, which may
              // be degraded; the restorable pair below still applies to both.
              ...(fallback
                ? [isNotNull(schema.sessionSnapshots.sleepFallbackJson)]
                : [
                    eq(schema.sessionSnapshots.status, 'available'),
                    eq(schema.sessionSnapshots.degradation, 'none'),
                  ]),
              isNull(schema.sessionSnapshots.captureGeneration),
            ]
          : []),
        or(
          ...(fallback
            ? [
                and(
                  isNotNull(schema.sessionSnapshots.sleepFallbackJson),
                  sql`json_extract(${schema.sessionSnapshots.sleepFallbackJson}, '$.outcome') = 'slept'`,
                  isNull(schema.sessionSnapshots.captureGeneration)
                ),
              ]
            : []),
          and(
            eq(schema.sessionSnapshots.status, 'available'),
            eq(schema.sessionSnapshots.degradation, 'none')
          ),
          and(
            eq(schema.sessionSnapshots.status, 'degraded'),
            ne(schema.sessionSnapshots.degradation, 'none')
          )
        ),
        ...(claimId
          ? [
              eq(schema.sessionSnapshots.sleepStatus, 'stopping'),
              eq(schema.sessionSnapshots.sleepClaimId, claimId),
            ]
          : [])
      )
    );
  const { sql: grantSql, params } = grant.toSQL();
  const database = receipt?.database ?? db.$client;
  return commitSleepGrant(
    database,
    database.prepare(grantSql).bind(...params),
    chatSessionId,
    now.toISOString(),
    receipt?.nowIso
  );
}

/**
 * Runs the sleep grant in one transaction with the statements that apply only if it did.
 * The sleep is committed here, so an Instant runtime's callback credentials are retired
 * here too (`instant-sleep-credential-retirement.ts`): a sleep that never reaches this
 * grant leaves the still-running container's credentials working. The preservation
 * receipt copies only a generation the grant just preserved, so it is a no-op when the
 * grant did not apply.
 */
async function commitSleepGrant(
  database: D1Database,
  grant: D1PreparedStatement,
  chatSessionId: string,
  sleepingAtIso: string,
  receiptNowIso: string | undefined
): Promise<boolean> {
  const retirement = instantSleepCredentialRetirementStatements(database, {
    chatSessionId,
    sleepingAtIso,
  });
  const receiptStatements =
    receiptNowIso === undefined
      ? []
      : [
          preservationReceiptStatement(database, {
            chatSessionId,
            reason: 'sleep',
            nowIso: receiptNowIso,
          }),
        ];
  const [granted, ...rest] = await database.batch([grant, ...retirement, ...receiptStatements]);
  const applied = (granted?.meta.changes ?? 0) > 0;
  if (!applied) return false;
  const outcome = retirementOutcome(rest.slice(0, retirement.length));
  // Neither rotating is the VM and own-machine case (or a node row already gone). One
  // without the other means the workspace no longer sits on the snapshot's node: recorded,
  // and it never undoes the sleep.
  if (outcome.nodeRotated && outcome.workspaceRotated) {
    log.info('instant_sleep.callback_credentials_retired', { chatSessionId });
  } else if (outcome.nodeRotated || outcome.workspaceRotated) {
    log.warn('instant_sleep.callback_credentials_partially_retired', {
      chatSessionId,
      ...outcome,
    });
  }
  return true;
}

export async function finalizeSessionSnapshotSleeping(
  db: Db,
  env: Env,
  chatSessionId: string,
  claimId: string,
  now = new Date(),
  options: {
    sleepWarning?: string | null;
    expectedGeneration?: string;
    fallback?: boolean;
    runtimeGuard?: SQL;
  } = {}
): Promise<boolean> {
  const finalized = await markSessionSnapshotSleepingWithConfig(
    db,
    env,
    chatSessionId,
    now,
    claimId,
    options.sleepWarning,
    options.expectedGeneration,
    options.fallback ?? false,
    options.runtimeGuard,
    // A verified full sleep writes the durable receipt of the generation it preserves, on the
    // source workspace, in the grant's own transaction (`workspace-preservation-receipt.ts`).
    !options.fallback && options.expectedGeneration
      ? { database: env.DATABASE, nowIso: now.toISOString() }
      : undefined
  );
  if (finalized) {
    // Every sleep finalizes here — the sleep sweep and an Instant container's own
    // idle sleep alike — so a failed task's incomplete capture is surfaced
    // whichever path slept it (`.claude/rules/61`). Best effort: never undoes the
    // sleep. Loaded lazily: that module queues sleeps through this one.
    const { noteFailedTaskPreservationCapture } = await import('./failed-task-preservation');
    await noteFailedTaskPreservationCapture(env, { chatSessionId }).catch((err: unknown) => {
      log.warn('session_sleep.failed_task_capture_note_failed', {
        chatSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  return finalized;
}

export { cancelScheduledSessionSleep } from './session-snapshot-sleep-cancel';
export { claimSessionSnapshotSleep } from './session-snapshot-sleep-claim';
export { scheduleSessionSnapshotSleep } from './session-snapshot-sleep-schedule';
