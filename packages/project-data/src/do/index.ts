// FILE SIZE EXCEPTION: Cloudflare RPC requires the public ProjectData methods to remain on the exported Durable Object class; domain logic is already split across the sibling modules delegated to below. See .claude/rules/18-file-size-limits.md
/**
 * ProjectData Durable Object — per-project isolated data store.
 *
 * Manages chat sessions, chat messages, task status events, and activity events
 * with embedded SQLite. Supports Hibernatable WebSockets for real-time streaming.
 *
 * See: specs/018-project-first-architecture/research.md
 * See: specs/018-project-first-architecture/data-model.md
 */
import type { RunNudgeWindow, RunReceiptFactsInput } from '@simple-agent-manager/shared';
import {
  type AcpSessionEventActorType,
  type AcpSessionStatus,
  type AgentMailboxMessage,
  type CheckpointEpisodeTransitionInput,
  type CreateCheckpointEpisodeInput,
  type IdeaUpdateNote,
  MAILBOX_DEFAULTS,
  type MessageCommentThread,
  type MessageCommentThreadEventReason,
  type MessageCursor,
  type SchedulePromptAuthor,
  type SendAgentChannelMessageInput,
  type SendAgentChannelMessageResult,
  type SessionActivityTerminalReason,
} from '@simple-agent-manager/shared';
import { createModuleLogger, serializeError } from '@simple-agent-manager/worker-core';
import { expectJsonRecord } from '@simple-agent-manager/worker-core';
import { normalizeSearchQuery } from '@simple-agent-manager/worker-core';
import { preferAttention, readOpenQuestionAttention } from '@simple-agent-manager/worker-core';
import { DurableObject } from 'cloudflare:workers';

import { measureArchiveSql } from '../archive/sql-metrics';
import { estimateArchiveWrites } from '../archive/write-budget';
import {
  assertExactWriteAllowed,
  isProjectDataArchiveExactRoutingEnabled,
} from '../client/project-data-archive-routing';
import * as acpSessions from './acp-sessions';
import * as activity from './activity';
import * as agentMessageChannels from './agent-message-channels';
import {
  computeProjectDataAlarmSectionTimes,
  earliestAlarmTime,
  type ProjectDataAlarmSection,
} from './alarm-schedule';
import {
  createRowMeteredSqlStorage,
  PROJECT_DATA_ALARM_SCHEDULE_META_KEY,
  ProjectDataAlarmSectionScheduler,
  ProjectDataAlarmTick,
  resolveProjectDataAlarmGatingConfig,
  type SqlRowMeter,
} from './alarm-sections';
import * as archiveSharding from './archive-sharding';
import * as attention from './attention';
import * as attentionExpiry from './attention-expiry';
import * as commands from './commands';
import type * as commentContracts from './comment-contracts';
import * as comments from './comments';
import { stopTimedOutConversationWorkspaces } from './conversation-timeout';
import * as durability from './durability-foundation';
import { freshStartQueuedPrompt } from './fresh-start-queued-prompt';
import * as groupedFtsCleanup from './grouped-fts-cleanup';
import * as groupedFtsWallRecovery from './grouped-fts-wall-recovery';
import * as ideaUpdates from './idea-updates';
import * as ideaWork from './idea-work';
import * as idleCleanup from './idle-cleanup';
import { countInboxItemWatchers, renewInboxItemWatches } from './inbox-event-wake';
import * as inboxItemComments from './inbox-item-comments';
import { syncInboxReplyDeliveryVisibility } from './inbox-reply-delivery-visibility';
import * as knowledge from './knowledge';
import * as libraryFileComments from './library-file-comments';
import * as links from './links';
import * as logicalMessage from './logical-message';
import * as logicalTranscript from './logical-transcript';
import * as mailbox from './mailbox';
import * as materialization from './materialization';
import * as messageContext from './message-context';
import { emptyMessageIngestMetrics, refuseMerge } from './message-ingest-metrics';
import * as messagePersistence from './message-persistence';
import { DEFAULT_MESSAGE_MERGE_CONFIG, type MessageIngestSource } from './message-stream-ingest';
import * as messages from './messages';
import { runMigrations } from './migrations';
import * as missionState from './missions';
import * as policies from './policies';
import { projectDataPorts } from './ports';
import * as projectCommentInbox from './project-comment-inbox';
import * as eventChannels from './project-event-channels';
import {
  requireChannelActorAuthority,
  requireChannelActorChat,
} from './project-event-channels-authority';
import {
  OWNER_ONLY_SCHEDULE,
  requireScheduleAction,
  requireScheduleMember,
  type ScheduleCreator,
  scheduleCreatorSharedAccess,
} from './project-event-schedules-authority';
import { scheduleLimits } from './project-event-schedules-config';
import {
  reconcileSchedule,
  withScheduleExecution,
  withSingleScheduleExecution,
} from './project-event-schedules-recovery';
import { runScheduleAlarm } from './project-event-schedules-runner';
import * as eventSchedules from './project-event-schedules-storage';
import { normalizeScheduledAction } from './project-event-schedules-validation';
import * as projectEvents from './project-events';
import { resolveProjectEventLimits } from './project-events-limits';
import { requireStandingWatchUpdate } from './project-standing-watches-authority';
import { runStandingWatchAlarm } from './project-standing-watches-runner';
import * as standingWatches from './project-standing-watches-storage';
import type { AcceptedPromptDelivery, AcceptPromptDeliveryInput } from './prompt-delivery';
import * as promptDelivery from './prompt-delivery';
import { cancelUnissuedSessionPrompts } from './prompt-delivery-cancellation';
import { labelInitialAttachmentDelivery } from './prompt-delivery-transcript';
import {
  type ProviderLimitAttentionResult,
  syncProviderLimitAttention,
} from './provider-limit-attention';
import * as questionAsks from './question-asks';
import * as reconciliation from './reconciliation';
import {
  holdReconciliationAfterArchive,
  releaseQuestionHold,
} from './reconciliation-candidate-state';
import { parseCountCnt, parseMaxLatest, parseMetaValue } from './row-schemas';
import { instrumentRowUsage, RowUsage } from './row-usage';
import { countRunNudges } from './run-nudges';
import { getRunReceiptFacts } from './run-receipt-facts';
import { checkRuntimeHeartbeatTimeouts } from './runtime-heartbeat-policy';
import { withoutSamNotice } from './sam-notice-metadata';
import * as sessionAccess from './session-access';
import * as sessionActivityProbe from './session-activity-probe';
import * as sessionActivityReconciliation from './session-activity-reconciliation';
import * as sessionReads from './session-reads';
import { guardedSessionSleep, type SessionSleepRuntimeGuard } from './session-sleep-runtime-guard';
import { countLegacyToolSockets } from './session-sockets';
import {
  admitBrowserSocket,
  broadcastToBrowserSockets,
  BROWSER_SOCKET_ACTOR_HEADER,
  closeBrowserSocketsForActor as closeActorSockets,
  closeIfAccessRevoked,
  closeQuietly,
  countLegacySockets,
} from './session-sockets';
import * as sessionState from './session-state';
import * as sessionSummarySync from './session-summary-sync';
import * as sessionWakeProgress from './session-wake-progress';
import * as sessionWakeReady from './session-wake-ready';
import type { ActivityReportOutcome } from './session-work-clock';
import * as sessions from './sessions';
import * as storageReliefMeasurement from './storage-relief-measurement';
import * as storageSafety from './storage-safety';
import { readStorageSafetyMeta, writeStorageSafetyMeta } from './storage-safety-meta';
import { SummarySyncScheduler } from './summary-sync-schedule';
import { readTaskAcpLivenessSignals } from './task-acp-liveness-signals';
import { resolveTaskWaitConfig } from './task-wait-config';
import { processTaskWaits } from './task-wait-supervisor';
import * as taskWaits from './task-waits';
import * as terminalSessionReconciliation from './terminal-session-reconciliation';
import { readToolChanges, sealToolMerging } from './tool-call-changes';
import * as toolPayloadArchive from './tool-payload-archive';
import type {
  ProjectDataManualToolPayloadCleanupInput,
  ProjectDataManualToolPayloadCleanupResult,
} from './tool-payload-cleanup-types';
import * as toolPayloadManualCleanup from './tool-payload-manual-cleanup';
import type { Env, SummaryData } from './types';
import * as workspaceIdleTimeouts from './workspace-idle-timeouts';

const log = createModuleLogger('project_data');

function isFailSessionIdentityGuardDenial(err: unknown, sessionId: string): boolean {
  return (
    err instanceof Error && err.message.startsWith(`Session ${sessionId} cannot failed: expected `)
  );
}

/**
 * Human-readable fallbacks written into the free-text `session_state`
 * diagnostic columns (`last_stop_reason`, `status_error`) when a terminal
 * transition carries no caller-supplied reason. Display copy, not a vocabulary
 * anything branches on.
 */
const SESSION_STOPPED_REASON = 'Session stopped';
const SESSION_FAILED_REASON = 'Session failed';

export type { Env } from './types';

export class ProjectData extends DurableObject<Env> {
  private sql: SqlStorage;
  private readonly rowUsage: RowUsage;
  private readonly meteredStorage: DurableObjectStorage;
  /** Attributes SQLite rows to the alarm section that read/wrote them (`alarm-sections.ts`). */
  private readonly sqlRowMeter: SqlRowMeter;
  /** Which alarm sections are due; restored from `do_meta` so gating survives eviction. */
  private alarmSections = new ProjectDataAlarmSectionScheduler();
  /** The scheduler memory as last written, so an unchanged recalculation writes nothing. */
  private persistedAlarmSchedule: string | null = null;
  private alarmSchedulingFailed = false;
  /** Debounces the summary sync, with a maximum wait (`summary-sync-schedule.ts`). */
  private summarySync = new SummarySyncScheduler(async () => {
    try {
      await this.runSummarySyncLocked();
    } catch (err) {
      log.error('summary_sync_to_d1_failed', serializeError(err));
    }
  });
  /** Serializes summary syncs — see `runSummarySyncLocked` (rule 45). */
  private wakeReadyLock: Promise<unknown> = Promise.resolve();
  private summarySyncLock: Promise<unknown> = Promise.resolve();
  /** Serializes archive source hash/finalize awaits against local transcript writers (rule 45). */
  private archiveTranscriptLock: Promise<unknown> = Promise.resolve();
  /** Serializes cleanup state reads, external R2 work, and final progress writes (rule 45). */
  private toolPayloadCleanupLock: Promise<unknown> = Promise.resolve();
  private cachedProjectId: string | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.rowUsage = new RowUsage(
      () => this.cachedProjectId,
      () => {
        ctx.waitUntil(this.#refreshRowUsageInterval());
      }
    );
    this.meteredStorage = this.rowUsage.storage(ctx.storage);
    const metered = createRowMeteredSqlStorage(this.rowUsage.sql(ctx.storage.sql));
    this.sql = metered.sql;
    this.sqlRowMeter = metered.meter;
    ctx.blockConcurrencyWhile(() =>
      this.rowUsage.run('other', async () => {
        this.meteredStorage.transactionSync(() => {
          runMigrations(this.sql);
        });
        this.restoreAlarmSections();
        // Section memory is persisted before the alarm write. An interrupted write
        // can leave complete memory but no alarm (or an alarm later than required).
        // Validate once per instance without rewriting a healthy stored alarm.
        const expectedAlarm = earliestAlarmTime([this.alarmSections.nextDueAt()]);
        const actualAlarm = await this.meteredStorage.getAlarm();
        this.alarmSchedulingFailed =
          expectedAlarm !== null && (actualAlarm === null || actualAlarm > expectedAlarm);
        await this.#refreshRowUsageInterval();
      })
    );
  }

  async #refreshRowUsageInterval(): Promise<void> {
    try {
      const interval = await projectDataPorts().operations.rowUsageIntervalMs?.(this.env);
      if (interval !== undefined) this.rowUsage.intervalMs = interval;
    } catch {
      // Diagnostics must never change RPC success/error behavior during a settings outage.
      log.warn('row_usage.settings_unavailable');
    }
  }

  private restoreAlarmSections(): void {
    try {
      const persisted = readStorageSafetyMeta(this.sql, PROJECT_DATA_ALARM_SCHEDULE_META_KEY);
      this.alarmSections = ProjectDataAlarmSectionScheduler.restore(persisted);
      this.persistedAlarmSchedule = persisted;
    } catch (error) {
      log.error('alarm.schedule_state_restore_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Never throws: losing the memory only means a full run, and the alarm must still be set. */
  private persistAlarmSections(): void {
    const serialized = this.alarmSections.serialize();
    if (serialized === this.persistedAlarmSchedule) return;
    try {
      writeStorageSafetyMeta(this.sql, PROJECT_DATA_ALARM_SCHEDULE_META_KEY, serialized);
      this.persistedAlarmSchedule = serialized;
    } catch (error) {
      log.error('alarm.schedule_state_persist_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private getProjectId(): string | null {
    if (this.cachedProjectId) return this.cachedProjectId;
    const row = this.sql.exec('SELECT value FROM do_meta WHERE key = ?', 'projectId').toArray()[0];
    if (row) this.cachedProjectId = parseMetaValue(row, 'project_data.project_id');
    return this.cachedProjectId;
  }

  private runSessionCreatedHooks(input: {
    id: string;
    workspaceId: string | null;
    taskId: string | null;
    createdByUserId: string | null;
    topic: string | null;
    now: number;
  }): void {
    if (input.workspaceId) {
      this.recalculateAlarm().catch((err) =>
        log.warn('schedule_workspace_idle_alarm_failed', {
          workspaceId: input.workspaceId,
          ...serializeError(err),
        })
      );
    }
    activity.recordActivityEventInternal(
      this.sql,
      'session.started',
      input.createdByUserId ? 'user' : 'system',
      input.createdByUserId,
      input.workspaceId,
      input.id,
      input.taskId,
      null
    );
    this.scheduleSummarySync();
    this.broadcastEvent('session.created', {
      id: input.id,
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      createdByUserId: input.createdByUserId,
      topic: input.topic,
      status: 'active',
      messageCount: 0,
      createdAt: input.now,
    });
  }

  /**
   * Persist this DO's projectId so it can identify itself with no inbound RPC.
   *
   * DO NOT REMOVE THIS. This DO is addressed by `idFromName(projectId)`, and
   * `DurableObjectId.toString()` yields a one-way hex digest with no inverse.
   *
   * Note for future readers: `DurableObjectId.name` DOES carry the addressing
   * string in workerd — verified via the vitest workers pool, populated both on
   * an RPC-driven call and inside an `alarm()`-triggered instantiation. It is
   * NOT currently used, because it is typed optional, is documented as present
   * only for `idFromName`-derived ids, and this identity drives D1 writes; that
   * combination needs production verification before it can be trusted here.
   * Replacing this row with `ctx.id.name` is tracked in
   * `tasks/backlog/2026-08-18-project-data-id-name-identity-source.md`.
   * Until then `do_meta.projectId` is the durable, unconditional record.
   *
   * Consumers that read it with no RPC in flight (so the value cannot be threaded
   * in as an argument), all of which degrade to a no-op when it is absent:
   *   - `syncSummaryToD1()`             — debounced D1 write-back of project summary
   *   - `alarm()` → `workspaceIdleTimeouts.checkWorkspaceIdleTimeouts` / `idleCleanup.processExpiredCleanups`
   *   - `alarm()` → `reconciliation.processReconciliationCandidates`
   *   - `alarm()` → `sessionActivityProbe.probeStaleSessionActivity`
   *   - `processTaskWaits` via the `getProjectId` hook
   *   - `durabilityHooks().getProjectId` — durable-execution metrics, prompt delivery
   *
   * The write is `INSERT OR IGNORE` into durable DO SQLite and is never deleted,
   * so callers only need to invoke this once per DO — see
   * `services/project-data-ensure-memo.ts`.
   */
  ensureProjectId(projectId: string): void {
    if (this.cachedProjectId === projectId) return;
    const existing = this.getProjectId();
    if (existing) {
      this.cachedProjectId = existing;
      return;
    }
    this.sql.exec(
      'INSERT OR IGNORE INTO do_meta (key, value) VALUES (?, ?)',
      'projectId',
      projectId
    );
    this.cachedProjectId = projectId;
  }

  async createSession(
    workspaceId: string | null,
    topic: string | null,
    taskId: string | null = null,
    createdByUserId: string | null = null,
    reservedSessionId: string | null = null
  ): Promise<string> {
    const { id, now } = sessions.createSession(
      this.sql,
      this.env,
      workspaceId,
      topic,
      taskId,
      createdByUserId,
      reservedSessionId
    );
    this.runSessionCreatedHooks({ id, workspaceId, taskId, createdByUserId, topic, now });
    return id;
  }

  async createReservedTaskSessionWithInitialMessage(
    input: sessions.CreateReservedTaskSessionWithInitialMessageInput
  ): Promise<sessions.CreateReservedTaskSessionWithInitialMessageResult> {
    let created: {
      session: sessions.CreateReservedTaskSessionResult;
      message: ReturnType<typeof messages.persistMessage>;
    } | null = null;
    try {
      created = this.meteredStorage.transactionSync(() => {
        const session = sessions.createReservedTaskSession(this.sql, this.env, input);
        const message = messages.persistMessage(
          this.sql,
          this.env,
          input.sessionId,
          input.initialMessageRole,
          input.initialMessageContent,
          // Same boundary as persistMessage below: callers never write a notice here.
          withoutSamNotice(
            input.initialMessageToolMetadata,
            input.sessionId,
            input.initialMessageId
          ),
          input.initialMessageId
        );
        return { session, message };
      });
    } catch (error) {
      if (error instanceof sessions.ReservedTaskSessionConflictError) {
        return {
          outcome: 'conflict',
          reason: error.reason,
          message: error.message,
        };
      }
      if (error instanceof Error && error.message.includes('already belongs to a different')) {
        return {
          outcome: 'conflict',
          reason: 'initial_message_conflict',
          message: error.message,
        };
      }
      throw error;
    }

    if (created.session.inserted) {
      this.runSessionCreatedHooks({
        id: input.sessionId,
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        createdByUserId: input.createdByUserId,
        topic: input.topic,
        now: created.session.now,
      });
    }
    if (created.message.inserted) {
      await messagePersistence.runPersistedMessageSideEffects(
        this.sql,
        this.env,
        this.messagePersistenceHooks(),
        input.sessionId,
        input.initialMessageRole,
        input.initialMessageContent,
        created.message
      );
    }

    return {
      outcome: 'created',
      sessionId: input.sessionId,
      initialMessageId: input.initialMessageId,
      sessionInserted: created.session.inserted,
      initialMessageInserted: created.message.inserted,
    };
  }
  async linkSessionToTask(sessionId: string, taskId: string): Promise<boolean> {
    const updated = sessions.linkSessionToTask(this.sql, sessionId, taskId);
    if (updated) {
      this.scheduleSummarySync();
      this.broadcastEvent('session.updated', { sessionId, taskId }, sessionId);
    }
    return updated;
  }
  async updateSessionTopic(sessionId: string, topic: string): Promise<boolean> {
    const updated = sessions.updateSessionTopic(this.sql, sessionId, topic);
    if (updated) {
      this.scheduleSummarySync();
      this.broadcastEvent('session.updated', { sessionId, topic }, sessionId);
    }
    return updated;
  }

  /**
   * Terminalize the activity mirror for an ended session and fan the transition
   * out to every consumer of "is this session mid-prompt".
   *
   * `stopSession`/`failSession` previously wrote only `chat_sessions.status`, so
   * a session ended mid-turn left `session_state.activity` reporting `prompting`
   * until the 5-minute probe sweep noticed. All three consumers broke together:
   * the dock kept showing "working", queued durable messages stayed parked
   * behind a turn that had ended, and idle scheduling was suppressed
   * (.claude/rules/57). Both keyings are cleared — the chat-session row and every
   * linked ACP-session row — because the VM writes the latter. That multi-row
   * clear is the ONLY part unique to a session ending; a turn ending touches one
   * row. Everything downstream is delegated to the shared `publishTurnEnd`
   * fan-out so a consumer added there is inherited here automatically, which is
   * the promise `sessionActivityHooks()` makes.
   *
   * The disposition also tells the shared fan-out to leave the idle-cleanup
   * schedule alone rather than re-arm it — see `TurnEndDisposition`.
   */
  private async publishSessionTerminalEnd(
    chatSessionId: string,
    disposition: sessionActivityReconciliation.TurnEndDisposition,
    options: { deferAlarm?: boolean } = {}
  ): Promise<void> {
    if (disposition.kind !== 'idle') {
      sessionState.terminalizeChatSessionActivity(
        this.sql,
        chatSessionId,
        disposition.kind === 'stopped'
          ? { activity: 'stopped', reason: SESSION_STOPPED_REASON }
          : { activity: 'error', statusError: disposition.statusError }
      );
    }

    await sessionActivityReconciliation.publishTurnEnd(
      this.sessionActivityHooks(),
      chatSessionId,
      disposition,
      options
    );
  }

  /**
   * @param options.deferAlarm Skip the alarm recomputation, for BATCH callers
   * that terminalize many sessions in one turn. `recalculateAlarm` re-reads all
   * nine alarm sources, so paying it per candidate is an N x full recompute
   * inside a single alarm tick (.claude/rules/47). A deferring caller MUST
   * recompute once when its batch completes.
   * @param options.explanation Says in an active chat why SAM ends it. It comes before the stop,
   * because readers leave the live connection when a chat ends, and in the same call, so that a
   * chat never says it ended when nothing tried to end it. A repeat with the same id adds nothing.
   */
  async stopSession(
    sessionId: string,
    options: {
      deferAlarm?: boolean;
      source?: 'workspace_eviction_finalization';
      guard?: sessions.SessionIdentityGuard;
      explanation?: sessions.SessionStopExplanation;
    } = {}
  ): Promise<boolean> {
    if (options.explanation && sessionReads.getSession(this.sql, sessionId)?.status === 'active') {
      const { messageId, content, toolMetadata } = options.explanation;
      try {
        await this.persistMessage(
          sessionId,
          'system',
          content,
          toolMetadata,
          messageId,
          options.guard
        );
      } catch (error) {
        // A chat that cannot take the explanation must still end.
        log.warn('session_stop_explanation_failed', { sessionId, ...serializeError(error) });
      }
    }
    let result: ReturnType<typeof sessions.stopSession>;
    try {
      result = sessions.stopSession(this.sql, sessionId, options.guard, options);
    } catch (error) {
      // An expected owner change is a refused stop, not a failed RPC. Keep the
      // decision at the DO mutation boundary so no successor mirror is touched.
      if (
        options.guard &&
        error instanceof Error &&
        (error.message.startsWith(`Session ${sessionId} cannot stopped: expected `) ||
          error.message === `Session ${sessionId} not found`)
      )
        return false;
      throw error;
    }
    if (result) {
      attention.resolveAttentionMarkersByKind(
        this.sql,
        sessionId,
        'reconciliation_checkin',
        null,
        'human',
        'session_stopped'
      );
      activity.recordActivityEventInternal(
        this.sql,
        'session.stopped',
        'system',
        null,
        result.workspaceId,
        sessionId,
        null,
        JSON.stringify({
          message_count: result.messageCount,
          ...(options.source ? { stop_source: options.source } : {}),
        })
      );
      try {
        materialization.materializeSession(
          this.sql,
          sessionId,
          materialization.resolveMaterializationPassConfig(this.env)
        );
      } catch (e) {
        log.error('materialize_session_on_stop_failed', { sessionId, error: String(e) });
      }
      this.scheduleSummarySync();
      this.broadcastEvent('session.stopped', { sessionId }, sessionId);
      // Best-effort: a session IS stopped once `chat_sessions` says so, and the
      // probe sweep remains the backstop for the mirror. Never turn a mirror
      // failure into a failed stop.
      try {
        await this.publishSessionTerminalEnd(sessionId, { kind: 'stopped' }, options);
      } catch (e) {
        log.error('session_terminal_end_publish_failed', {
          sessionId,
          outcome: 'stopped',
          ...serializeError(e),
        });
      }
      return true;
    }
    return false;
  }

  /** Validate wake authority at the local mutation boundary without a newer stop interleaving. */
  async repairSessionForSnapshotRecovery(
    sessionId: string,
    input: { workspaceId: string; taskId: string; recoveryAttemptId?: string | null }
  ): Promise<boolean> {
    const result = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        const projectId = this.getProjectId();
        const session = sessionReads.getSession(this.sql, sessionId);
        if (!projectId || !session) return { ok: true as const, value: false };
        if (session.taskId !== input.taskId) return { ok: true as const, value: false };
        if (session.status !== 'failed' && session.status !== 'stopped')
          return { ok: true as const, value: false };
        if (
          session.status === 'stopped' &&
          !sessions.hasEvictionStopEligibility(this.sql, sessionId)
        )
          return { ok: true as const, value: false };
        if (
          !(await projectDataPorts().sessions.hasAuthorizedRestorableSnapshotWakeClaim(this.env, {
            projectId,
            chatSessionId: sessionId,
            ...input,
          }))
        )
          return { ok: true as const, value: false };
        // D1 and DO have no shared transaction. Keep this proof adjacent to the
        // synchronous guarded mutation; all local terminal intent is serialized.
        const value = await this.sleepSession(sessionId, {
          failedOnly: session.status === 'failed',
          stoppedOnly: session.status === 'stopped',
          guard: {
            taskId: input.taskId,
            workspaceId: typeof session.workspaceId === 'string' ? session.workspaceId : null,
          },
        });
        return { ok: true as const, value };
      } catch (error) {
        // A rejected concurrency callback resets the DO. Return the failure
        // through the gate, then preserve the caller's rejection outside it.
        return { ok: false as const, error };
      }
    });
    if (!result.ok) throw result.error;
    return result.value;
  }

  async sleepSession(
    sessionId: string,
    options?: sessions.SleepSessionOptions & {
      runtimeGuard?: SessionSleepRuntimeGuard;
    }
  ): Promise<boolean> {
    const runtimeGuard = options?.runtimeGuard;
    if (runtimeGuard) {
      const outcome = await this.ctx.blockConcurrencyWhile(async () => {
        try {
          const updated = await guardedSessionSleep(
            this.env.DATABASE,
            this.sql,
            sessionId,
            runtimeGuard,
            () => this.applySessionSleep(sessionId, options)
          );
          return { ok: true as const, updated };
        } catch (error) {
          // Rejecting the gate callback resets the DO. Surface lookup failures
          // to the RPC caller after releasing the gate instead.
          return { ok: false as const, error };
        }
      });
      if (!outcome.ok) throw outcome.error;
      return outcome.updated;
    }
    return this.applySessionSleep(sessionId, options);
  }

  private applySessionSleep(sessionId: string, options?: sessions.SleepSessionOptions): boolean {
    const updated = sessions.sleepSession(this.sql, sessionId, options);
    if (updated) {
      // Most sessions worth searching are sleeping, not stopped, and every
      // streaming token is its own row — so without this the transcript stays
      // unsearchable until the session terminalizes. The pass is incremental
      // (watermark-based), so a session that sleeps and wakes repeatedly pays
      // for its new tail each time, not for its whole history.
      try {
        materialization.materializeSession(
          this.sql,
          sessionId,
          materialization.resolveMaterializationPassConfig(this.env)
        );
      } catch (e) {
        log.error('materialize_session_on_sleep_failed', { sessionId, error: String(e) });
      }
      this.scheduleSummarySync();
      this.broadcastEvent('session.updated', { sessionId, status: 'sleeping' }, sessionId);
    }
    return updated;
  }

  async wakeSession(
    sessionId: string,
    workspaceId: string,
    taskId: string,
    options?: sessions.WakeSessionOptions
  ): Promise<boolean> {
    const updated = sessions.wakeSession(this.sql, sessionId, workspaceId, taskId, options);
    if (updated) {
      this.scheduleSummarySync();
      this.broadcastEvent(
        'session.updated',
        {
          sessionId,
          workspaceId,
          taskId,
          status: sessionReads.getSession(this.sql, sessionId)?.status,
        },
        sessionId
      );
    }
    return updated;
  }

  /**
   * Broadcast live wake progress for a sleeping conversation.
   *
   * Called by the replacement TaskRunner at each execution-step transition so the
   * wake banner updates without waiting for the client's poll. Emit-only — D1
   * remains the durable record, so a missed broadcast is recovered by the next
   * hydrate (`routes/chat/wake-state.ts`). See `session-wake-progress.ts`.
   */
  async publishSessionWakeProgress(
    input: sessionWakeProgress.SessionWakeProgressInput
  ): Promise<void> {
    sessionWakeProgress.publishSessionWakeProgress(
      {
        broadcastEvent: (type, payload, sessionId) => this.broadcastEvent(type, payload, sessionId),
      },
      input,
      Date.now()
    );
  }

  /** null rejects authority; a nonnegative count (including a duplicate zero) acknowledges it. */
  async signalSessionWakeReady(
    input: sessionWakeReady.SessionWakeReadyInput
  ): Promise<number | null> {
    // Authority reads must be serialized with dedup writes: an older RPC suspended in D1
    // cannot overwrite a newer fence and make its duplicate appear novel.
    const run = this.wakeReadyLock.then(async () => {
      this.ensureProjectId(input.projectId);
      if (isProjectDataArchiveExactRoutingEnabled(this.env))
        await assertExactWriteAllowed(
          this.env,
          input.projectId,
          input.chatSessionId,
          'signalSessionWakeReady'
        );
      messages.assertTranscriptWriteAllowed(
        this.sql,
        input.chatSessionId,
        'signalSessionWakeReady'
      );
      const activationGuard = sessionWakeReady.captureSessionWakeActivation(this.sql, input);
      if (!(await sessionWakeReady.isSessionWakeReadyCurrent(this.env, input))) return null;
      const now = Date.now();
      const { activated, released } = this.meteredStorage.transactionSync(() => {
        // A source intent may have been prepared while the D1 authority read awaited.
        messages.assertTranscriptWriteAllowed(
          this.sql,
          input.chatSessionId,
          'signalSessionWakeReady'
        );
        const activated = sessionWakeReady.activateSessionWakeReady(
          this.sql,
          input,
          activationGuard,
          now
        );
        return {
          activated,
          released: sessionWakeReady.isSessionWakeReadyLocallyAccepted(this.sql, input)
            ? sessionWakeReady.applySessionWakeReady(this.sql, input, now)
            : null,
        };
      });
      if (activated) {
        this.ctx.waitUntil(
          sessionWakeReady.recordSessionWakeActivation(input, now, (event) =>
            this.admitProjectEvent(event)
          )
        );
        this.scheduleSummarySync();
        this.broadcastEvent(
          'session.updated',
          {
            sessionId: input.chatSessionId,
            workspaceId: input.workspaceId,
            taskId: input.fence.runtime === 'vm' ? input.fence.taskId : undefined,
            status: 'active',
          },
          input.chatSessionId
        );
      }
      if (released === null) return null;
      // Re-arm even on duplicate: a previous RPC may have committed SQLite before alarm I/O failed.
      await this.recalculateAlarm();
      return released;
    });
    this.wakeReadyLock = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** @param options.deferAlarm See {@link ProjectData.stopSession}. */
  async failSession(
    sessionId: string,
    errorMessage: string | null = null,
    guard?: sessions.SessionIdentityGuard | null,
    options: { deferAlarm?: boolean } = {}
  ): Promise<boolean> {
    let result: { workspaceId: string | null; messageCount: number } | null;
    try {
      result = sessions.failSession(this.sql, sessionId, guard);
    } catch (err) {
      if (guard && isFailSessionIdentityGuardDenial(err, sessionId)) {
        log.info('fail_session_identity_guard_denied', {
          sessionId,
          taskId: guard.taskId ?? null,
          createdByUserId: guard.createdByUserId ?? null,
          workspaceId: guard.workspaceId ?? null,
        });
        return false;
      }
      throw err;
    }
    if (result) {
      activity.recordActivityEventInternal(
        this.sql,
        'session.failed',
        'system',
        null,
        result.workspaceId,
        sessionId,
        null,
        JSON.stringify({ message_count: result.messageCount, error: errorMessage })
      );
      try {
        materialization.materializeSession(
          this.sql,
          sessionId,
          materialization.resolveMaterializationPassConfig(this.env)
        );
      } catch (e) {
        log.error('materialize_session_on_fail_failed', { sessionId, error: String(e) });
      }
      this.scheduleSummarySync();
      this.broadcastEvent('session.failed', { sessionId }, sessionId);
      try {
        await this.publishSessionTerminalEnd(
          sessionId,
          { kind: 'failed', statusError: errorMessage ?? SESSION_FAILED_REASON },
          options
        );
      } catch (e) {
        log.error('session_terminal_end_publish_failed', {
          sessionId,
          outcome: 'failed',
          ...serializeError(e),
        });
      }
      return true;
    }
    return false;
  }

  async reconcileTerminalTaskSessions(
    input: terminalSessionReconciliation.TerminalSessionReconciliationInput = {}
  ): Promise<terminalSessionReconciliation.TerminalSessionReconciliationStats> {
    const projectId = this.getProjectId();
    if (!projectId) return terminalSessionReconciliation.emptyTerminalSessionReconciliationStats();
    // This sweep terminalizes up to MAX_TERMINAL_SESSION_RECONCILE_BATCH_SIZE
    // sessions inside ONE alarm tick, so it defers the alarm recomputation and
    // pays it once below rather than once per candidate — otherwise every
    // candidate re-reads all nine alarm sources (.claude/rules/47).
    const stats = await terminalSessionReconciliation.reconcileTerminalTaskSessions(
      this.sql,
      this.env,
      projectId,
      {
        stopSession: (sessionId) => this.stopSession(sessionId, { deferAlarm: true }),
        failSession: (sessionId, errorMessage) =>
          this.failSession(sessionId, errorMessage, null, { deferAlarm: true }),
      },
      input
    );
    if (stats.stopped > 0 || stats.failed > 0) {
      await this.recalculateAlarm();
    }
    return stats;
  }

  async recordInitialAttachmentDelivery(
    sessionId: string,
    workspaceId: string,
    deliveryState: 'failed' | 'queued'
  ): Promise<void> {
    await this.withArchiveTranscriptLock(() => {
      const messageId = labelInitialAttachmentDelivery(
        this.sql,
        sessionId,
        workspaceId,
        deliveryState
      );
      if (messageId)
        this.broadcastEvent(
          'mailbox.delivery_updated',
          {
            promptMessageId: messageId,
            deliveryState,
          },
          sessionId
        );
    });
  }

  async persistMessage(
    sessionId: string,
    role: string,
    content: string,
    toolMetadata: string | null,
    messageId?: string,
    guard?: sessions.SessionIdentityGuard | null
  ): Promise<string> {
    return this.withArchiveTranscriptLock(() =>
      messagePersistence.persistMessageWithSideEffects(
        this.sql,
        this.env,
        this.messagePersistenceHooks(),
        sessionId,
        role,
        content,
        // Worker callers never write notices this way; a notice only enters through
        // acceptPromptDelivery or in-DO server code, so this boundary drops one.
        withoutSamNotice(toolMetadata, sessionId, messageId ?? 'unassigned'),
        messageId,
        guard
      )
    );
  }

  async persistMessageBatch(
    sessionId: string,
    batchMessages: Array<{
      messageId: string;
      role: string;
      content: string;
      toolMetadata: string | null;
      timestamp: string;
      sequence?: number;
      origin?: string | null;
    }>,
    source?: MessageIngestSource
  ): Promise<messagePersistence.MessageBatchPersistenceResult> {
    return this.withArchiveTranscriptLock(async () => {
      const config = source
        ? ((await projectDataPorts().operations.messageMergeConfig?.(this.env)) ??
          DEFAULT_MESSAGE_MERGE_CONFIG)
        : DEFAULT_MESSAGE_MERGE_CONFIG;
      const metrics = emptyMessageIngestMetrics();
      const legacy = countLegacySockets(this.ctx, sessionId);
      metrics.legacySessionSocketsMax = legacy.session;
      // Informational only: project sockets get no transcript frames and never gate merging.
      metrics.legacyProjectSocketsMax = legacy.project;
      const legacyClient = legacy.session > 0;
      const toolLegacyClient = countLegacyToolSockets(this.ctx, sessionId);
      if (!config.enabled) refuseMerge(metrics, 'setting_disabled');
      else if (legacyClient) refuseMerge(metrics, 'legacy_client');
      return messagePersistence.persistMessageBatchWithSideEffects(
        this.sql,
        this.env,
        this.messagePersistenceHooks(),
        sessionId,
        batchMessages,
        {
          source,
          config: { ...config, enabled: config.enabled && !legacyClient, toolLegacyClient },
          metrics,
        }
      );
    });
  }

  /** Retire only unissued prompts of the exact cancelled task; later messages stay eligible. */
  async cancelUnissuedSessionPrompts(
    sessionId: string,
    taskId: string,
    options?: { acceptedBefore: number }
  ): Promise<import('./prompt-delivery-cancellation').CancelUnissuedSessionPromptsResult> {
    const retiredIds: string[] = [];
    const cancelled = await this.withArchiveTranscriptLock(() => {
      messages.assertTranscriptWriteAllowed(this.sql, sessionId, 'cancelUnissuedSessionPrompts');
      return this.meteredStorage.transactionSync(() =>
        cancelUnissuedSessionPrompts(
          this.sql,
          sessionId,
          taskId,
          this.getProjectId(),
          options?.acceptedBefore,
          (id) => retiredIds.push(id)
        )
      );
    });
    this.ctx.waitUntil(
      syncInboxReplyDeliveryVisibility(this.sql, this.env, this.getProjectId(), retiredIds)
    );
    // An uncertain retry can settle a wake batch without increasing the cancelled count.
    if (cancelled.matched) {
      this.recalculateAlarm().catch((error) =>
        log.warn('prompt_delivery.cancel_recalculate_alarm_failed', {
          sessionId,
          taskId,
          ...serializeError(error),
        })
      );
    }
    return cancelled;
  }

  async acceptPromptDelivery(input: AcceptPromptDeliveryInput): Promise<AcceptedPromptDelivery> {
    return this.withArchiveTranscriptLock(() =>
      durability.acceptPromptDelivery(this.sql, this.env, this.durabilityHooks(), input)
    );
  }

  /** The person's queued message a wake's fresh agent start carries (`fresh-start-queued-prompt.ts`). */
  async getFreshStartQueuedPrompt(targetSessionId: string): Promise<AgentMailboxMessage | null> {
    return freshStartQueuedPrompt(this.sql, targetSessionId);
  }

  async registerTaskWait(input: taskWaits.RegisterTaskWaitInput) {
    const config = resolveTaskWaitConfig(this.env);
    const created = this.meteredStorage.transactionSync(() =>
      taskWaits.createTaskWait(this.sql, config, {
        ...input,
        id: crypto.randomUUID(),
        wakeDeliveryId: crypto.randomUUID(),
      })
    );
    // Best-effort low-latency nudge; the periodic alarm remains the correctness
    // backstop. The subscription is already committed above, so a reconcile
    // failure caused by some OTHER subscription in this project must not fail
    // this registration back to the caller. Note this sweep is also bounded by
    // `maxCandidatesPerAlarm`, so a busy project may not process the new
    // subscription until the next alarm tick.
    try {
      await this.reconcileTaskWaits();
    } catch (error) {
      log.warn('task_wait.register_reconcile_failed', {
        subscriptionId: created.subscription.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return {
      created: created.created,
      subscription: taskWaits.getTaskWait(this.sql, created.subscription.id),
    };
  }

  getTaskWait(subscriptionId: string) {
    return taskWaits.getTaskWait(this.sql, subscriptionId);
  }

  async reconcileTaskWaits(childTaskId?: string) {
    // Awaited, not returned: a synchronous throw inside `processTaskWaits` rejects its promise
    // before a returned promise is adopted, and workerd then reports the rejection as unhandled
    // even though the alarm section catches it.
    return await processTaskWaits(
      this.sql,
      this.env,
      {
        getProjectId: () => this.getProjectId(),
        transactionSync: (callback) => this.meteredStorage.transactionSync(callback),
        acceptPromptDelivery: (input) =>
          durability.acceptPromptDelivery(this.sql, this.env, this.durabilityHooks(), input),
        recalculateAlarm: () => this.recalculateAlarm(),
      },
      { childTaskId }
    );
  }

  private durabilityHooks(): durability.DurabilityFoundationHooks {
    return {
      getProjectId: () => this.getProjectId(),
      transactionSync: (callback) => this.meteredStorage.transactionSync(callback),
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      recalculateAlarm: () => this.recalculateAlarm(),
      scheduleSummarySync: () => this.scheduleSummarySync(),
      broadcastEvent: (type, payload, sessionId) => this.broadcastEvent(type, payload, sessionId),
      armIdleCleanup: (chatSessionId) => {
        idleCleanup.resetIdleCleanup(this.sql, this.env, chatSessionId);
      },
      nudgeDeliveries: (chatSessionId) =>
        promptDelivery.nudgePromptDeliveriesForTarget(this.sql, chatSessionId),
      closeQuestionAsks: (sessionId, messageId, messageCreatedAt) =>
        this.closeQuestionAsks(sessionId, messageId, messageCreatedAt),
    };
  }

  /** A person's chat message answers the chat's open questions in D1 `asks` (inbox slice G). */
  private async closeQuestionAsks(
    sessionId: string,
    messageId: string | null,
    messageCreatedAt: number
  ): Promise<number> {
    // The person is back in the chat: its open questions are answered and its system error
    // items (inbox slice E) close too. Two independent D1 writes, sent together.
    const [closed] = await Promise.all([
      questionAsks.closeQuestionAsksForHumanMessage(
        this.env,
        { projectId: this.getProjectId(), sessionId, messageId, messageCreatedAt },
        (type, payload, targetSessionId) => this.broadcastEvent(type, payload, targetSessionId)
      ),
      questionAsks.closeChatErrorAsksForHumanMessage(this.env, {
        projectId: this.getProjectId(),
        sessionId,
      }),
    ]);
    // Any person's message releases a question hold, including the one an archive leaves when
    // no question is open any more (`holdReconciliationAfterArchive`).
    if (releaseQuestionHold(this.sql, sessionId)) await this.recalculateAlarm();
    return closed;
  }

  /** The chats' open questions from D1 `asks`, merged into their attention (inbox slice G). */
  private async withQuestionAttention(
    sessions: Record<string, unknown>[]
  ): Promise<Record<string, unknown>[]> {
    const projectId = this.getProjectId();
    const sessionIds = sessions
      .map((session) => session.id)
      .filter((id): id is string => typeof id === 'string');
    if (!projectId || sessionIds.length === 0) return sessions;
    const questions = await readOpenQuestionAttention(this.env.DATABASE, {
      projectId,
      sessionIds,
      now: Date.now(),
    });
    if (questions.size === 0) return sessions;
    return sessions.map((session) => {
      const question = typeof session.id === 'string' ? questions.get(session.id) : undefined;
      return question
        ? { ...session, attention: preferAttention(session.attention, question) }
        : session;
    });
  }

  /**
   * Fan-out for a reconciled terminal activity transition. Every consumer of
   * "is this session mid-prompt" is served from this one place so a future
   * consumer cannot be added without inheriting the reconciliation.
   */
  private sessionActivityHooks(): sessionActivityReconciliation.SessionActivityReconciliationHooks {
    return {
      broadcastEvent: (type, payload, sessionId) => this.broadcastEvent(type, payload, sessionId),
      nudgeDeliveries: (chatSessionId) =>
        promptDelivery.nudgePromptDeliveriesForTarget(this.sql, chatSessionId),
      armIdleCleanup: (chatSessionId) => {
        idleCleanup.resetIdleCleanup(this.sql, this.env, chatSessionId);
      },
      recalculateAlarm: () => this.recalculateAlarm(),
    };
  }

  private messagePersistenceHooks(): messagePersistence.MessagePersistenceHooks {
    return {
      isLegacyToolClient: (sessionId) => countLegacyToolSockets(this.ctx, sessionId),
      recordMessageIngest: (metrics) => this.rowUsage.recordMessageIngest(metrics),
      transactionSync: (fn) => this.meteredStorage.transactionSync(fn),
      recalculateAlarm: () => this.recalculateAlarm(),
      scheduleSummarySync: () => this.scheduleSummarySync(),
      broadcastEvent: (type, payload, sessionId) => this.broadcastEvent(type, payload, sessionId),
      closeQuestionAsks: (sessionId, messageId, messageCreatedAt) =>
        this.closeQuestionAsks(sessionId, messageId, messageCreatedAt),
    };
  }

  private async withArchiveTranscriptLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.archiveTranscriptLock.then(() => fn());
    this.archiveTranscriptLock = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async linkSessionToWorkspace(
    sessionId: string,
    workspaceId: string,
    guard?: sessions.SessionIdentityGuard | null
  ): Promise<void> {
    sessions.linkSessionToWorkspace(this.sql, sessionId, workspaceId, guard);
    this.recalculateAlarm().catch((err) =>
      log.warn('schedule_workspace_idle_alarm_after_link_failed', {
        workspaceId,
        ...serializeError(err),
      })
    );
    // `workspace_id` is part of the D1 session index; without this the column
    // drifted until some unrelated write happened to resync the project.
    this.scheduleSummarySync();
    this.broadcastEvent('session.updated', { sessionId, workspaceId }, sessionId);
  }

  async listSessions(
    status: string | null,
    limit: number = 20,
    offset: number = 0,
    taskId: string | null = null,
    createdByUserId: string | null = null
  ): Promise<{ sessions: Record<string, unknown>[]; total: number; hasMore: boolean }> {
    const result = sessionReads.listSessions(
      this.sql,
      status,
      limit,
      offset,
      taskId,
      createdByUserId
    );
    const sessions = await this.withQuestionAttention(result.sessions);
    return {
      sessions: sessions.map((s) => this.addBaseDomain(s)),
      total: result.total,
      hasMore: result.hasMore,
    };
  }

  async getSessionsByTaskIds(taskIds: string[]): Promise<Array<Record<string, unknown>>> {
    const sessions = await this.withQuestionAttention(
      sessionReads.getSessionsByTaskIds(this.sql, taskIds)
    );
    return sessions.map((s) => this.addBaseDomain(s));
  }

  /**
   * One session. Its `attention` is the ProjectData marker summary only: this read sits on many
   * control loops, and nothing renders a single session's attention; the list reads above merge
   * open questions from D1 `asks` (inbox slice G).
   */
  async getSession(sessionId: string): Promise<Record<string, unknown> | null> {
    const result = sessionReads.getSession(this.sql, sessionId);
    return result ? this.addBaseDomain(result) : null;
  }

  async getToolChanges(sessionId: string, afterRevision?: number, legacyClient = false) {
    if (legacyClient) {
      const config = await projectDataPorts().operations.messageMergeConfig?.(this.env);
      if (config?.toolUpdatesEnabled && sealToolMerging(this.sql, sessionId)) {
        const metrics = emptyMessageIngestMetrics();
        metrics.toolSealedSessions = 1;
        this.rowUsage.recordMessageIngest(metrics);
      }
    }
    return readToolChanges(this.sql, this.env, sessionId, afterRevision);
  }

  async getMessages(
    sessionId: string,
    limit: number = 1000,
    before: MessageCursor | null = null,
    after: MessageCursor | null = null,
    roles?: string[],
    compact: boolean = false,
    order: 'asc' | 'desc' = 'desc'
  ) {
    const compactOptions = compact ? messages.resolveCompactMessageOptions(this.env) : undefined;
    return messages.getMessages(
      this.sql,
      sessionId,
      limit,
      before,
      after,
      roles,
      compact,
      order,
      compactOptions
    );
  }

  /**
   * Rows per statement for the streaming terminal-version hash and grouped-row loops.
   * Resolved here, at the DO boundary, so the coordinator never has to know it: the
   * memory ceiling this bounds belongs to this object, not to the Worker calling it.
   */
  private archiveHashPageRows(): number {
    return archiveSharding.resolveArchiveHashPageRows(this.env);
  }

  archiveSourceEstimateWrites(sessionId: string, factor: number, maxMessages: number): number {
    return estimateArchiveWrites(this.sql, sessionId, factor, maxMessages);
  }

  /**
   * Prepare the archive source intent without holding the transcript lock through the hash.
   *
   * The lock serializes every transcript write in the project (`persistMessage` takes it), so
   * hashing a 100k-message session under it would stall message persistence for every session
   * for seconds. Instead: fence the session and read its write generation under the lock, hash
   * in pages while yielding to other requests, then re-check the generation under the lock. The
   * write-generation triggers (migration 076) count every write to the hashed rows, including
   * writers that bypass the transcript fence, so an unchanged generation proves the pages saw
   * one consistent session.
   */
  async archiveSourcePrepareIntent(
    input: archiveSharding.ArchiveSourcePrepareInput
  ): Promise<archiveSharding.ArchiveSourcePrepareOutcome> {
    const prepared = { ...input, hashPageRows: input.hashPageRows ?? this.archiveHashPageRows() };
    // The inventory estimate reads only; a write landing between it and the fence below is
    // still caught by the terminal-version hash that follows.
    const estimateExceedsReservation = archiveSharding.estimateExceedsReservation(
      this.sql,
      prepared
    );
    const begun = await this.withArchiveTranscriptLock(() =>
      archiveSharding.beginArchiveSourcePrepare(this.sql, prepared, { estimateExceedsReservation })
    );
    if (begun.kind === 'refused') return begun.refusal;
    const terminalVersion = await archiveSharding.computeTerminalVersion(
      this.sql,
      prepared.sessionId,
      {
        hashPageRows: prepared.hashPageRows,
        yieldBetweenPages: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
      }
    );
    return this.withArchiveTranscriptLock(() =>
      archiveSharding.completeArchiveSourcePrepare(this.sql, prepared, begun, terminalVersion)
    );
  }

  archiveSourceAbandonIntent(
    input: archiveSharding.ArchiveSourceAbandonIntentInput
  ): Promise<archiveSharding.ArchiveSourceAbandonIntentResult> {
    return this.withArchiveTranscriptLock(async () =>
      this.meteredStorage.transactionSync(() =>
        archiveSharding.abandonArchiveSourceIntent(this.sql, input)
      )
    );
  }

  archiveSourceInspectIntent(
    input: archiveSharding.ArchiveSourceInspectIntentInput
  ): archiveSharding.ArchiveSourceInspectIntentResult {
    return archiveSharding.inspectArchiveSourceIntent(this.sql, input);
  }

  async archiveSourceExportChunk(
    input: archiveSharding.ArchiveSourceExportChunkInput
  ): Promise<import('../archive/contract').ProjectDataArchiveChunk> {
    return this.withArchiveTranscriptLock(() =>
      archiveSharding.exportArchiveChunk(this.sql, input)
    );
  }

  archiveSourceMarkTargetSealed(input: {
    sessionId: string;
    migrationId: string;
    sourceIntentToken: string;
    targetAggregateSha256: string;
    now: number;
  }): boolean {
    return this.meteredStorage.transactionSync(() =>
      archiveSharding.markSourceTargetSealed(this.sql, input)
    );
  }

  archiveSourceMarkRecoveryManifestPersisted(input: {
    sessionId: string;
    migrationId: string;
    sourceIntentToken: string;
    targetAggregateSha256: string;
    r2ManifestKey: string;
    now: number;
  }): boolean {
    return this.meteredStorage.transactionSync(() =>
      archiveSharding.markSourceRecoveryManifestPersisted(this.sql, input)
    );
  }

  async archiveSourceReclaimPage(
    input: archiveSharding.ArchiveSourceReclaimPageInput
  ): Promise<archiveSharding.ArchiveSourceReclaimPageResult> {
    return this.withArchiveTranscriptLock(() =>
      measureArchiveSql(this.sql, input.sessionId, 'source_reclaim', async (sql) =>
        archiveSharding.reclaimArchiveSourcePage(
          sql,
          input,
          this.meteredStorage.transactionSync.bind(this.meteredStorage)
        )
      )
    );
  }

  archiveSourceListReclaimPending(input: {
    projectId: string;
    limit: number;
    sessionId?: string | null;
  }): Array<{ sessionId: string; migrationId: string; flippedAt: number | null; fenced: boolean }> {
    return archiveSharding.listArchiveSourceReclaimPending(this.sql, input);
  }

  async archiveSourceFinalizeDelete(
    input: archiveSharding.ArchiveSourceFinalizeDeleteInput
  ): Promise<archiveSharding.ArchiveSourceFinalizeDeleteResult> {
    return this.withArchiveTranscriptLock(() =>
      measureArchiveSql(this.sql, input.sessionId, 'source_delete', (sql) =>
        archiveSharding.finalizeSourceDelete(
          sql,
          {
            ...input,
            hashPageRows: input.hashPageRows ?? this.archiveHashPageRows(),
          },
          this.meteredStorage.transactionSync.bind(this.meteredStorage)
        )
      )
    );
  }

  /**
   * The flip for coordinators that unwind late-writer disagreements: same work and lock as
   * `archiveSourceFinalizeDelete`, but an eligibility or terminal-version disagreement returns
   * a typed refusal instead of throwing.
   */
  async archiveSourceFlip(
    input: archiveSharding.ArchiveSourceFinalizeDeleteInput
  ): Promise<
    archiveSharding.ArchiveSourceFinalizeDeleteResult | archiveSharding.ArchiveSourceFlipRefusal
  > {
    return this.withArchiveTranscriptLock(() =>
      measureArchiveSql(this.sql, input.sessionId, 'source_delete', (sql) =>
        archiveSharding.flipArchiveSource(
          sql,
          {
            ...input,
            hashPageRows: input.hashPageRows ?? this.archiveHashPageRows(),
          },
          this.meteredStorage.transactionSync.bind(this.meteredStorage)
        )
      )
    );
  }

  async archiveSourceRestoreChunk(
    input: archiveSharding.ArchiveSourceRestoreChunkInput
  ): Promise<archiveSharding.ArchiveSourceRestoreChunkResult> {
    return this.withArchiveTranscriptLock(() =>
      archiveSharding.restoreSourceArchiveChunk(this.sql, input)
    );
  }

  async archiveSourceMarkCopyBackRestored(input: {
    projectId: string;
    sessionId: string;
    migrationId: string;
    sourceOwnerName: string;
    targetOwnerName: string;
    targetGeneration: number;
    sourceIntentToken: string;
    expectedTerminalVersionSha256: string;
    now: number;
    hashPageRows?: number;
  }): Promise<boolean> {
    return this.withArchiveTranscriptLock(() =>
      archiveSharding.markSourceCopyBackRestored(this.sql, {
        ...input,
        hashPageRows: input.hashPageRows ?? this.archiveHashPageRows(),
      })
    );
  }

  archiveSourceGetMessages(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    limit: number = 1000,
    before: MessageCursor | null = null,
    after: MessageCursor | null = null,
    roles?: string[],
    compact: boolean = false,
    order: 'asc' | 'desc' = 'desc'
  ) {
    return archiveSharding.archiveSourceReadMessages(
      this.sql,
      this.env,
      input,
      limit,
      before,
      after,
      roles,
      compact,
      order
    );
  }

  /** The stored messages around one message, for reading a comment in its conversation. */
  archiveSourceGetMessageContext(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    request: messageContext.MessageContextRequest
  ): Promise<messageContext.MessageContextResult> {
    return messageContext.readSourceMessageContext(this.sql, this.env, input, request);
  }

  /** A transcript page counted in whole messages (`logical-transcript.ts`). */
  archiveSourceGetLogicalTranscript(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    request: logicalTranscript.LogicalTranscriptRequest
  ): Promise<logicalTranscript.LogicalTranscriptResult> {
    return logicalTranscript.readSourceLogicalTranscript(this.sql, this.env, input, request);
  }

  /** One whole message by any of its stored rows (`logical-message.ts`). */
  archiveSourceGetLogicalMessage(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    request: logicalMessage.LogicalMessageRequest
  ): Promise<logicalMessage.LogicalMessageResult> {
    return logicalMessage.readSourceLogicalMessage(this.sql, this.env, input, request);
  }

  archiveSourceGetMessageCount(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    roles?: string[]
  ): number {
    return archiveSharding.archiveSourceReadMessageCount(this.sql, input, roles);
  }

  async archiveSourceGetMessageToolContent(input: {
    projectId: string;
    sessionId: string;
    ownerName: string;
    generation: number;
    migrationId: string | null;
    messageId: string;
  }): Promise<toolPayloadArchive.MessageToolContentResult | null> {
    return archiveSharding.archiveSourceReadMessageToolContent(this.sql, this.env, input);
  }

  async archiveSourceGetArchivedToolPayloads(input: {
    owner: import('../archive/contract').ProjectDataArchiveExactReadInput;
    query: toolPayloadArchive.ArchivedToolPayloadQuery;
  }): Promise<toolPayloadArchive.ArchivedToolPayloadListResult> {
    return archiveSharding.archiveSourceReadArchivedToolPayloads(
      this.sql,
      this.env,
      input.owner.projectId,
      input.query,
      input.owner
    );
  }

  archiveSourceSearchMessagesWithCoverage(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    query: string,
    roles: string[] | null = null,
    limit: number = 10
  ) {
    const normalized = normalizeSearchQuery(query, this.env);
    return archiveSharding.archiveSourceSearchMessagesWithCoverage(
      this.sql,
      input,
      normalized.query,
      roles,
      limit,
      messages.resolveMessageSearchBounds(this.env)
    );
  }

  archiveTargetPrepare(
    input: archiveSharding.ArchiveTargetPrepareInput
  ): Promise<archiveSharding.ArchiveTargetPrepareResult> {
    return this.withArchiveTranscriptLock(async () =>
      this.meteredStorage.transactionSync(() =>
        archiveSharding.prepareArchiveTarget(this.sql, input)
      )
    );
  }

  async archiveTargetCommitChunk(
    input: archiveSharding.ArchiveTargetCommitChunkInput
  ): Promise<archiveSharding.ArchiveTargetCommitChunkResult> {
    return this.withArchiveTranscriptLock(() =>
      measureArchiveSql(this.sql, input.sessionId, 'target_commit', (sql) =>
        archiveSharding.commitArchiveTargetChunk(
          sql,
          input,
          this.env,
          this.meteredStorage.transactionSync.bind(this.meteredStorage)
        )
      )
    );
  }

  async archiveTargetSeal(
    input: archiveSharding.ArchiveTargetSealInput
  ): Promise<archiveSharding.ArchiveTargetSealResult> {
    return this.withArchiveTranscriptLock(() =>
      measureArchiveSql(this.sql, input.sessionId, 'target_seal', (sql) =>
        archiveSharding.sealArchiveTarget(
          sql,
          {
            ...input,
            hashPageRows: input.hashPageRows ?? this.archiveHashPageRows(),
          },
          this.env
        )
      )
    );
  }

  /** Remove an abandoned target copy in bounded pages (see `abandonArchiveTargetSessionPage`). */
  archiveTargetAbandonPage(
    input: archiveSharding.ArchiveTargetAbandonInput & { maxRows: number }
  ): Promise<archiveSharding.ArchiveTargetAbandonPageResult> {
    return this.withArchiveTranscriptLock(() =>
      archiveSharding.abandonArchiveTargetSessionPage(
        this.sql,
        input,
        this.meteredStorage.transactionSync.bind(this.meteredStorage)
      )
    );
  }

  /** Rotate a resumed claim's source-intent token without a re-prepare. */
  archiveSourceReattachToken(
    input: archiveSharding.ArchiveSourceInspectIntentInput & {
      sourceIntentToken: string;
      now: number;
    }
  ): Promise<boolean> {
    return this.withArchiveTranscriptLock(() =>
      archiveSharding.reattachArchiveSourceToken(this.sql, input)
    );
  }

  /** One bounded page of the pre-flip R2 verification of a sealed compact target. */
  async archiveTargetVerifyPage(
    input: archiveSharding.ArchiveTargetVerifyPageInput
  ): Promise<archiveSharding.ArchiveTargetVerifyPageResult> {
    return this.withArchiveTranscriptLock(() =>
      measureArchiveSql(this.sql, input.sessionId, 'target_seal', (sql) =>
        archiveSharding.verifyArchiveTargetPage(sql, this.env, input, {
          hashPageRows: this.archiveHashPageRows(),
          // Hashing the shard's grouped and tool rows yields between pages so archived-session
          // reads on this shard are served meanwhile; the target is sealed, so its rows are fixed.
          yieldBetweenPages: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
        })
      )
    );
  }

  /**
   * One-shot target abandon. Current coordinators use `archiveTargetAbandonPage`; this stays for
   * a previous build's coordinator calling a new object during a rollout.
   */
  archiveTargetAbandonSession(
    input: archiveSharding.ArchiveTargetAbandonInput
  ): Promise<archiveSharding.ArchiveTargetAbandonResult> {
    return this.withArchiveTranscriptLock(async () =>
      this.meteredStorage.transactionSync(() =>
        archiveSharding.abandonArchiveTargetSession(this.sql, {
          ...input,
          hashPageRows: input.hashPageRows ?? this.archiveHashPageRows(),
        })
      )
    );
  }

  archiveTargetInspectSession(
    input: archiveSharding.ArchiveTargetInspectInput
  ): archiveSharding.ArchiveTargetInspectResult {
    return archiveSharding.inspectArchiveTargetSession(this.sql, input);
  }

  async archiveTargetExportChunk(
    input: archiveSharding.ArchiveTargetExportChunkInput
  ): Promise<import('../archive/contract').ProjectDataArchiveChunk> {
    return this.withArchiveTranscriptLock(() =>
      archiveSharding.exportArchiveTargetChunk(this.sql, input, this.env)
    );
  }

  archiveTargetMarkRehomeExported(input: {
    projectId: string;
    sessionId: string;
    migrationId: string | null;
    targetOwnerName: string;
    targetGeneration: number;
    now: number;
  }): Promise<boolean> {
    return this.withArchiveTranscriptLock(async () =>
      this.meteredStorage.transactionSync(() =>
        archiveSharding.markArchiveTargetRehomeExported(this.sql, input)
      )
    );
  }

  archiveTargetGetMessages(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    limit: number = 1000,
    before: MessageCursor | null = null,
    after: MessageCursor | null = null,
    roles?: string[],
    compact: boolean = false,
    order: 'asc' | 'desc' = 'desc'
  ) {
    return archiveSharding.archiveTargetReadMessages(this.sql, this.env, input, {
      limit,
      before,
      after,
      roles,
      compact,
      order,
    });
  }

  async archiveTargetGetMessageToolContent(input: {
    projectId: string;
    sessionId: string;
    ownerName: string;
    generation: number;
    migrationId: string | null;
    messageId: string;
  }): Promise<toolPayloadArchive.MessageToolContentResult | null> {
    return archiveSharding.archiveTargetReadMessageToolContent(this.sql, this.env, input);
  }

  /** The stored messages around one message, from an archive shard's sealed copy. */
  archiveTargetGetMessageContext(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    request: messageContext.MessageContextRequest
  ): Promise<messageContext.MessageContextResult> {
    return messageContext.readTargetMessageContext(this.sql, this.env, input, request);
  }

  /** A whole-message transcript page from an archive shard's sealed copy. */
  archiveTargetGetLogicalTranscript(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    request: logicalTranscript.LogicalTranscriptRequest
  ): Promise<logicalTranscript.LogicalTranscriptResult> {
    return logicalTranscript.readTargetLogicalTranscript(this.sql, this.env, input, request);
  }

  /** One whole message from an archive shard's sealed copy. */
  archiveTargetGetLogicalMessage(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    request: logicalMessage.LogicalMessageRequest
  ): Promise<logicalMessage.LogicalMessageResult> {
    return logicalMessage.readTargetLogicalMessage(this.sql, this.env, input, request);
  }

  archiveTargetGetMessageCount(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    roles?: string[]
  ): number {
    return archiveSharding.archiveTargetReadMessageCount(this.sql, input, roles);
  }

  async archiveTargetGetArchivedToolPayloads(input: {
    owner: import('../archive/contract').ProjectDataArchiveExactReadInput;
    query: toolPayloadArchive.ArchivedToolPayloadQuery;
  }): Promise<toolPayloadArchive.ArchivedToolPayloadListResult> {
    return archiveSharding.archiveTargetReadArchivedToolPayloads(
      this.sql,
      this.env,
      input.owner.projectId,
      input.query,
      input.owner
    );
  }

  archiveTargetSearchMessages(
    input: import('../archive/contract').ProjectDataArchiveExactReadInput,
    query: string,
    roles: string[] | null = null,
    limit: number = 10
  ) {
    const normalized = normalizeSearchQuery(query, this.env);
    return this.withArchiveTranscriptLock(() =>
      archiveSharding.archiveTargetSearchMessages(
        this.sql,
        this.env,
        input,
        normalized.query,
        roles,
        limit
      )
    );
  }

  archiveTargetSearchProjectMessages(
    input: import('../archive/contract').ProjectDataArchiveOwnerRef,
    query: string,
    roles: string[] | null = null,
    limit: number = 10
  ) {
    const normalized = normalizeSearchQuery(query, this.env);
    return this.withArchiveTranscriptLock(() =>
      archiveSharding.archiveTargetSearchProjectMessages(
        this.sql,
        this.env,
        input,
        normalized.query,
        roles,
        limit
      )
    );
  }

  async getMessageToolContent(
    sessionId: string,
    messageId: string
  ): Promise<toolPayloadArchive.MessageToolContentResult | null> {
    const inlineContent = messages.getMessageToolContent(this.sql, sessionId, messageId);
    if (inlineContent === null) return null;
    if (inlineContent.length > 0) {
      return { content: inlineContent, source: 'inline' };
    }

    const archived = await toolPayloadArchive.readArchivedMessageToolContent(
      this.sql,
      this.env,
      this.getProjectId() ?? '',
      sessionId,
      messageId
    );
    return archived ?? { content: inlineContent, source: 'inline' };
  }

  async getArchivedToolPayloads(
    input: toolPayloadArchive.ArchivedToolPayloadQuery
  ): Promise<toolPayloadArchive.ArchivedToolPayloadListResult> {
    const projectId = this.getProjectId();
    if (!projectId) {
      return { projectId: '', payloads: [], count: 0, hasMore: false };
    }
    return toolPayloadArchive.listArchivedToolPayloads(this.sql, this.env, projectId, input);
  }

  getMessageCount(sessionId: string, roles?: string[]): number {
    return messages.getMessageCount(this.sql, sessionId, roles);
  }

  /** Bounded message search plus what its windows skipped, so callers can disclose it. */
  searchMessagesWithCoverage(
    query: string,
    sessionId: string | null = null,
    roles: string[] | null = null,
    limit: number = 10
  ) {
    const normalized = normalizeSearchQuery(query, this.env);
    const search = messages.searchMessagesWithCoverage(
      this.sql,
      normalized.query,
      sessionId,
      roles,
      limit,
      messages.resolveMessageSearchBounds(this.env)
    );
    return { ...search, query: normalized };
  }

  listCommentThreads(input: comments.ListCommentThreadsInput): comments.ListCommentThreadsResult {
    return comments.listCommentThreads(this.sql, this.env, input);
  }

  getCommentThread(input: { sessionId: string; threadId: string }): MessageCommentThread | null {
    return comments.getCommentThread(this.sql, input.sessionId, input.threadId);
  }

  createCommentThread(input: comments.CreateCommentThreadInput) {
    const result = this.meteredStorage.transactionSync(() =>
      comments.createCommentThread(this.sql, this.env, input)
    );
    if (result.changed) this.broadcastCommentThread(result.thread, 'thread_created');
    return { thread: result.thread, idempotent: result.idempotent };
  }

  createCommentReply(input: comments.CreateCommentReplyInput) {
    const result = this.meteredStorage.transactionSync(() =>
      comments.createCommentReply(this.sql, this.env, input)
    );
    if (result.changed) this.broadcastCommentThread(result.thread, 'reply_created');
    return {
      thread: result.thread,
      reply: result.reply,
      idempotent: result.idempotent,
    };
  }

  updateCommentThreadStatus(input: comments.UpdateCommentStatusInput) {
    const result = this.meteredStorage.transactionSync(() =>
      comments.updateCommentThreadStatus(this.sql, this.env, input)
    );
    if (result.changed) {
      this.broadcastCommentThread(result.thread, this.commentStatusEventReason(input.status));
    }
    return { thread: result.thread, idempotent: result.idempotent };
  }

  /**
   * Every comment thread in the project, both anchor kinds, newest activity
   * first. Backs `GET /api/projects/:projectId/comments`, which exists so the
   * inbox page costs one request instead of one per session plus one per file.
   *
   * Needs no project predicate: this Durable Object *is* the project, so every
   * comment row it holds already belongs to it.
   */
  listProjectCommentInbox(
    input: commentContracts.ListProjectCommentThreadsInput
  ): commentContracts.ProjectCommentInboxResult {
    return projectCommentInbox.listProjectCommentInbox(this.sql, this.env, input);
  }

  // --- Shared session access (DO migration 064) -------------------------------
  // Grants live beside `chat_sessions`, so one RPC answers "who may drive this session"
  // together with the session row. Logic lives in ./session-access.

  /** The session row plus the caller's access, for authorization checks. */
  getSessionAccess(input: { sessionId: string; userId: string }) {
    const access = sessionAccess.resolveSessionAccess(this.sql, input.sessionId, input.userId);
    const session = access.found ? sessionReads.getSession(this.sql, input.sessionId) : null;
    return { session: session ? this.addBaseDomain(session) : null, access };
  }

  /** The session row, the viewer's access and every active grant, for session detail. */
  getSessionWithAccessGrants(input: { sessionId: string; viewerUserId: string }) {
    const { session, access } = this.getSessionAccess({
      sessionId: input.sessionId,
      userId: input.viewerUserId,
    });
    return {
      session,
      access,
      grants: access.found
        ? sessionAccess.listActiveSessionAccessGrants(this.sql, input.sessionId)
        : [],
      undelivered: access.found
        ? sessionAccess.listUndeliveredSenderPrompts(this.sql, input.sessionId)
        : [],
    };
  }

  createSessionAccessGrant(input: Omit<sessionAccess.CreateSessionAccessGrantInput, 'now'>) {
    const retiredIds: string[] = [];
    const result = this.meteredStorage.transactionSync(() => {
      const created = sessionAccess.createSessionAccessGrant(this.sql, input, (id) =>
        retiredIds.push(id)
      );
      if (created.status === 'created' || created.status === 'renewed') {
        activity.recordActivityEventInternal(
          this.sql,
          'session.access_granted',
          'user',
          input.grantedByUserId,
          null,
          input.sessionId,
          null,
          JSON.stringify({
            grantId: created.grant.id,
            granteeUserId: created.grant.granteeUserId,
            parentGrantId: created.grant.parentGrantId,
            durationMinutes: created.grant.durationMinutes,
            expiresAt: created.grant.expiresAt,
            renewed: created.status === 'renewed',
          })
        );
      }
      return created;
    });
    if (retiredIds.length > 0)
      this.ctx.waitUntil(
        syncInboxReplyDeliveryVisibility(this.sql, this.env, this.getProjectId(), retiredIds)
      );
    if (result.status === 'created' || result.status === 'renewed') {
      this.broadcastEvent(
        'session.access.changed',
        { sessionId: input.sessionId, reason: result.status === 'created' ? 'granted' : 'renewed' },
        input.sessionId
      );
      this.broadcastEvent('activity.new', { eventType: 'session.access_granted' });
      // The expiry sweep must fire at the new end time.
      this.recalculateAlarm().catch((err) =>
        log.warn('session_access.recalculate_alarm_after_grant_failed', {
          sessionId: input.sessionId,
          ...serializeError(err),
        })
      );
    }
    return {
      result,
      grants: sessionAccess.listActiveSessionAccessGrants(this.sql, input.sessionId),
    };
  }

  revokeSessionAccessGrant(input: Omit<sessionAccess.RevokeSessionAccessGrantInput, 'now'>) {
    const result = this.meteredStorage.transactionSync(() => {
      const revoked = sessionAccess.revokeSessionAccessGrant(this.sql, input);
      if (revoked.status === 'revoked') {
        activity.recordActivityEventInternal(
          this.sql,
          'session.access_revoked',
          'user',
          input.actorUserId,
          null,
          input.sessionId,
          null,
          JSON.stringify({
            granteeUserId: input.granteeUserId,
            revokedGrantIds: revoked.revokedGrants.map((grant) => grant.id),
            cancelledDeliveryCount: revoked.cancelledDeliveryIds.length,
          })
        );
      }
      return revoked;
    });
    if (result.status === 'revoked') {
      this.ctx.waitUntil(
        syncInboxReplyDeliveryVisibility(
          this.sql,
          this.env,
          this.getProjectId(),
          result.cancelledDeliveryIds
        )
      );
      this.afterSessionAccessRevoked(input.sessionId, result.cancelledDeliveryIds.length);
    }
    return {
      result,
      grants: sessionAccess.listActiveSessionAccessGrants(this.sql, input.sessionId),
      undelivered: sessionAccess.listUndeliveredSenderPrompts(this.sql, input.sessionId),
    };
  }

  /** A member left or was removed from the project: revoke grants they hold or issued as owner. */
  revokeSessionAccessForDepartedMember(input: { userId: string }) {
    const revoked = this.meteredStorage.transactionSync(() => {
      const results = sessionAccess.revokeSessionAccessForDepartedMember(this.sql, input.userId);
      for (const entry of results) {
        activity.recordActivityEventInternal(
          this.sql,
          'session.access_revoked',
          'system',
          null,
          null,
          entry.sessionId,
          null,
          JSON.stringify({
            departedUserId: input.userId,
            revokedGrantIds: entry.revokedGrants.map((grant) => grant.id),
            cancelledDeliveryCount: entry.cancelledDeliveryIds.length,
          })
        );
      }
      return results;
    });
    for (const entry of revoked) {
      this.ctx.waitUntil(
        syncInboxReplyDeliveryVisibility(
          this.sql,
          this.env,
          this.getProjectId(),
          entry.cancelledDeliveryIds
        )
      );
      this.afterSessionAccessRevoked(entry.sessionId, entry.cancelledDeliveryIds.length);
    }
    return revoked;
  }

  /**
   * Alarm section: grants whose time ran out. Access already ended at `expires_at` (every
   * check reads server time); this cancels the grantees' undelivered prompts and tells open
   * clients so their composers lock without waiting for a refetch.
   */
  private processExpiredSessionAccess(): void {
    const expired = this.meteredStorage.transactionSync(() => {
      const results = sessionAccess.processExpiredSessionAccessGrants(this.sql);
      for (const entry of results) {
        activity.recordActivityEventInternal(
          this.sql,
          'session.access_expired',
          'system',
          null,
          null,
          entry.sessionId,
          null,
          JSON.stringify({
            expiredGrantIds: entry.expiredGrants.map((grant) => grant.id),
            granteeUserIds: entry.expiredGrants.map((grant) => grant.granteeUserId),
            cancelledDeliveryCount: entry.cancelledDeliveryIds.length,
          })
        );
      }
      return results;
    });
    for (const entry of expired) {
      this.ctx.waitUntil(
        syncInboxReplyDeliveryVisibility(
          this.sql,
          this.env,
          this.getProjectId(),
          entry.cancelledDeliveryIds
        )
      );
      this.broadcastEvent(
        'session.access.changed',
        { sessionId: entry.sessionId, reason: 'expired' },
        entry.sessionId
      );
    }
    if (expired.length > 0) {
      this.broadcastEvent('activity.new', { eventType: 'session.access_expired' });
    }
  }

  private afterSessionAccessRevoked(sessionId: string, cancelledDeliveries: number): void {
    this.broadcastEvent('session.access.changed', { sessionId, reason: 'revoked' }, sessionId);
    this.broadcastEvent('activity.new', { eventType: 'session.access_revoked' });
    // Cancelled deliveries may have been the target's head: let the alarm re-plan.
    if (cancelledDeliveries > 0) {
      this.recalculateAlarm().catch((err) =>
        log.warn('session_access.recalculate_alarm_after_revoke_failed', {
          sessionId,
          cancelledDeliveries,
          ...serializeError(err),
        })
      );
    }
  }

  // --- Project event subscriptions -----------------------------------------
  // Durable foundation only. These RPCs store normalized events, subscriptions,
  // matches, delivery batches, and attempts in this per-project DO. They do not
  // inject prompts, steer runtimes, spawn tasks, or expose API/MCP producers.

  async admitProjectEvent(
    input: projectEvents.AdmitProjectEventInput
  ): Promise<projectEvents.ProjectEventAdmissionResult> {
    const ciEvent = projectEvents.isGitHubCiProjectEvent(input);
    const skipUnsubscribedGitHubCi = ciEvent
      ? ((await projectDataPorts().operations.skipUnsubscribedGitHubCi?.(this.env)) ?? true)
      : false;
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    const previousRetentionAt = projectEvents.readSchedulerState(
      this.sql,
      input.projectId
    ).nextRetentionAt;
    const previousWakeAt = projectEvents.computeProjectEventMaterializationAlarmTime(
      this.sql,
      this.env,
      input.projectId,
      now
    );
    const result = this.meteredStorage.transactionSync(() =>
      projectEvents.admitProjectEvent(
        this.sql,
        this.env,
        this.getProjectId(),
        input,
        false,
        skipUnsubscribedGitHubCi
      )
    );
    if (ciEvent) this.rowUsage.setProjectEventStoragePolicy(skipUnsubscribedGitHubCi);
    if (result.outcome === 'skipped_no_subscriber') return result;
    const nextRetentionAt = projectEvents.readSchedulerState(
      this.sql,
      input.projectId
    ).nextRetentionAt;
    const nextWakeAt = projectEvents.computeProjectEventMaterializationAlarmTime(
      this.sql,
      this.env,
      input.projectId,
      now
    );
    // Duplicate/unmatched admissions generally leave both schedules unchanged.
    // Retain the cold-start and new-wake paths without rewriting alarm memory
    // or paying for setAlarm again on every webhook. Also repair missing section
    // memory (for example when wakes are enabled with already matched events).
    const missingSchedule =
      (nextRetentionAt !== null &&
        this.alarmSections.nextDueAt('project_event_retention') === null) ||
      (nextWakeAt !== null &&
        this.alarmSections.nextDueAt('project_event_wake_materialization') === null);
    if (
      previousRetentionAt !== nextRetentionAt ||
      previousWakeAt !== nextWakeAt ||
      missingSchedule ||
      this.alarmSchedulingFailed
    ) {
      this.rescheduleProjectEventAlarm(input.projectId);
    }
    return result;
  }

  /**
   * Re-arm after an event write outside the alarm. Admission makes wakes due; pull, ack and
   * cancel can end a chat's undelivered wake, which frees the next waiting subscription.
   */
  private rescheduleProjectEventAlarm(projectId: string): void {
    this.recalculateAlarm().catch((err) =>
      log.warn('schedule_project_event_alarm_failed', {
        projectId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
  }

  async createProjectSchedule(input: {
    projectId: string;
    userId: string;
    creatorChatSessionId: string | null;
    /** Only a person may schedule into a chat shared with them; see `ScheduleCreator`. */
    creator: ScheduleCreator;
    /** Who wrote the prompt; an agent-written one is delivered as a pointer (constitution XV). */
    promptAuthor: SchedulePromptAuthor;
    request: unknown;
  }) {
    this.ensureProjectId(input.projectId);
    if (this.getProjectId() !== input.projectId)
      throw new projectEvents.ProjectEventValidationError('Project binding mismatch');
    const request = expectJsonRecord(input.request, 'schedule request');
    const action = normalizeScheduledAction(
      request.action,
      scheduleLimits(this.env),
      resolveProjectEventLimits(this.env)
    );
    const replay =
      typeof request.idempotencyKey === 'string' &&
      this.sql
        .exec(
          `SELECT id FROM project_schedules WHERE project_id = ? AND creator_user_id = ? AND idempotency_key = ?`,
          input.projectId,
          input.userId,
          request.idempotencyKey.trim()
        )
        .toArray()[0];
    if (replay) await requireScheduleMember(this.env, input.projectId, input.userId);
    const authority = replay
      ? null
      : await requireScheduleAction(
          this.sql,
          this.env,
          input.projectId,
          input.userId,
          action,
          scheduleCreatorSharedAccess(input.creator)
        );
    // No await separates the check above from this write, so the grant it read is still current.
    const result = this.meteredStorage.transactionSync(() =>
      eventSchedules.createSchedule(
        this.sql,
        this.env,
        input.projectId,
        {
          userId: input.userId,
          chatSessionId: input.creatorChatSessionId,
          promptAuthor: input.promptAuthor,
          sharedAccessGrantId: authority?.writer.grantId ?? null,
        },
        input.request,
        Date.now()
      )
    );
    await this.recalculateAlarm();
    return {
      ...result,
      schedule: await withSingleScheduleExecution(this.sql, this.env, result.schedule),
    };
  }

  async getProjectSchedule(input: { projectId: string; userId: string; id: string }) {
    this.ensureProjectId(input.projectId);
    if (this.getProjectId() !== input.projectId)
      throw new projectEvents.ProjectEventValidationError('Project binding mismatch');
    await requireScheduleMember(this.env, input.projectId, input.userId, true);
    const schedule = eventSchedules.getSchedule(this.sql, input.projectId, input.id);
    return schedule ? await withSingleScheduleExecution(this.sql, this.env, schedule) : null;
  }

  async listProjectSchedules(input: {
    projectId: string;
    userId: string;
    cursor?: string;
    sessionId?: string;
    limit?: number;
  }) {
    this.ensureProjectId(input.projectId);
    if (this.getProjectId() !== input.projectId)
      throw new projectEvents.ProjectEventValidationError('Project binding mismatch');
    await requireScheduleMember(this.env, input.projectId, input.userId, true);
    const result = eventSchedules.listSchedules(this.sql, this.env, input.projectId, input);
    return {
      ...result,
      schedules: await withScheduleExecution(this.sql, this.env, result.schedules),
    };
  }

  async mutateProjectSchedule(input: {
    projectId: string;
    userId: string;
    id: string;
    operation: 'reschedule' | 'cancel';
    request: unknown;
  }) {
    this.ensureProjectId(input.projectId);
    if (this.getProjectId() !== input.projectId)
      throw new projectEvents.ProjectEventValidationError('Project binding mismatch');
    if (input.operation !== 'reschedule' && input.operation !== 'cancel')
      throw new projectEvents.ProjectEventValidationError('Invalid schedule mutation');
    await requireScheduleMember(this.env, input.projectId, input.userId);
    const result = this.meteredStorage.transactionSync(() =>
      input.operation === 'reschedule'
        ? eventSchedules.rescheduleSchedule(
            this.sql,
            this.env,
            input.projectId,
            input.id,
            input.request,
            Date.now()
          )
        : eventSchedules.cancelSchedule(
            this.sql,
            this.env,
            input.projectId,
            input.id,
            input.request,
            Date.now()
          )
    );
    await this.recalculateAlarm();
    return {
      ...result,
      schedule: await withSingleScheduleExecution(this.sql, this.env, result.schedule),
    };
  }

  async reconcileProjectSchedule(input: {
    projectId: string;
    userId: string;
    id: string;
    request: unknown;
  }) {
    this.ensureProjectId(input.projectId);
    if (this.getProjectId() !== input.projectId)
      throw new projectEvents.ProjectEventValidationError('Project binding mismatch');
    await requireScheduleMember(this.env, input.projectId, input.userId);
    const result = await reconcileSchedule(
      this.sql,
      this.env,
      input.projectId,
      input.id,
      input.request
    );
    await this.recalculateAlarm();
    return result;
  }

  async createProjectStandingWatch(input: { projectId: string; userId: string; request: unknown }) {
    this.ensureProjectId(input.projectId);
    if (this.getProjectId() !== input.projectId)
      throw new projectEvents.ProjectEventValidationError('Project binding mismatch');
    const request = expectJsonRecord(input.request, 'standing watch request');
    const action = normalizeScheduledAction(
      request.action,
      scheduleLimits(this.env),
      resolveProjectEventLimits(this.env)
    );
    // A standing watch outlives any grant, so it may only message chats its creator owns.
    await requireScheduleAction(
      this.sql,
      this.env,
      input.projectId,
      input.userId,
      action,
      OWNER_ONLY_SCHEDULE
    );
    const result = this.meteredStorage.transactionSync(() =>
      standingWatches.createWatch(
        this.sql,
        this.env,
        input.projectId,
        input.userId,
        input.request,
        Date.now()
      )
    );
    await this.recalculateAlarm();
    return result;
  }

  async getProjectStandingWatch(input: { projectId: string; userId: string; id: string }) {
    this.ensureProjectId(input.projectId);
    if (this.getProjectId() !== input.projectId)
      throw new projectEvents.ProjectEventValidationError('Project binding mismatch');
    await requireScheduleMember(this.env, input.projectId, input.userId, true);
    return standingWatches.getWatch(this.sql, input.projectId, input.id);
  }

  async listProjectStandingWatches(input: {
    projectId: string;
    userId: string;
    cursor?: string;
    sessionId?: string;
    limit?: number;
  }) {
    this.ensureProjectId(input.projectId);
    if (this.getProjectId() !== input.projectId)
      throw new projectEvents.ProjectEventValidationError('Project binding mismatch');
    await requireScheduleMember(this.env, input.projectId, input.userId, true);
    return standingWatches.listWatches(this.sql, this.env, input.projectId, input);
  }

  async mutateProjectStandingWatch(input: {
    projectId: string;
    userId: string;
    id: string;
    operation: 'update' | 'pause' | 'revoke';
    request: unknown;
  }) {
    this.ensureProjectId(input.projectId);
    if (this.getProjectId() !== input.projectId)
      throw new projectEvents.ProjectEventValidationError('Project binding mismatch');
    if (!['update', 'pause', 'revoke'].includes(input.operation))
      throw new projectEvents.ProjectEventValidationError('Invalid standing watch mutation');
    await requireScheduleMember(this.env, input.projectId, input.userId);
    if (input.operation === 'update') {
      await requireStandingWatchUpdate(
        this.sql,
        this.env,
        input.projectId,
        input.userId,
        input.id,
        input.request
      );
    }
    const result = this.meteredStorage.transactionSync(() =>
      input.operation === 'update'
        ? standingWatches.updateWatch(
            this.sql,
            this.env,
            input.projectId,
            input.id,
            input.request,
            Date.now()
          )
        : input.operation === 'pause'
          ? standingWatches.pauseWatch(
              this.sql,
              this.env,
              input.projectId,
              input.id,
              input.request,
              Date.now()
            )
          : standingWatches.revokeWatch(
              this.sql,
              this.env,
              input.projectId,
              input.id,
              input.request,
              Date.now()
            )
    );
    await this.recalculateAlarm();
    return result;
  }

  async publishProjectEventChannel(
    input: eventChannels.PublishProjectEventChannelInput
  ): Promise<eventChannels.PublishProjectEventChannelResult> {
    this.ensureProjectId(input.projectId);
    const prepared = await eventChannels.prepareChannelPublish(this.env, input);
    await requireChannelActorAuthority(this.env, prepared.projectId, prepared.actor);
    // Commit bounded maintenance progress independently; a capacity rejection in
    // the following admission transaction must not rewind the catalog walk.
    this.meteredStorage.transactionSync(() => {
      requireChannelActorChat(this.sql, prepared.actor);
      eventChannels.cleanupEmptyChannels(this.sql, this.env, prepared.projectId, Date.now());
    });
    const result = this.meteredStorage.transactionSync(() => {
      requireChannelActorChat(this.sql, prepared.actor);
      return eventChannels.publishChannel(this.sql, this.env, this.getProjectId(), prepared);
    });
    await this.recalculateAlarm();
    return result;
  }

  /** Preview: an ordinary agent message over its SAM-managed pair channel. */
  async sendAgentChannelMessage(
    input: SendAgentChannelMessageInput
  ): Promise<SendAgentChannelMessageResult> {
    this.ensureProjectId(input.projectId);
    const prepared = await agentMessageChannels.prepareAgentChannelMessage(this.env, input);
    await requireChannelActorAuthority(this.env, prepared.projectId, prepared.actor);
    // Same two-step shape as publishProjectEventChannel: bounded catalog
    // maintenance commits on its own, then the send is one transaction.
    this.meteredStorage.transactionSync(() => {
      requireChannelActorChat(this.sql, prepared.actor);
      eventChannels.cleanupEmptyChannels(this.sql, this.env, prepared.projectId, Date.now());
    });
    const result = this.meteredStorage.transactionSync(() => {
      requireChannelActorChat(this.sql, prepared.actor);
      return agentMessageChannels.sendAgentChannelMessage(
        this.sql,
        this.env,
        this.getProjectId(),
        prepared
      );
    });
    await this.recalculateAlarm();
    return result;
  }

  listProjectEventChannelSubscribers(
    input: eventChannels.ListProjectEventChannelSubscribersInput
  ): eventChannels.ProjectEventChannelSubscriberList {
    this.ensureProjectId(input.projectId);
    return eventChannels.listChannelSubscribers(this.sql, this.env, this.getProjectId(), input);
  }

  listProjectEventChannels(
    input: eventChannels.ListProjectEventChannelsInput
  ): eventChannels.ProjectEventChannelList {
    this.ensureProjectId(input.projectId);
    return eventChannels.listChannels(this.sql, this.env, this.getProjectId(), input);
  }

  getProjectEventChannelHistory(
    input: eventChannels.ProjectEventChannelHistoryInput
  ): eventChannels.ProjectEventChannelHistory {
    this.ensureProjectId(input.projectId);
    return this.meteredStorage.transactionSync(() =>
      eventChannels.channelHistory(this.sql, this.env, this.getProjectId(), input)
    );
  }

  async followProjectEventChannel(
    input: eventChannels.FollowProjectEventChannelInput
  ): Promise<eventChannels.FollowProjectEventChannelResult> {
    this.ensureProjectId(input.projectId);
    await requireChannelActorAuthority(this.env, input.projectId, input.actor);
    const result = this.meteredStorage.transactionSync(() => {
      requireChannelActorChat(this.sql, input.actor);
      return eventChannels.followChannel(this.sql, this.env, this.getProjectId(), input);
    });
    await this.recalculateAlarm();
    return result;
  }

  async catchUpProjectEventChannel(
    input: eventChannels.CatchUpProjectEventChannelInput
  ): Promise<eventChannels.FollowProjectEventChannelResult> {
    this.ensureProjectId(input.projectId);
    await requireChannelActorAuthority(this.env, input.projectId, input.actor);
    const result = this.meteredStorage.transactionSync(() => {
      requireChannelActorChat(this.sql, input.actor);
      return eventChannels.catchUpChannel(this.sql, this.env, this.getProjectId(), input);
    });
    await this.recalculateAlarm();
    return result;
  }

  createProjectEventSubscription(
    input: projectEvents.CreateProjectEventSubscriptionInput
  ): projectEvents.ProjectEventSubscriptionMutationResult {
    this.ensureProjectId(input.projectId);
    const result = this.meteredStorage.transactionSync(() =>
      projectEvents.createProjectEventSubscription(this.sql, this.env, this.getProjectId(), input)
    );
    this.recalculateAlarm().catch((err) =>
      log.warn('schedule_project_event_subscription_alarm_failed', {
        projectId: input.projectId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return result;
  }

  listProjectEventSubscriptions(
    input: projectEvents.ListProjectEventSubscriptionsInput
  ): projectEvents.ProjectEventSubscriptionListResult {
    this.ensureProjectId(input.projectId);
    return this.meteredStorage.transactionSync(() =>
      projectEvents.listProjectEventSubscriptions(this.sql, this.env, this.getProjectId(), input)
    );
  }

  getProjectEventSubscription(
    input: projectEvents.GetProjectEventSubscriptionInput
  ): projectEvents.ProjectEventSubscriptionMutationResult['subscription'] | null {
    this.ensureProjectId(input.projectId);
    return this.meteredStorage.transactionSync(() =>
      projectEvents.getProjectEventSubscription(this.sql, this.env, this.getProjectId(), input)
    );
  }

  cancelProjectEventSubscription(
    input: projectEvents.CancelProjectEventSubscriptionInput
  ): projectEvents.ProjectEventSubscriptionMutationResult {
    this.ensureProjectId(input.projectId);
    const result = this.meteredStorage.transactionSync(() =>
      projectEvents.cancelProjectEventSubscription(this.sql, this.env, this.getProjectId(), input)
    );
    this.rescheduleProjectEventAlarm(input.projectId);
    return result;
  }

  expireProjectEventSubscriptions(
    input: projectEvents.ExpireProjectEventSubscriptionsInput
  ): projectEvents.ProjectEventExpireSubscriptionsResult {
    this.ensureProjectId(input.projectId);
    return this.meteredStorage.transactionSync(() =>
      projectEvents.expireProjectEventSubscriptions(this.sql, this.env, this.getProjectId(), input)
    );
  }

  createProjectEventDeliveryBatch(
    input: projectEvents.CreateProjectEventDeliveryBatchInput
  ): projectEvents.ProjectEventDeliveryBatchMutationResult {
    this.ensureProjectId(input.projectId);
    return this.meteredStorage.transactionSync(() =>
      projectEvents.createProjectEventDeliveryBatch(this.sql, this.env, this.getProjectId(), input)
    );
  }

  listProjectEventSubscriptionEvents(
    input: projectEvents.ListProjectEventSubscriptionEventsInput
  ): projectEvents.ProjectEventSubscriptionEventListResult | null {
    this.ensureProjectId(input.projectId);
    const result = this.meteredStorage.transactionSync(() =>
      projectEvents.listProjectEventSubscriptionEvents(
        this.sql,
        this.env,
        this.getProjectId(),
        input
      )
    );
    this.rescheduleProjectEventAlarm(input.projectId);
    return result;
  }

  getProjectEvent(
    input: projectEvents.GetProjectEventInput
  ): projectEvents.ProjectEventSubscriptionEvent | null {
    this.ensureProjectId(input.projectId);
    const result = this.meteredStorage.transactionSync(() =>
      projectEvents.getProjectEvent(this.sql, this.env, this.getProjectId(), input)
    );
    this.rescheduleProjectEventAlarm(input.projectId);
    return result;
  }

  ackProjectEventDelivery(
    input: projectEvents.AckProjectEventDeliveryInput
  ): projectEvents.ProjectEventDeliveryAckResult | null {
    this.ensureProjectId(input.projectId);
    const result = this.meteredStorage.transactionSync(() =>
      projectEvents.ackProjectEventDelivery(this.sql, this.env, this.getProjectId(), input)
    );
    this.rescheduleProjectEventAlarm(input.projectId);
    return result;
  }

  listProjectEventDeliveryBatches(
    input: projectEvents.ListProjectEventDeliveryBatchesInput
  ): projectEvents.ProjectEventDeliveryBatchListResult {
    this.ensureProjectId(input.projectId);
    return this.meteredStorage.transactionSync(() =>
      projectEvents.listProjectEventDeliveryBatches(this.sql, this.env, this.getProjectId(), input)
    );
  }

  recordProjectEventDeliveryAttempt(
    input: projectEvents.RecordProjectEventDeliveryAttemptInput
  ): projectEvents.ProjectEventDeliveryAttemptMutationResult {
    this.ensureProjectId(input.projectId);
    return this.meteredStorage.transactionSync(() =>
      projectEvents.recordProjectEventDeliveryAttempt(
        this.sql,
        this.env,
        this.getProjectId(),
        input
      )
    );
  }

  listProjectEventDeliveryAttempts(
    input: projectEvents.ListProjectEventDeliveryAttemptsInput
  ): projectEvents.ProjectEventDeliveryAttemptListResult {
    this.ensureProjectId(input.projectId);
    return this.meteredStorage.transactionSync(() =>
      projectEvents.listProjectEventDeliveryAttempts(this.sql, this.env, this.getProjectId(), input)
    );
  }

  async getProjectEventRecentStatus(
    input: projectEvents.GetProjectEventRecentStatusInput
  ): Promise<projectEvents.ProjectEventRecentStatus> {
    this.ensureProjectId(input.projectId);
    const enabled =
      (await projectDataPorts().operations.skipUnsubscribedGitHubCi?.(this.env)) ?? true;
    const status = this.meteredStorage.transactionSync(() =>
      projectEvents.getProjectEventRecentStatus(this.sql, this.env, this.getProjectId(), input)
    );
    return { ...status, admission: this.rowUsage.projectEventAdmissions(enabled) };
  }

  validateProjectEventWakeRecoveryAuthority(
    input: projectEvents.ValidateProjectEventWakeRecoveryAuthorityInput
  ): boolean {
    this.ensureProjectId(input.projectId);
    return this.meteredStorage.transactionSync(() =>
      projectEvents.validateProjectEventWakeRecoveryAuthority(
        this.sql,
        this.env,
        this.getProjectId(),
        input
      )
    );
  }

  runProjectEventRetention(
    input: projectEvents.RunProjectEventRetentionInput
  ): projectEvents.ProjectEventRetentionResult {
    this.ensureProjectId(input.projectId);
    return this.meteredStorage.transactionSync(() =>
      projectEvents.runProjectEventRetention(this.sql, this.env, this.getProjectId(), input)
    );
  }

  // --- Library file comments ------------------------------------------------
  // File-scoped threads in the shared anchored comment tables (DO migration 073). Callers must have
  // already verified the file belongs to this project — the DO has no D1 access.

  listFileCommentThreads(
    input: libraryFileComments.ListFileCommentThreadsInput
  ): libraryFileComments.ListFileCommentThreadsResult {
    return libraryFileComments.listFileCommentThreads(this.sql, this.env, input);
  }

  createFileCommentThread(input: libraryFileComments.CreateFileCommentThreadInput) {
    const result = this.meteredStorage.transactionSync(() =>
      libraryFileComments.createFileCommentThread(this.sql, this.env, input)
    );
    return { thread: result.thread, idempotent: result.idempotent };
  }

  createFileCommentReply(input: libraryFileComments.CreateFileCommentReplyInput) {
    const result = this.meteredStorage.transactionSync(() =>
      libraryFileComments.createFileCommentReply(this.sql, this.env, input)
    );
    return {
      thread: result.thread,
      reply: result.reply,
      idempotent: result.idempotent,
    };
  }

  updateFileCommentThreadStatus(input: libraryFileComments.UpdateFileCommentStatusInput) {
    const result = this.meteredStorage.transactionSync(() =>
      libraryFileComments.updateFileCommentThreadStatus(this.sql, this.env, input)
    );
    return { thread: result.thread, idempotent: result.idempotent };
  }

  // --- Inbox item comments (inbox slice H1) -----------------------------------
  // Discussion on a human task, scoped to its asks id (DO migration 081). Callers must have
  // already verified the item belongs to this project and the reader may see it; the DO has no D1.

  listInboxItemCommentThreads(
    input: inboxItemComments.ListInboxItemCommentThreadsInput
  ): ReturnType<typeof inboxItemComments.listInboxItemCommentThreads> {
    return inboxItemComments.listInboxItemCommentThreads(this.sql, this.env, input);
  }

  countInboxItemWatchers(projectId: string, itemId: string): number {
    return countInboxItemWatchers(this.sql, projectId, itemId);
  }

  renewInboxItemWatches(input: {
    projectId: string;
    itemId: string;
    open: boolean;
    closedGraceMs: number;
  }): number {
    return renewInboxItemWatches(this.sql, {
      ...input,
      now: Date.now(),
      lifetimeMs: resolveProjectEventLimits(this.env).wakeSubscriptionLifetimeMs,
    });
  }

  createInboxItemComment(
    input: inboxItemComments.CreateInboxItemCommentInput
  ): inboxItemComments.InboxItemCommentMutationResult {
    return this.meteredStorage.transactionSync(() =>
      inboxItemComments.createInboxItemComment(this.sql, this.env, input)
    );
  }

  materializeSession(sessionId: string): void {
    materialization.materializeSession(
      this.sql,
      sessionId,
      materialization.resolveMaterializationPassConfig(this.env)
    );
  }
  materializePendingSessions(limit?: number, scanLimit?: number) {
    const config = materialization.resolveMaterializationSweepConfig(this.env);
    return materialization.materializePendingSessions(
      this.sql,
      limit ?? config.limit,
      scanLimit ?? config.scanLimit,
      materialization.resolveMaterializationPassConfig(this.env)
    );
  }

  addIdeaUpdate(input: IdeaUpdateNote, minAgentIntervalMs: number) {
    return ideaUpdates.addIdeaUpdate(this.sql, input, minAgentIntervalMs);
  }
  listIdeaUpdates(ideaId: string, cursor: { createdAt: string; id: string } | null, limit: number) {
    return ideaUpdates.listIdeaUpdates(this.sql, ideaId, cursor, limit);
  }
  deleteIdeaUpdate(
    ideaId: string,
    updateId: string,
    actorUserId: string,
    canModerate: boolean,
    now: string
  ) {
    return ideaUpdates.deleteIdeaUpdate(this.sql, ideaId, updateId, actorUserId, canModerate, now);
  }
  recordResourceLink(input: links.LinkWrite, limits: links.LinkLimits) {
    return links.recordLink(this.sql, input, limits, this.sql.databaseSize);
  }
  removeResourceLink(input: Parameters<typeof links.removeLink>[1]) {
    return links.removeLink(this.sql, input);
  }
  listResourceLinks(
    kind: import('@simple-agent-manager/shared').LinkKind,
    id: string,
    cap: number
  ) {
    return links.listLinks(this.sql, kind, id, cap);
  }
  listLinksForTargets(
    kind: import('@simple-agent-manager/shared').LinkKind,
    ids: string[],
    perTargetCap: number,
    maxTargets: number
  ) {
    return links.listLinksForTargets(this.sql, kind, ids, perTargetCap, maxTargets);
  }
  getResourceLinkSnapshot(
    kind: import('@simple-agent-manager/shared').LinkKind,
    id: string,
    cap: number
  ) {
    return links.getLinkSnapshot(this.sql, kind, id, cap);
  }

  /** Batched: the work linked to many ideas at once, for the Ideas list. */
  async getIdeaWorkSnapshots(ideaIds: string[], caps: ideaWork.IdeaWorkLinkCaps) {
    const snapshots = ideaWork.getIdeaWorkSnapshots(this.sql, ideaIds, caps);
    const projectId = this.getProjectId();
    const sessionIds = ideaWork.ideaQuestionSessionIds(snapshots);
    if (projectId && sessionIds.length > 0) {
      ideaWork.mergeQuestionAsks(
        snapshots,
        await readOpenQuestionAttention(this.env.DATABASE, {
          projectId,
          sessionIds,
          now: Date.now(),
        })
      );
    }
    return snapshots;
  }

  async cacheCommands(
    agentType: string,
    cmds: Array<{ name: string; description: string }>
  ): Promise<void> {
    this.meteredStorage.transactionSync(() => {
      commands.saveCachedCommands(this.sql, agentType, cmds);
    });
  }

  async getCachedCommands(agentType?: string): Promise<commands.CachedCommand[]> {
    return commands.getCachedCommands(this.sql, agentType);
  }

  async recordActivityEvent(
    eventType: string,
    actorType: string,
    actorId: string | null,
    workspaceId: string | null,
    sessionId: string | null,
    taskId: string | null,
    payload: string | null
  ): Promise<string> {
    const id = activity.recordActivityEventInternal(
      this.sql,
      eventType,
      actorType,
      actorId,
      workspaceId,
      sessionId,
      taskId,
      payload
    );
    this.scheduleSummarySync();
    this.broadcastEvent('activity.new', { eventType, id });
    return id;
  }

  async listActivityEvents(
    eventType: string | null,
    limit: number = 50,
    before: number | null = null,
    sessionId: string | null = null
  ) {
    return activity.listActivityEvents(this.sql, eventType, limit, before, sessionId);
  }

  async markAgentCompleted(sessionId: string): Promise<void> {
    const now = sessions.markAgentCompleted(this.sql, sessionId);
    // `agent_completed_at` drives the derived `isIdle` flag the session list
    // renders, so the D1 index has to see it. Without this the sidebar's idle
    // badge stayed stale until an unrelated write resynced the project.
    this.scheduleSummarySync();
    this.broadcastEvent('session.agent_completed', { sessionId, agentCompletedAt: now }, sessionId);
  }

  cleanupWorkspaceActivity(workspaceId: string): void {
    activity.cleanupWorkspaceActivity(this.sql, workspaceId);
  }

  async scheduleIdleCleanup(
    sessionId: string,
    workspaceId: string,
    taskId: string | null
  ): Promise<{ cleanupAt: number }> {
    const result = idleCleanup.scheduleIdleCleanup(
      this.sql,
      this.env,
      sessionId,
      workspaceId,
      taskId
    );
    await this.recalculateAlarm();
    return result;
  }

  async finishBlockedSessionSleep(input: {
    snapshotId: string;
    chatSessionId: string;
    workspaceId: string;
    recordJson: string;
  }): Promise<boolean> {
    const { finishBlockedSessionSleep } = await import('./session-sleep-blocked-finalization');
    return finishBlockedSessionSleep(this.sql, this.env, this.getProjectId(), input, () =>
      this.failSession(
        input.chatSessionId,
        'Sleep blocked: workspace stop or recovery point could not be confirmed. Check the workspace before restarting.',
        { workspaceId: input.workspaceId }
      )
    );
  }

  async finishConfirmedSessionSleep(sessionId: string, workspaceId: string): Promise<boolean> {
    const { finishConfirmedSessionSleep } = await import('./idle-cleanup-attention');
    const result = await finishConfirmedSessionSleep(
      this.sql,
      this.env,
      this.getProjectId(),
      sessionId,
      workspaceId
    );
    if (result.applied) {
      await this.recalculateAlarm();
      this.scheduleSummarySync();
      if (result.markersResolved) {
        this.broadcastEvent('attention.resolved', {
          sessionId,
          count: result.markersResolved,
          reason: 'sleep_confirmed',
        });
      }
    }
    return result.applied;
  }

  async cancelIdleCleanup(sessionId: string): Promise<void> {
    idleCleanup.cancelIdleCleanup(this.sql, sessionId);
    await this.recalculateAlarm();
  }

  async resetIdleCleanup(sessionId: string): Promise<{ cleanupAt: number }> {
    const result = idleCleanup.resetIdleCleanup(this.sql, this.env, sessionId);
    await this.recalculateAlarm();
    return result;
  }

  async getCleanupAt(sessionId: string): Promise<number | null> {
    return idleCleanup.getCleanupAt(this.sql, sessionId);
  }

  async syncProviderLimitAttention(input: {
    projectId: string;
    taskId: string;
    sessionId: string;
  }): Promise<ProviderLimitAttentionResult> {
    return this.ctx.blockConcurrencyWhile(async () => {
      this.ensureProjectId(input.projectId);
      const result = await syncProviderLimitAttention(this.sql, this.env.DATABASE, input);
      if (result.changed) {
        this.scheduleSummarySync();
        this.broadcastEvent(
          result.blocked ? 'attention.created' : 'attention.resolved',
          {
            sessionId: input.sessionId,
            markerId: result.markerId,
            kind: 'provider_limit_blocked',
            reason: result.reason,
          },
          input.sessionId
        );
      }
      return result;
    });
  }

  /**
   * An agent asked a question that is now a D1 `asks` row (inbox slice G): it answers SAM's open
   * check-in, as a question marker did, and the chat list shows it live. Nothing is stored here.
   */
  async recordQuestionAsked(input: {
    sessionId: string;
    askId: string;
    createdAt: number;
    expiresAt: number | null;
    reason: string | null;
    options: string[];
  }): Promise<void> {
    const resolved = attention.resolveAttentionMarkersByKind(
      this.sql,
      input.sessionId,
      'reconciliation_checkin',
      null,
      'agent',
      'human_input_requested'
    );
    if (resolved > 0) {
      await this.recalculateAlarm();
      this.scheduleSummarySync();
    }
    this.broadcastEvent(
      'attention.created',
      {
        sessionId: input.sessionId,
        markerId: input.askId,
        kind: 'needs_input',
        createdAt: input.createdAt,
        expiresAt: input.expiresAt,
        reason: input.reason,
        options: input.options,
      },
      input.sessionId
    );
  }

  /**
   * The person archived a pending ACP interaction from their inbox (`attention.ts`,
   * `archiveInteractionMarkerFromInbox`): the marker stays unresolved. Returns rows changed.
   */
  archiveInteractionMarkerFromInbox(sessionId: string, markerId: string): number {
    const changed = attention.archiveInteractionMarkerFromInbox(this.sql, sessionId, markerId);
    if (changed > 0) {
      this.scheduleSummarySync();
      this.broadcastEvent(
        'attention.resolved',
        { sessionId, markerId, reason: 'archived' },
        sessionId
      );
    }
    return changed;
  }

  /**
   * The person archived a question in this chat: open chat views stop showing it, and SAM's
   * check-ins stay off the chat until `holdCheckinsUntil` or until the person writes in it
   * (`holdReconciliationAfterArchive`), so archiving does not nudge the agent (archive tells the
   * agent nothing; Raphaël, 2026-11-17).
   *
   * The archive closed its record before this call, so a person's message can land in between;
   * its persistence released a hold that did not exist yet. A message newer than `archivedAt`
   * therefore means no hold. `archivedAt` is absent only from an earlier build's call.
   */
  async recordQuestionArchived(input: {
    sessionId: string;
    askId: string;
    holdCheckinsUntil: number;
    archivedAt?: number;
  }): Promise<void> {
    const wroteSince =
      input.archivedAt !== undefined &&
      questionAsks.humanMessageSince(this.sql, input.sessionId, input.archivedAt);
    if (!wroteSince) {
      holdReconciliationAfterArchive(this.sql, input.sessionId, input.holdCheckinsUntil);
      await this.recalculateAlarm();
    }
    this.broadcastEvent(
      'attention.resolved',
      { sessionId: input.sessionId, markerId: input.askId, reason: 'archived' },
      input.sessionId
    );
  }

  /**
   * The agent cancelled its blocking question in D1 `asks` (`inbox_write` method `cancel`, inbox
   * slice D): the chat stops showing it as paused, as when a question is answered. Nothing is
   * stored here; the row is already closed.
   */
  async recordQuestionWithdrawn(input: { sessionId: string; askId: string }): Promise<void> {
    if (releaseQuestionHold(this.sql, input.sessionId)) await this.recalculateAlarm();
    this.broadcastEvent(
      'attention.resolved',
      { sessionId: input.sessionId, markerId: input.askId, reason: 'cancelled' },
      input.sessionId
    );
  }

  /**
   * The outcome of an expired question held in D1 `asks` (the inbox sweep expired the row): the
   * same task outcome a question marker's expiry has. A chat message from the person after the
   * question answered it, so then the task is left alone.
   */
  async expireQuestionAsk(input: {
    askId: string;
    sessionId: string;
    taskId: string | null;
    workspaceId: string | null;
    createdAt: number;
  }): Promise<{ outcome: 'expired' | 'answered_in_chat' }> {
    const answeredInChat = questionAsks.humanMessageSince(
      this.sql,
      input.sessionId,
      input.createdAt
    );
    if (!answeredInChat) {
      await attentionExpiry.failExpiredQuestionAsk(
        this.sql,
        this.env,
        {
          id: input.askId,
          sessionId: input.sessionId,
          taskId: input.taskId,
          workspaceId: input.workspaceId,
          createdAt: input.createdAt,
        },
        async (sessionId, errorMessage) => {
          await this.failSession(sessionId, errorMessage);
        },
        { projectId: this.getProjectId(), scheduleSummarySync: () => this.scheduleSummarySync() }
      );
    }
    if (releaseQuestionHold(this.sql, input.sessionId)) await this.recalculateAlarm();
    this.broadcastEvent(
      'attention.resolved',
      {
        sessionId: input.sessionId,
        markerId: input.askId,
        reason: answeredInChat ? 'human_message' : 'expired',
      },
      input.sessionId
    );
    return { outcome: answeredInChat ? 'answered_in_chat' : 'expired' };
  }

  async createAttentionMarker(
    opts: attention.CreateAttentionMarkerOpts
  ): Promise<{ id: string; createdAt: number; expiresAt: number | null }> {
    const result = attention.createAttentionMarker(this.sql, opts);
    await this.recalculateAlarm();
    // The D1 session index (Connector inbox, chat list badges) copies the attention summary; a
    // new question must reach it without waiting for the session's next message.
    this.scheduleSummarySync();
    this.broadcastEvent(
      'attention.created',
      {
        sessionId: opts.sessionId,
        markerId: result.id,
        kind: opts.kind,
        createdAt: result.createdAt,
        expiresAt: result.expiresAt,
        reason: opts.reason ?? null,
        options: opts.metadata ? attention.parseAttentionOptions(opts.metadata) : [],
      },
      opts.sessionId
    );
    return result;
  }

  prepareAttentionAnswer(sessionId: string, markerId: string, answer: string) {
    return attention.prepareAttentionAnswer(this.sql, sessionId, markerId, answer);
  }

  releaseAttentionAnswer(sessionId: string, markerId: string, answer: string): number {
    return attention.releaseAttentionAnswer(this.sql, sessionId, markerId, answer);
  }

  completeAttentionAnswer(sessionId: string, markerId: string, answer: string): Promise<number> {
    return this.completeAttentionClaim(sessionId, markerId, answer, 'answer');
  }

  /**
   * Inbox archive of a question (idea 01M7G03ZCQ6TM6CMEYDRKQ8ST9). Separate RPC names from the
   * answer methods, so a worker newer than this object fails closed instead of staging an empty
   * answer through the old signature.
   */
  prepareAttentionArchive(sessionId: string, markerId: string) {
    return attention.prepareAttentionAnswer(this.sql, sessionId, markerId, '', 'archive');
  }

  releaseAttentionArchive(sessionId: string, markerId: string): number {
    return attention.releaseAttentionAnswer(this.sql, sessionId, markerId, '', 'archive');
  }

  completeAttentionArchive(sessionId: string, markerId: string): Promise<number> {
    return this.completeAttentionClaim(sessionId, markerId, '', 'archive');
  }

  private async completeAttentionClaim(
    sessionId: string,
    markerId: string,
    answer: string,
    mode: attention.AttentionClaimMode
  ): Promise<number> {
    const count = attention.completeAttentionAnswer(this.sql, sessionId, markerId, answer, mode);
    if (count > 0) {
      await this.recalculateAlarm();
      this.scheduleSummarySync();
      this.broadcastEvent(
        'attention.resolved',
        {
          sessionId,
          markerId,
          count,
          reason: mode === 'archive' ? 'archived' : 'structured_answer',
        },
        sessionId
      );
    }
    return count;
  }

  async resolveAttentionMarkerById(
    markerId: string,
    actorType: string = 'system',
    reason: string = 'system_resolved'
  ): Promise<number> {
    const count = attention.resolveAttentionMarkerById(this.sql, markerId, actorType, reason);
    if (count > 0) {
      await this.recalculateAlarm();
      this.scheduleSummarySync();
      this.broadcastEvent('attention.resolved', { markerId, count, reason });
    }
    return count;
  }

  async resolveSessionAttentionMarkers(
    sessionId: string,
    resolvedByMessageId: string | null,
    actorType: string = 'human',
    reason: string = 'human_message'
  ): Promise<number> {
    const count = attention.resolveAttentionMarkers(
      this.sql,
      sessionId,
      resolvedByMessageId,
      actorType,
      reason
    );
    if (count > 0) {
      await this.recalculateAlarm();
      this.scheduleSummarySync();
      this.broadcastEvent('attention.resolved', { sessionId, count, reason }, sessionId);
    }
    return count;
  }

  hasPendingSessionHumanInput(sessionId: string, taskId: string, now: number) {
    return attention.hasPendingHumanInput(this.sql, sessionId, taskId, now);
  }

  getSessionAttentionSummary(sessionId: string) {
    return attention.getAttentionSummary(this.sql, sessionId);
  }

  getAttentionRequest(sessionId: string, markerId: string, userId: string) {
    const viewer = this.getSessionAccess({ sessionId, userId });
    return {
      ...viewer,
      marker: viewer.access.found
        ? attention.getAttentionMarker(this.sql, sessionId, markerId)
        : null,
    };
  }

  listActiveAttentionMarkers(sessionId: string) {
    return attention.listActiveAttentionMarkers(this.sql, sessionId);
  }

  /** One chat's run-receipt facts: tool calls, questions, last agent message (`run-receipt-facts.ts`). */
  getRunReceiptFacts(input: RunReceiptFactsInput) {
    return getRunReceiptFacts(this.sql, input);
  }

  /** Human follow-ups per run window, for Insights · Agent setups (`run-nudges.ts`). */
  countRunNudges(windows: RunNudgeWindow[], maxWindows: number) {
    return countRunNudges(this.sql, windows, maxWindows);
  }

  async createAcpSession(opts: {
    chatSessionId: string;
    initialPrompt: string | null;
    agentType: string | null;
    parentSessionId?: string | null;
    forkDepth?: number;
    id?: string;
  }) {
    const result = acpSessions.createAcpSession(this.sql, opts);
    const projectId = this.getProjectId();
    log.info('acp_session.created', {
      sessionId: result.id,
      chatSessionId: opts.chatSessionId,
      projectId,
      parentSessionId: opts.parentSessionId ?? null,
      forkDepth: opts.forkDepth ?? 0,
    });
    // A chat page opened before the agent session existed only learns
    // `agentSessionId` from the initial fetch, so push it: the usage-limit chip,
    // the ACP id in the header, and resume/recovery all key on it.
    this.broadcastEvent(
      'session.updated',
      { sessionId: opts.chatSessionId, agentSessionId: result.id },
      opts.chatSessionId
    );
    return result;
  }

  async getAcpSession(sessionId: string) {
    return acpSessions.getAcpSession(this.sql, sessionId);
  }

  async listAcpSessions(opts?: {
    chatSessionId?: string;
    status?: AcpSessionStatus;
    nodeId?: string;
    limit?: number;
    offset?: number;
  }) {
    return acpSessions.listAcpSessions(this.sql, opts);
  }

  async getTaskAcpLivenessSignals(opts: {
    chatSessionId: string;
    workspaceId: string;
    limit: number;
    nowMs?: number;
  }) {
    return readTaskAcpLivenessSignals(this.sql, this.env, opts);
  }

  async transitionAcpSession(
    sessionId: string,
    toStatus: AcpSessionStatus,
    opts: {
      actorType: AcpSessionEventActorType;
      actorId?: string | null;
      reason?: string | null;
      metadata?: Record<string, unknown> | null;
      workspaceId?: string;
      nodeId?: string;
      acpSdkSessionId?: string;
      errorMessage?: string;
    }
  ) {
    const projectId = this.getProjectId();
    const result = acpSessions.transitionAcpSession(this.sql, sessionId, toStatus, opts, projectId);
    if (toStatus === 'assigned' || toStatus === 'running') await this.scheduleHeartbeatAlarm();
    return result.session;
  }

  async prepareAcpSessionForFreshStart(
    sessionId: string,
    opts: {
      actorType: AcpSessionEventActorType;
      actorId?: string | null;
      reason?: string | null;
      metadata?: Record<string, unknown> | null;
      workspaceId: string;
      nodeId: string;
    }
  ) {
    const session = acpSessions.prepareAcpSessionForFreshStart(
      this.sql,
      sessionId,
      opts,
      this.getProjectId()
    );
    await this.scheduleHeartbeatAlarm();
    return session;
  }

  async updateHeartbeat(sessionId: string, nodeId: string): Promise<void> {
    acpSessions.updateHeartbeat(this.sql, sessionId, nodeId, this.getProjectId());
    await this.scheduleHeartbeatAlarm();
  }

  async reportActivity(
    sessionId: string,
    activity: string,
    extra?: {
      observedAt?: number | null;
      promptStartedAt?: number | null;
      agentType?: string | null;
      restartCount?: number | null;
      statusError?: string | null;
      runtimeWorkState?: 'inactive' | 'active' | 'settling';
      runtimeWorkCount?: number;
      runtimeWorkSource?: string;
      runtimeWorkProgressAt?: number | null;
      steeringSupported?: boolean;
      agentRestartStartedAt?: number | null;
    }
  ): Promise<ActivityReportOutcome> {
    return durability.reportActivity(this.sql, this.durabilityHooks(), sessionId, activity, extra);
  }

  getSessionState(sessionId: string) {
    return sessionState.getSessionState(this.sql, sessionId);
  }

  /** Whether the machine ever reported a prompt for this chat (`chatPromptEverReported`). */
  chatPromptEverReported(chatSessionId: string): boolean {
    return sessionState.chatPromptEverReported(this.sql, chatSessionId);
  }

  /** Awake chats whose agent is mid-turn (the Project Overview's Running now). */
  listWorkingChatSessionIds(): string[] {
    return sessionState.listWorkingChatSessionIds(this.sql);
  }

  /**
   * Record a control-plane-observed turn ending (cancel, force-stop, dead
   * target). Idempotent and compare-and-set: a working state that began after
   * `observedAt` belongs to a newer prompt and is left alone.
   */
  async recordSessionTurnEnd(
    sessionId: string,
    input: { reason: SessionActivityTerminalReason; observedAt: number }
  ): Promise<boolean> {
    const changed = sessionState.recordTurnEnd(this.sql, sessionId, {
      reason: input.reason,
      source: 'control_plane',
      observedAt: input.observedAt,
      // `observedAt` is a wall-clock instant captured before the caller's slow
      // VM call, so the question is "did a NEW turn begin since then?" — not
      // "did this turn make any progress since then?". Same-turn message
      // persistence advances `activity_at` constantly, which is exactly what
      // used to void a cancel issued while the agent was still emitting.
      guard: 'turn_start',
    });
    if (!changed) return false;
    const chatSessionId = sessionState.resolveActivityChatSessionId(this.sql, sessionId);
    // The TURN ended; the session lives on and may receive another prompt, so it
    // still wants an idle timer.
    await sessionActivityReconciliation.publishTurnEnd(this.sessionActivityHooks(), chatSessionId, {
      kind: 'idle',
    });
    return true;
  }

  getLatestPersistedPlan(sessionId: string) {
    return sessionState.getLatestPersistedPlan(this.sql, sessionId);
  }

  createCheckpointEpisode(input: CreateCheckpointEpisodeInput) {
    return durability.createCheckpointEpisode(this.sql, this.env, this.durabilityHooks(), input);
  }

  getCheckpointEpisode(episodeId: string) {
    return durability.checkpointEpisodeReads.get(this.sql, episodeId);
  }

  getCheckpointEpisodeByPrompt(acpSessionId: string, promptEpoch: number) {
    return durability.checkpointEpisodeReads.getByPrompt(this.sql, acpSessionId, promptEpoch);
  }

  listCheckpointEpisodes(sessionId: string, limit?: number) {
    return durability.checkpointEpisodeReads.list(this.sql, sessionId, limit);
  }

  transitionCheckpointEpisode(episodeId: string, input: CheckpointEpisodeTransitionInput) {
    return durability.transitionCheckpointEpisode(
      this.sql,
      this.env,
      this.durabilityHooks(),
      episodeId,
      input
    );
  }

  getDurableExecutionSnapshot(sessionId: string) {
    return durability.getDurableExecutionSnapshot(this.sql, this.env, sessionId);
  }

  async forkAcpSession(sessionId: string, contextSummary: string) {
    return acpSessions.forkAcpSession(
      this.sql,
      this.env,
      sessionId,
      contextSummary,
      this.getProjectId()
    );
  }

  async getAcpSessionLineage(sessionId: string) {
    return acpSessions.getAcpSessionLineage(this.sql, sessionId);
  }
  async listAcpSessionsByNode(nodeId: string, statuses: AcpSessionStatus[]) {
    return acpSessions.listAcpSessionsByNode(this.sql, nodeId, statuses);
  }

  /** Update heartbeats for all active ACP sessions on a node. Called from node heartbeat handler. */
  async updateNodeHeartbeats(nodeId: string): Promise<number> {
    const updated = acpSessions.updateNodeHeartbeats(this.sql, nodeId, this.getProjectId());
    if (updated > 0) await this.scheduleHeartbeatAlarm();
    return updated;
  }

  async getSummary(): Promise<SummaryData> {
    const activeCountRow = this.sql
      .exec("SELECT COUNT(*) as cnt FROM chat_sessions WHERE status = 'active'")
      .toArray()[0];
    const lastActivityRow = this.sql
      .exec('SELECT MAX(created_at) as latest FROM activity_events')
      .toArray()[0];
    const latest = lastActivityRow
      ? parseMaxLatest(lastActivityRow, 'project_data.last_activity')
      : null;
    const lastActivity = latest ? new Date(latest).toISOString() : new Date().toISOString();
    return {
      lastActivityAt: lastActivity,
      activeSessionCount: activeCountRow
        ? parseCountCnt(activeCountRow, 'project_data.active_sessions')
        : 0,
    };
  }

  async measureStorage(): Promise<storageSafety.ProjectDataStorageTelemetry | null> {
    const measurement = await storageSafety.measureAndPersistProjectDataStorage(
      this.sql,
      this.env,
      this.getProjectId(),
      'admin'
    );
    await this.recalculateAlarm();
    return measurement;
  }

  async runStorageEmergencyPurge(
    input: storageSafety.ProjectDataStorageEmergencyPurgeInput = {}
  ): Promise<storageSafety.ProjectDataStorageEmergencyPurgeResult> {
    const result = await storageSafety.runProjectDataStorageEmergencyPurge(
      this.sql,
      this.env,
      this.getProjectId(),
      input
    );
    await this.recalculateAlarm();
    return result;
  }

  async measureStorageRelief(
    input: storageReliefMeasurement.ProjectDataStorageReliefMeasureInput = {}
  ): Promise<storageReliefMeasurement.ProjectDataStorageReliefMeasureResult> {
    // Read-only, but it shares the cleanup mutex on purpose. The measurement reads a
    // candidate window and then re-reads each row's tool_metadata across an await to hash
    // it; a concurrent cleanup pass stripping that row in between would make the preflight
    // hash and size an already-stripped payload, so the eligible-byte total a human
    // approves against would be wrong. Execution still re-verifies the live hash, so this
    // protects evidence accuracy rather than data safety.
    return await this.withToolPayloadCleanupLock(() =>
      storageReliefMeasurement.measureProjectDataStorageReliefSlice(
        this.sql,
        this.env,
        storageSafety.resolveStorageSafetyConfig(this.env),
        input
      )
    );
  }

  async runGroupedFtsCleanup(): Promise<groupedFtsCleanup.ProjectDataGroupedFtsCleanupResult | null> {
    const config = storageSafety.resolveStorageSafetyConfig(this.env);
    await this.meteredStorage.sync();
    const result = await groupedFtsCleanup.runProjectDataGroupedFtsCleanup(
      this.sql,
      this.env,
      this.getProjectId(),
      config,
      {
        transactionSync: (callback) => this.meteredStorage.transactionSync(callback),
        allowStart: true,
        classifyStatus: (databaseSizeBytes) =>
          storageSafety.classifyStorageUsage(databaseSizeBytes, config),
      }
    );
    await this.recalculateAlarm();
    return result;
  }

  /**
   * Operator wall recovery: prunes grouped/FTS search rows delete-first so it can
   * run when the object is at its hard storage cap. Synchronous by design; see
   * `grouped-fts-wall-recovery.ts`. Deliberately does not touch the alarm, whose
   * scheduling writes are exactly what fails at the cap.
   */
  runGroupedFtsWallRecovery(
    request: groupedFtsWallRecovery.GroupedFtsWallRecoveryRequest
  ): groupedFtsWallRecovery.GroupedFtsWallRecoveryResult {
    const recoveryConfig = groupedFtsWallRecovery.resolveGroupedFtsWallRecoveryConfig(this.env);
    return groupedFtsWallRecovery.runGroupedFtsWallRecovery(
      this.sql,
      this.getProjectId(),
      {
        ...request,
        transactionRows: recoveryConfig.transactionRows,
        transactionBytes: recoveryConfig.transactionBytes,
      },
      storageSafety.resolveStorageSafetyConfig(this.env),
      { transactionSync: (callback) => this.meteredStorage.transactionSync(callback) }
    );
  }

  async runManualToolPayloadCleanup(
    input: ProjectDataManualToolPayloadCleanupInput
  ): Promise<ProjectDataManualToolPayloadCleanupResult> {
    const result = await this.withToolPayloadCleanupLock(() =>
      toolPayloadManualCleanup.runProjectDataManualToolPayloadCleanup(
        this.sql,
        this.env,
        this.getProjectId(),
        input,
        {
          transactionSync: (callback) => this.meteredStorage.transactionSync(callback),
        }
      )
    );
    await this.recalculateAlarm();
    return result;
  }

  private withToolPayloadCleanupLock<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.toolPayloadCleanupLock.then(operation);
    this.toolPayloadCleanupLock = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  protected runStorageSafetyAlarmLocked(): Promise<storageSafety.ProjectDataStorageAlarmResult> {
    return this.withToolPayloadCleanupLock(() =>
      storageSafety.runProjectDataStorageSafetyAlarm(this.sql, this.env, this.getProjectId(), {
        sync: () => this.meteredStorage.sync(),
        transactionSync: (callback) => this.meteredStorage.transactionSync(callback),
      })
    );
  }

  private async runProjectEventWakeMaterializationAlarm(): Promise<void> {
    const projectId = this.getProjectId();
    if (!projectId) return;
    const now = Date.now();
    const candidates = this.meteredStorage.transactionSync(() =>
      projectEvents.selectProjectEventWakeMaterializationCandidates(
        this.sql,
        this.env,
        projectId,
        now
      )
    );
    if (candidates.length === 0) {
      this.meteredStorage.transactionSync(() =>
        projectEvents.runProjectEventWakeMaterializationBatch(this.sql, this.env, projectId, now)
      );
      return;
    }
    let deferredUntil: number | null = null;
    for (const candidate of candidates) {
      const sourceAuthorized = await projectDataPorts().sessions.isSourceTaskGuardValid(
        this.env,
        candidate.sourceTaskGuard
      );
      if (!sourceAuthorized) {
        this.meteredStorage.transactionSync(() =>
          projectEvents.cancelProjectEventWakeForRevokedSourceTask(
            this.sql,
            projectId,
            candidate.subscriptionId
          )
        );
        continue;
      }
      const result = this.meteredStorage.transactionSync(() =>
        projectEvents.runProjectEventWakeMaterializationBatch(this.sql, this.env, projectId, now, {
          subscriptionId: candidate.subscriptionId,
          ignoreSchedulerCheckpoint: true,
          recordGlobalCapacityDeferral: false,
        })
      );
      if (result.deferredUntil !== undefined && result.deferredUntil !== null) {
        deferredUntil =
          deferredUntil === null
            ? result.deferredUntil
            : Math.min(deferredUntil, result.deferredUntil);
      }
      for (const item of result.accepted) {
        await durability.finalizeAcceptedPromptDelivery(
          this.sql,
          this.env,
          this.durabilityHooks(),
          item.input,
          item.accepted
        );
      }
      if (result.status === 'materialized' || result.status === 'disabled') return;
    }
    this.meteredStorage.transactionSync(() =>
      projectEvents.markSchedulerSuccess(this.sql, projectId, now, 'materialization', deferredUntil)
    );
  }

  private runProjectEventRetentionAlarm(): void {
    const projectId = this.getProjectId();
    if (!projectId) return;
    if (!projectEvents.isProjectEventRetentionDue(this.sql, this.env, projectId)) return;
    this.meteredStorage.transactionSync(() =>
      projectEvents.runProjectEventRetention(this.sql, this.env, this.getProjectId(), {
        projectId,
        refreshAccounting: false,
      })
    );
  }

  private recordProjectEventSchedulerFailure(
    phase: 'materialization' | 'retention',
    err: unknown
  ): void {
    try {
      this.meteredStorage.transactionSync(() =>
        projectEvents.recordSchedulerFailure(this.sql, this.env, this.getProjectId(), phase, err)
      );
    } catch (checkpointErr) {
      log.error('alarm.project_event_scheduler_failure_checkpoint_failed', {
        phase,
        originalError: err instanceof Error ? err.message : String(err),
        checkpointError:
          checkpointErr instanceof Error ? checkpointErr.message : String(checkpointErr),
      });
    }
  }

  // --- DO Alarm Handler ---

  async alarm(): Promise<void> {
    if (
      await projectDataPorts().operations.deferAlarmWhenDisabled(
        this.env,
        this.meteredStorage,
        'ProjectData'
      )
    )
      return;
    const gating = resolveProjectDataAlarmGatingConfig(this.env);
    let scheduleRefreshed = true;
    try {
      // Fold in state changed since the last recalculation (min only; nothing is consumed yet).
      this.alarmSections.observe(computeProjectDataAlarmSectionTimes(this.sql, this.env));
    } catch (err) {
      scheduleRefreshed = false;
      log.error('alarm.schedule_refresh_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const tick = new ProjectDataAlarmTick(
      this.alarmSections.planTick(
        gating,
        Date.now(),
        scheduleRefreshed ? null : 'schedule_unavailable'
      ),
      gating,
      this.sqlRowMeter,
      this.alarmSections,
      (section, work) => this.rowUsage.run(`alarm:${section}`, work, true)
    );
    try {
      await tick.run('runtime_heartbeat_timeouts', async () => {
        const timedOut = await checkRuntimeHeartbeatTimeouts(
          this.sql,
          this.env,
          this.transitionAcpSession.bind(this),
          this.getProjectId()
        );
        await stopTimedOutConversationWorkspaces(this.env, timedOut);
      });

      // Storage safety is the DO quota firebreak. Run it before the heavier
      // lifecycle maintenance sections so a large project can still reclaim bytes
      // even when idle/reconciliation work has accumulated.
      await tick.run('storage_safety', () => this.runStorageSafetyAlarmLocked());

      await tick.run('workspace_idle_timeouts', () =>
        workspaceIdleTimeouts.checkWorkspaceIdleTimeouts(
          this.sql,
          this.env,
          this.getProjectId(),
          (workspaceId, projectId) =>
            idleCleanup.deleteWorkspaceInD1(this.env.DATABASE, workspaceId, projectId),
          (type, payload, sid) => this.broadcastEvent(type, payload, sid),
          () => this.scheduleSummarySync()
        )
      );
      await tick.run('expired_idle_cleanups', () =>
        idleCleanup.processExpiredCleanups(
          this.sql,
          this.env,
          this.getProjectId(),
          (workspaceId, projectId) =>
            this.stopIdleWorkspaceAndScheduleDeletion(workspaceId, projectId),
          (type, payload, sid) => this.broadcastEvent(type, payload, sid),
          () => this.scheduleSummarySync()
        )
      );

      // Task-mode reconciliation: check-in on idle task agents
      await tick.run('task_reconciliation', () =>
        reconciliation.processReconciliationCandidates(
          this.sql,
          this.env,
          (type, payload, sid) => this.broadcastEvent(type, payload, sid),
          {
            waitUntil: (promise) => this.ctx.waitUntil(promise),
            projectId: this.getProjectId(),
            scheduleSummarySync: () => this.scheduleSummarySync(),
          }
        )
      );

      // Before prompt delivery, so an expired grantee's queued prompts are cancelled rather
      // than claimed in the same tick (the delivery fence would refuse them anyway).
      await tick.run('session_access_expiry', () => this.processExpiredSessionAccess());

      await tick.run('attention_expiry', () =>
        attentionExpiry.processExpiredAttentionMarkers(
          this.sql,
          this.env,
          async (sessionId, errorMessage) => {
            await this.failSession(sessionId, errorMessage);
          },
          {
            projectId: this.getProjectId(),
            scheduleSummarySync: () => this.scheduleSummarySync(),
          }
        )
      );

      // Session state staleness is reconciled only against the authoritative
      // SessionHost inventory. Local SQL mirrors and VM heartbeats cannot prove a
      // turn ended.
      await tick.run('session_activity_probe', () => {
        const staleThresholdMs = sessionState.parseActivityStaleThreshold(
          this.env.SESSION_ACTIVITY_STALE_THRESHOLD_MS
        );
        // Network I/O stays OFF the alarm's critical path — rule 47.
        this.ctx.waitUntil(
          sessionActivityProbe
            .probeStaleSessionActivity(this.sql, this.env, this.sessionActivityHooks(), {
              thresholdMs: staleThresholdMs,
              projectId: this.getProjectId(),
            })
            .catch((err) => {
              log.error('alarm.session_activity_probe_failed', {
                error: err instanceof Error ? err.message : String(err),
              });
            })
        );
      });

      // Mailbox delivery sweep: expire stale messages and re-queue unacked ones
      await tick.run('mailbox_delivery_sweep', () => {
        const ackTimeoutMs = parseInt(this.env.MAILBOX_ACK_TIMEOUT_MS ?? '300000', 10);
        const maxAttempts = parseInt(this.env.MAILBOX_REDELIVERY_MAX_ATTEMPTS ?? '5', 10);
        mailbox.runDeliverySweep(this.sql, ackTimeoutMs, maxAttempts);
      });

      await tick.run(
        'project_event_wake_materialization',
        () => this.runProjectEventWakeMaterializationAlarm(),
        (err) => this.recordProjectEventSchedulerFailure('materialization', err)
      );

      await tick.run('scheduled_actions', () => {
        this.ctx.waitUntil(
          runStandingWatchAlarm(this.sql, this.env, this.durabilityHooks())
            .then(() => runScheduleAlarm(this.sql, this.env, this.durabilityHooks()))
            .catch((err) => log.error('alarm.scheduled_action_failed', { error: String(err) }))
            .finally(() =>
              this.recalculateAlarm().catch((err) =>
                log.error('alarm.scheduled_action_recalculate_failed', { error: String(err) })
              )
            )
        );
      });

      // Resolve due waits before claiming prompt deliveries so a newly enqueued
      // parent wake can be dispatched in this same alarm turn (a same-tick cascade in
      // `alarm-sections.ts` forces prompt delivery to run whenever this does).
      await tick.run('task_waits', () => this.reconcileTaskWaits());

      // Claims persist before bounded adapter I/O continues through waitUntil.
      await tick.run('prompt_delivery', () =>
        durability.processPromptDeliveryAlarm(this.sql, this.env, this.durabilityHooks())
      );

      await tick.run(
        'project_event_retention',
        () => this.runProjectEventRetentionAlarm(),
        (err) => this.recordProjectEventSchedulerFailure('retention', err)
      );
    } finally {
      try {
        tick.complete(this.getProjectId());
      } catch (err) {
        log.error('alarm.completion_log_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      await this.recalculateAlarm(tick.consumedSections());
    }
  }

  /** Stop an idle-expired workspace, then schedule its deletion after the TTL (best-effort). */
  private async stopIdleWorkspaceAndScheduleDeletion(
    workspaceId: string,
    projectId: string
  ): Promise<void> {
    await idleCleanup.stopWorkspaceInD1(this.env.DATABASE, workspaceId, projectId);
    try {
      const wsRow = await this.env.DATABASE.prepare(
        'SELECT node_id, user_id FROM workspaces WHERE id = ? AND project_id = ?'
      )
        .bind(workspaceId, projectId)
        .first<{ node_id: string | null; user_id: string }>();
      if (wsRow?.node_id) {
        await projectDataPorts().runtime.scheduleWorkspaceDeletion(this.env, {
          nodeId: wsRow.node_id,
          workspaceId,
          userId: wsRow.user_id,
        });
      }
    } catch {
      // Best-effort — cron safety-net will catch it
    }
  }

  // --- Hibernatable WebSocket Support ---

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      const upgradeHeader = request.headers.get('Upgrade');
      if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket')
        return new Response('Expected WebSocket upgrade', { status: 426 });
      const actorId = request.headers.get(BROWSER_SOCKET_ACTOR_HEADER);
      const projectId = this.getProjectId();
      let verification: Promise<void> | undefined;
      const response = admitBrowserSocket(
        this.ctx,
        this.sql,
        url,
        actorId,
        () => {
          const metrics = emptyMessageIngestMetrics();
          metrics.toolSealedSessions = 1;
          this.rowUsage.recordMessageIngest(metrics);
        },
        (ws, admittedActor) => {
          if (!projectId) {
            log.warn('websocket.admission_recheck_skipped_no_project', {
              action: 'closed_retryable',
            });
            ws.close(1013, 'project identity unavailable');
            return;
          }
          verification = closeIfAccessRevoked(this.env.DATABASE, projectId, admittedActor, ws);
        }
      );
      // The browser starts its catch-up read on open. Complete proof before the upgrade
      // becomes visible, so that read includes frames withheld during verification.
      await verification;
      return response;
    }
    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    try {
      const parsed: unknown = JSON.parse(message);
      const msg = expectJsonRecord(parsed, 'project-data.websocket.message');
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (msg.type === 'message.send') {
        // Browser sockets are read-only. This path used to persist a `role=user` row into any
        // active session for any connected project member, without knowing who they were
        // (idea 01M59MYE4GY91BWTE8TZF1ZB5D, gap G1). Prompts and their transcript rows now
        // come only from authorized REST delivery (`sendChat` → durable prompt delivery).
        log.warn('websocket.message_send_rejected', {
          sessionTag: this.ctx.getTags(ws).find((tag) => tag.startsWith('session:')) ?? null,
          action: 'rejected',
        });
        ws.send(
          JSON.stringify({
            type: 'error',
            message: 'Sending messages over this socket is not supported',
          })
        );
      }
    } catch {
      /* Ignore non-JSON messages */
    }
  }

  /** Close a user's browser sockets after their access to this project was revoked. */
  closeBrowserSocketsForActor(actorId: string): number {
    return closeActorSockets(this.ctx, actorId);
  }

  async webSocketClose(
    ws: WebSocket,
    _code: number,
    _reason: string,
    _wasClean: boolean
  ): Promise<void> {
    closeQuietly(ws);
  }
  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    closeQuietly(ws);
  }

  // --- Knowledge Graph ---

  async createKnowledgeEntity(name: string, entityType: string, description: string | null) {
    const { id, now } = knowledge.createEntity(
      this.sql,
      this.env,
      name,
      entityType as Parameters<typeof knowledge.createEntity>[3],
      description
    );
    this.broadcastEvent('knowledge.entity.created', { id, name, entityType });
    return { id, createdAt: now };
  }

  async getKnowledgeEntity(entityId: string) {
    return knowledge.getEntity(this.sql, entityId);
  }

  async getKnowledgeEntityByName(name: string) {
    return knowledge.getEntityByName(this.sql, name);
  }

  async listKnowledgeEntities(entityType: string | null, limit: number, offset: number) {
    return knowledge.listEntities(this.sql, entityType, limit, offset);
  }

  async updateKnowledgeEntity(
    entityId: string,
    updates: { name?: string; entityType?: string; description?: string | null }
  ) {
    const result = knowledge.updateEntity(
      this.sql,
      entityId,
      updates as Parameters<typeof knowledge.updateEntity>[2]
    );
    this.broadcastEvent('knowledge.entity.updated', { entityId });
    return result;
  }

  async deleteKnowledgeEntity(entityId: string) {
    knowledge.deleteEntity(this.sql, entityId);
    this.broadcastEvent('knowledge.entity.deleted', { entityId });
  }

  async addKnowledgeObservation(
    entityId: string,
    content: string,
    confidence: number,
    sourceType: string,
    sourceSessionId: string | null
  ) {
    const { id, now } = knowledge.addObservation(
      this.sql,
      this.env,
      entityId,
      content,
      confidence,
      sourceType as Parameters<typeof knowledge.addObservation>[5],
      sourceSessionId
    );
    this.broadcastEvent('knowledge.observation.added', { id, entityId });
    return { id, createdAt: now };
  }

  async updateKnowledgeObservation(
    observationId: string,
    newContent: string,
    confidence: number | null
  ) {
    const result = knowledge.updateObservation(this.sql, observationId, newContent, confidence);
    this.broadcastEvent('knowledge.observation.updated', { id: result.id });
    return result;
  }

  async removeKnowledgeObservation(observationId: string) {
    knowledge.removeObservation(this.sql, observationId);
    this.broadcastEvent('knowledge.observation.removed', { observationId });
  }

  async confirmKnowledgeObservation(observationId: string) {
    knowledge.confirmObservation(this.sql, observationId);
  }

  async getKnowledgeObservationsForEntity(entityId: string, includeInactive: boolean) {
    return knowledge.getObservationsForEntity(this.sql, entityId, includeInactive);
  }

  async searchKnowledgeObservations(
    query: string,
    entityType: string | null,
    minConfidence: number | null,
    limit: number
  ) {
    const normalized = normalizeSearchQuery(query, this.env);
    return knowledge.searchObservations(
      this.sql,
      normalized.query,
      entityType,
      minConfidence,
      limit
    );
  }

  async getRelevantKnowledge(context: string, limit: number) {
    return knowledge.getRelevantKnowledge(this.sql, context, limit);
  }

  async getAllHighConfidenceKnowledge(
    minConfidence: number,
    limit: number,
    perEntityLimit?: number
  ) {
    return knowledge.getAllHighConfidenceKnowledge(this.sql, minConfidence, limit, perEntityLimit);
  }

  async getKnowledgeEntityIndex(limit?: number) {
    return knowledge.getKnowledgeEntityIndex(this.sql, limit);
  }

  async createKnowledgeRelation(
    sourceEntityId: string,
    targetEntityId: string,
    relationType: string,
    description: string | null
  ) {
    const result = knowledge.createRelation(
      this.sql,
      sourceEntityId,
      targetEntityId,
      relationType as Parameters<typeof knowledge.createRelation>[3],
      description
    );
    this.broadcastEvent('knowledge.relation.created', { id: result.id });
    return result;
  }

  async getKnowledgeRelated(entityId: string, relationType: string | null) {
    return knowledge.getRelated(this.sql, entityId, relationType);
  }

  async flagKnowledgeContradiction(
    existingObservationId: string,
    newObservation: string,
    sourceSessionId: string | null
  ) {
    return knowledge.flagContradiction(
      this.sql,
      this.env,
      existingObservationId,
      newObservation,
      sourceSessionId
    );
  }

  // --- Agent Mailbox (Durable Messaging) ---

  async enqueueMailboxMessage(
    opts: Parameters<typeof mailbox.enqueueMessage>[1]
  ): Promise<ReturnType<typeof mailbox.enqueueMessage>> {
    const configuredTtl = Number.parseInt(this.env.MAILBOX_TTL_MS ?? '', 10);
    const defaultTtlMs =
      Number.isFinite(configuredTtl) && configuredTtl > 0 ? configuredTtl : MAILBOX_DEFAULTS.TTL_MS;
    const msg = mailbox.enqueueMessage(this.sql, {
      ...opts,
      ttlMs: typeof opts.ttlMs === 'number' && opts.ttlMs > 0 ? opts.ttlMs : defaultTtlMs,
    });
    this.broadcastEvent('mailbox.enqueued', {
      messageId: msg.id,
      messageClass: msg.messageClass,
      targetSessionId: msg.targetSessionId,
    });
    this.recalculateAlarm().catch((err) =>
      log.warn('schedule_mailbox_alarm_failed', {
        messageId: msg.id,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return msg;
  }

  async getPendingMailboxMessages(targetSessionId: string, limit?: number) {
    return mailbox.getPendingMessages(this.sql, targetSessionId, limit);
  }

  async getMailboxMessage(messageId: string) {
    return mailbox.getMessage(this.sql, messageId);
  }

  async markMailboxMessageDelivered(messageId: string): Promise<boolean> {
    const result = mailbox.markDelivered(this.sql, messageId);
    if (result) this.broadcastEvent('mailbox.delivered', { messageId });
    return result;
  }

  async acknowledgeMailboxMessage(messageId: string): Promise<boolean> {
    const result = mailbox.acknowledgeMessage(this.sql, messageId);
    if (result) this.broadcastEvent('mailbox.acked', { messageId });
    return result;
  }

  async expireStaleMailboxMessages(maxAttempts: number): Promise<number> {
    return mailbox.expireStaleMessages(this.sql, maxAttempts);
  }

  async getUnackedMailboxMessages(defaultAckTimeoutMs: number) {
    return mailbox.getUnackedMessages(this.sql, defaultAckTimeoutMs);
  }

  async requeueMailboxMessage(messageId: string): Promise<boolean> {
    return mailbox.requeueForRedelivery(this.sql, messageId);
  }

  async listMailboxMessages(opts?: Parameters<typeof mailbox.listMessages>[1]) {
    return mailbox.listMessages(this.sql, opts);
  }

  async cancelMailboxMessage(messageId: string): Promise<boolean> {
    const result = mailbox.cancelMessage(this.sql, messageId);
    if (result) {
      await syncInboxReplyDeliveryVisibility(this.sql, this.env, this.getProjectId(), [messageId]);
      this.broadcastEvent('mailbox.cancelled', { messageId });
    }
    return result;
  }

  async getMailboxStats() {
    return mailbox.getMailboxStats(this.sql);
  }

  // --- Mission State & Handoffs ---

  async createMissionStateEntry(
    missionId: string,
    entryType: string,
    title: string,
    content: string | null,
    sourceTaskId: string | null,
    limits: import('@simple-agent-manager/shared').MissionStateLimits
  ) {
    const result = missionState.createMissionStateEntry(
      this.sql,
      missionId,
      entryType as Parameters<typeof missionState.createMissionStateEntry>[2],
      title,
      content,
      sourceTaskId,
      limits
    );
    this.broadcastEvent('mission.state.created', { id: result.id, missionId, entryType });
    return result;
  }

  async getMissionStateEntries(missionId: string, entryType: string | null) {
    return missionState.getMissionStateEntries(
      this.sql,
      missionId,
      entryType as Parameters<typeof missionState.getMissionStateEntries>[2] | undefined
    );
  }

  async getMissionStateEntry(entryId: string) {
    return missionState.getMissionStateEntry(this.sql, entryId);
  }

  async updateMissionStateEntry(
    entryId: string,
    updates: { title?: string; content?: string | null },
    limits: import('@simple-agent-manager/shared').MissionStateLimits
  ) {
    missionState.updateMissionStateEntry(this.sql, entryId, updates, limits);
    this.broadcastEvent('mission.state.updated', { id: entryId });
  }

  async deleteMissionStateEntry(entryId: string) {
    const deleted = missionState.deleteMissionStateEntry(this.sql, entryId);
    if (deleted) this.broadcastEvent('mission.state.deleted', { id: entryId });
    return deleted;
  }

  async createHandoffPacket(
    missionId: string,
    fromTaskId: string,
    toTaskId: string | null,
    summary: string,
    facts: unknown[],
    openQuestions: string[],
    artifactRefs: unknown[],
    suggestedActions: string[],
    limits: import('@simple-agent-manager/shared').HandoffLimits
  ) {
    const result = missionState.createHandoffPacket(
      this.sql,
      missionId,
      fromTaskId,
      toTaskId,
      summary,
      facts,
      openQuestions,
      artifactRefs,
      suggestedActions,
      limits
    );
    this.broadcastEvent('mission.handoff.created', {
      id: result.id,
      missionId,
      fromTaskId,
      toTaskId,
    });
    return result;
  }

  async getHandoffPackets(missionId: string) {
    return missionState.getHandoffPackets(this.sql, missionId);
  }

  async getHandoffPacket(handoffId: string) {
    return missionState.getHandoffPacket(this.sql, handoffId);
  }

  async getHandoffPacketsForTask(taskId: string) {
    return missionState.getHandoffPacketsForTask(this.sql, taskId);
  }

  // --- Project Policies (Phase 4: Policy Propagation) ---

  async createPolicy(
    category: import('@simple-agent-manager/shared').PolicyCategory,
    title: string,
    content: string,
    source: import('@simple-agent-manager/shared').PolicySource,
    sourceSessionId: string | null,
    confidence: number,
    scope: import('@simple-agent-manager/shared').PolicyScope = 'always',
    expiresAt: number | null = null,
    injectMode: import('@simple-agent-manager/shared').PolicyInjectMode = 'pinned'
  ) {
    const result = policies.createPolicy(
      this.sql,
      this.env,
      category,
      title,
      content,
      source,
      sourceSessionId,
      confidence,
      scope,
      expiresAt,
      injectMode
    );
    this.broadcastEvent('policy.created', { id: result.id, category, title });
    return result;
  }

  async getPolicy(policyId: string) {
    return policies.getPolicy(this.sql, policyId);
  }

  async listPolicies(category: string | null, activeOnly: boolean, limit: number, offset: number) {
    return policies.listPolicies(this.sql, category, activeOnly, limit, offset);
  }

  async updatePolicy(
    policyId: string,
    updates: {
      title?: string;
      content?: string;
      category?: import('@simple-agent-manager/shared').PolicyCategory;
      active?: boolean;
      confidence?: number;
      scope?: import('@simple-agent-manager/shared').PolicyScope;
      expiresAt?: number | null;
      injectMode?: import('@simple-agent-manager/shared').PolicyInjectMode;
    }
  ) {
    const result = policies.updatePolicy(this.sql, policyId, updates);
    if (result) this.broadcastEvent('policy.updated', { id: policyId });
    return result;
  }

  async removePolicy(policyId: string) {
    const result = policies.removePolicy(this.sql, policyId);
    if (result) this.broadcastEvent('policy.removed', { id: policyId });
    return result;
  }

  async getActivePolicies() {
    return policies.getActivePolicies(this.sql, this.env);
  }

  // --- Internal Helpers ---

  private addBaseDomain(row: Record<string, unknown>): Record<string, unknown> {
    const workspaceId = typeof row.workspaceId === 'string' ? row.workspaceId : null;
    const baseDomain = this.env.BASE_DOMAIN;
    return {
      ...row,
      workspaceUrl: workspaceId && baseDomain ? `https://ws-${workspaceId}.${baseDomain}` : null,
    };
  }

  /**
   * `consumed` maps alarm sections that just ran to when each started, so their remembered due time
   * is replaced rather than kept; every other caller only ever moves a section's remembered due
   * time earlier.
   */
  private async recalculateAlarm(
    consumed?: ReadonlyMap<ProjectDataAlarmSection, number>
  ): Promise<void> {
    // Clear before attempting the write: an older successful call must not erase
    // a newer failure while scheduling calls overlap.
    this.alarmSchedulingFailed = false;
    try {
      const times = computeProjectDataAlarmSectionTimes(this.sql, this.env);
      this.alarmSections.observe(times, consumed);
      this.persistAlarmSections();
      // Preserve remembered times and the retry floor of a section that just threw.
      const alarmTime = earliestAlarmTime([this.alarmSections.nextDueAt()]);
      if (alarmTime !== null) await this.meteredStorage.setAlarm(alarmTime);
      else await this.meteredStorage.deleteAlarm();
    } catch (error) {
      this.alarmSchedulingFailed = true;
      throw error;
    }
  }

  private async scheduleHeartbeatAlarm(): Promise<void> {
    await this.recalculateAlarm();
  }

  private broadcastEvent(type: string, payload: Record<string, unknown>, sessionId?: string): void {
    broadcastToBrowserSockets(this.ctx, type, payload, sessionId);
  }

  private broadcastCommentThread(
    thread: MessageCommentThread,
    reason: MessageCommentThreadEventReason
  ): void {
    this.broadcastEvent(
      'comment.thread.changed',
      {
        sessionId: thread.sessionId,
        thread,
        reason,
      },
      thread.sessionId
    );
  }

  private commentStatusEventReason(
    status: comments.UpdateCommentStatusInput['status']
  ): MessageCommentThreadEventReason {
    if (status === 'sent') return 'marked_sent';
    if (status === 'resolved') return 'resolved';
    return 'reopened';
  }

  private scheduleSummarySync(): void {
    this.summarySync.schedule(this.env.DO_SUMMARY_SYNC_DEBOUNCE_MS);
  }

  /**
   * Serializes the summary sync's read → D1-write critical section.
   *
   * The debounce timer only stops two PENDING timers from coexisting — it does
   * nothing once a callback has started, because the scheduler's timer is cleared at
   * the top of the callback and a fresh timer can be armed immediately. So two
   * syncs could overlap across their `await`s, and a Durable Object does NOT
   * serialize across `await` (rule 45). Both would read the DO's session rows at
   * different instants, and whichever finished last would win the coverage
   * write — so an older snapshot could land after a newer one and silently
   * revert row content (status, agent_completed_at, attention) while leaving a
   * `complete=1` row with a fresh `synced_at` that readers trust.
   *
   * Reading happens inside the lock, so a queued second sync re-reads the
   * post-write state rather than acting on a stale snapshot. The chain is kept
   * alive through rejection so a thrown sync cannot wedge every later one.
   *
   * `protected` only so the workers-pool test double can drive the LOCKED path
   * directly instead of racing the debounce timer — a concurrency test that
   * called the unlocked sync would prove nothing.
   */
  protected async runSummarySyncLocked(): Promise<void> {
    const run = this.summarySyncLock.then(() => this.syncSummaryToD1());
    this.summarySyncLock = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Prime the D1 session index after the read path could not use it.
   *
   * Deliberately its OWN RPC rather than a side effect of `listSessions`: seven
   * of that method's eight callers (account-map's fan-out over every project,
   * the admin backfill's fan-out over every project in the deployment, MCP
   * tools, a cron sweep, the project-detail preview) never consult the index, so
   * syncing from there turned ordinary reads into full-project re-index storms.
   * Only the caller that actually observed a miss should pay to fix it.
   */
  async primeSessionIndex(): Promise<void> {
    this.scheduleSummarySync();
  }

  /**
   * `protected`, not `private`, purely so the workers-pool test double subclass
   * can drive it directly instead of racing the `scheduleSummarySync` debounce
   * timer. This is a TypeScript subclass-access rule and nothing more.
   *
   * NOTE: `private`/`protected` are compile-time only — `tsc` erases them, so at
   * runtime this is an ordinary prototype method and its RPC reachability is
   * unchanged by the modifier (it was equally reachable when `private`). If a
   * method ever genuinely needs to be off the Workers RPC surface, use a real
   * `#private` method; do not rely on a TS access modifier.
   */
  protected async syncSummaryToD1(): Promise<void> {
    const projectId = this.getProjectId();
    if (!projectId) {
      log.warn('summary_sync_skipped_no_project_id');
      return;
    }
    const summary = await this.getSummary();
    try {
      await this.env.DATABASE.prepare(
        'UPDATE projects SET last_activity_at = ?, active_session_count = ?, updated_at = ? WHERE id = ?'
      )
        .bind(
          summary.lastActivityAt,
          summary.activeSessionCount,
          new Date().toISOString(),
          projectId
        )
        .run();
    } catch (err) {
      log.error('d1_summary_sync_failed', { projectId, ...serializeError(err) });
    }

    // Sync session summaries to D1 for cross-project queries
    try {
      await this.syncSessionSummariesToD1(projectId);
    } catch (err) {
      log.error('d1_session_summary_sync_failed', { projectId, ...serializeError(err) });
    }
  }

  /** Batch-sync session metadata from DO SQLite to D1 session_summaries table. */
  private async syncSessionSummariesToD1(projectId: string): Promise<void> {
    await sessionSummarySync.syncSessionSummariesToD1(this.sql, this.env, projectId);
  }
}

// Prototype methods remain visible to workerd RPC; instance properties are not RPC methods.
instrumentRowUsage(ProjectData.prototype, (instance) => instance['rowUsage']);
