/**
 * TaskRunner Durable Object — alarm-driven task orchestration (TDF-2).
 *
 * Replaces the unreliable `waitUntil(executeTaskRun())` approach with a
 * Durable Object that drives each orchestration step via alarm callbacks.
 * Each step is independent, idempotent, and survives Worker restarts.
 *
 * One DO instance per task, keyed by taskId:
 *   env.TASK_RUNNER.idFromName(taskId)
 *
 * Step flow:
 *   node_selection → [node_provisioning → node_agent_ready] → workspace_creation
 *   → workspace_dispatch → workspace_ready → agent_session → running
 *
 * Each step handler:
 *   1. Reads persisted state
 *   2. Performs the operation (or checks if it's already done — idempotent)
 *   3. Persists results
 *   4. Schedules the next alarm
 *
 * On transient failure: retry with exponential backoff (up to max retries).
 * On permanent failure: transition task to failed, clean up resources.
 *
 * See: specs/032-tdf-2-orchestration-engine/ for full design.
 */
import type { TaskExecutionStep } from '@simple-agent-manager/shared';
import {
  DEFAULT_TASK_RUNNER_AGENT_POLL_INTERVAL_MS,
  DEFAULT_TASK_RUNNER_AGENT_READY_FRESHNESS_SKEW_MS,
  DEFAULT_TASK_RUNNER_AGENT_READY_TIMEOUT_MS,
  DEFAULT_TASK_RUNNER_PROVISION_POLL_INTERVAL_MS,
  DEFAULT_TASK_RUNNER_PROVISION_TIMEOUT_MS,
  DEFAULT_TASK_RUNNER_RETRY_BASE_DELAY_MS,
  DEFAULT_TASK_RUNNER_RETRY_MAX_DELAY_MS,
  DEFAULT_TASK_RUNNER_STEP_MAX_RETRIES,
  DEFAULT_TASK_RUNNER_WORKSPACE_DISPATCH_BASE_DELAY_MS,
  DEFAULT_TASK_RUNNER_WORKSPACE_DISPATCH_MAX_DELAY_MS,
  DEFAULT_TASK_RUNNER_WORKSPACE_DISPATCH_TIMEOUT_MS,
  DEFAULT_TASK_RUNNER_WORKSPACE_READY_POLL_INTERVAL_MS,
  DEFAULT_TASK_RUNNER_WORKSPACE_READY_TIMEOUT_MS,
} from '@simple-agent-manager/shared';
import { DurableObject } from 'cloudflare:workers';

import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { recordShadowMemoryPredictions } from '../../services/memory-prediction/shadow';
import { deferAlarmWhenDisabled } from '../../services/operational-kill-switch';
import { capacityPlacementSnapshotForTaskStart } from '../../services/placement-resolver';
import {
  type ProviderLimitRecoveryApproval,
  providerLimitRecoveryApprovalIsCurrent,
} from '../../services/provider-limit-recovery-approval';
import { SessionRecoveryAuthorityRevokedError } from '../../services/session-recovery-authority';
import { handleAgentSession } from './agent-session-step';
import {
  persistProviderLimitRecoveryNudge,
  putTaskRunnerState,
  taskRunnerAttemptContext,
} from './attempt-storage';
import { computeBackoffMs, isTransientError, parseEnvInt } from './helpers';
import { handleNodeAgentReady, handleNodeProvisioning, handleNodeSelection } from './node-steps';
import { recordRunnerPhase } from './phase-timings';
import { recordTaskRunnerPlacementProbe } from './placement-probe';
import { holdTaskForProviderLimit } from './provider-limit-admission';
import {
  assertCurrentRecoveryAttempt,
  assertRecoveryAuthority,
  isCurrentRecoveryAttempt,
} from './recovery-authority';
import { revokeRecoveryAuthority } from './recovery-revocation';
import { hasTaskStepRetryBudget } from './snapshot-restore-retry';
import { failTask } from './state-machine';
import { redactTaskRunnerStatus } from './status';
import {
  retireRevokedTaskRunner,
  TaskExecutionAuthorityRevokedError,
} from './task-execution-authority';
import type { StartTaskInput, TaskRunnerContext, TaskRunnerState } from './types';
import { notifyWakeProgress } from './wake-progress-notifier';
import {
  handleAttachmentTransfer,
  handleWorkspaceCreation,
  handleWorkspaceDispatch,
  handleWorkspaceReady,
} from './workspace-steps';

// Re-export public types for consumers
export type { StartTaskInput, TaskRunnerState } from './types';

export class TaskRunner extends DurableObject<Env> {
  // =========================================================================
  // Public RPCs (called from Worker routes)
  // =========================================================================

  /**
   * Start a new task run. Called once from task-submit or task-runs routes.
   * Persists initial state and schedules the first alarm immediately.
   */
  async start(input: StartTaskInput): Promise<void> {
    const existing = await this.getState();
    if (existing) {
      await this.assertRecoveryAuthority(existing);
      // Idempotent: if already started, don't re-initialize.
      // This can happen if the route retries after a timeout.
      await this.ensureAlarm(existing);
      log.warn('task_runner_do.start.already_initialized', {
        taskId: input.taskId,
        currentStep: existing.currentStep,
      });
      return;
    }

    await this.assertRecoveryAuthority(input, { requireStartGuardQueued: true });

    const now = Date.now();
    const state: TaskRunnerState = {
      version: 1,
      taskId: input.taskId,
      projectId: input.projectId,
      userId: input.userId,
      currentStep: 'node_selection',
      stepResults: {
        nodeId: null,
        autoProvisioned: false,
        claimedWarmNodeId: null,
        workspaceId: null,
        chatSessionId: input.config.chatSessionId ?? null,
        agentSessionId: null,
        agentStarted: false,
        mcpToken: null,
        provisionedVmSize: null,
        capacityPlacementSnapshot: capacityPlacementSnapshotForTaskStart(
          input.config.capacityPoolSelection
        ),
      },
      config: input.config,
      retryCount: 0,
      workspaceReadyReceived: false,
      workspaceReadyStatus: null,
      workspaceErrorMessage: null,
      createdAt: now,
      lastStepAt: now,
      provisioningStartedAt: null,
      admissionScopeKey: null,
      admissionLeaseToken: null,
      agentReadyStartedAt: null,
      workspaceDispatchStartedAt: null,
      workspaceDispatchAttempts: 0,
      workspaceDispatchLastAttemptAt: null,
      workspaceDispatchLastError: null,
      workspaceDispatchAckedAt: null,
      lastD1Step: null,
      completed: false,
    };

    let initialized = false;
    let concurrentState: TaskRunnerState | null = null;
    // Commit the state and first alarm together. Re-read inside the transaction:
    // concurrent first-start RPCs can both pass the preflight guard before one
    // commits, and the loser must not overwrite progressed state from the
    // winner or its first alarm.
    await this.ctx.storage.transaction(async (transaction) => {
      concurrentState = (await transaction.get<TaskRunnerState>('state')) ?? null;
      if (concurrentState) return;
      await transaction.put('state', state);
      await transaction.setAlarm(now);
      initialized = true;
    });

    if (!initialized) {
      const existingState = (await this.getState()) ?? concurrentState;
      if (existingState) {
        await this.assertRecoveryAuthority(existingState);
        await this.ensureAlarm(existingState);
        log.warn('task_runner_do.start.already_initialized', {
          taskId: input.taskId,
          currentStep: existingState.currentStep,
        });
      }
      return;
    }

    log.info('task_runner_do.started', {
      taskId: input.taskId,
      projectId: input.projectId,
    });
    // Shadow only: reached once per dispatched task, after its state and alarm are committed. It
    // reads `input`, never `state`, and never throws.
    this.ctx.waitUntil(recordShadowMemoryPredictions(this.env, input));
    // Diagnostic only: where this object runs and what a D1 round trip costs from here.
    this.ctx.waitUntil(recordTaskRunnerPlacementProbe(this.env, input));
  }

  /**
   * Reactivate an existing conversation task after its runtime slept.
   *
   * Unlike start(), this is intentionally re-entrant for an existing task id:
   * sleep keeps the task row and TaskRunner DO identity stable, while wake needs
   * fresh runtime bindings and placement state.
   */
  async reactivate(input: StartTaskInput): Promise<void> {
    if (!input.config.recoveryAttemptId) {
      throw new Error('Snapshot recovery requires a wake attempt identity');
    }
    await this.assertRecoveryAuthority(input);

    const now = Date.now();
    const capacityPlacementSnapshot = capacityPlacementSnapshotForTaskStart(
      input.config.capacityPoolSelection
    );
    let reactivated = false;
    let missingState = false;
    await this.ctx.storage.transaction(async (transaction) => {
      const existing = (await transaction.get<TaskRunnerState>('state')) ?? null;
      if (!existing) {
        missingState = true;
        return;
      }
      // A retried RPC must not discard placement or runtime bindings already
      // acquired by the first call for this wake.
      if (existing.config.recoveryAttemptId === input.config.recoveryAttemptId) return;
      const state: TaskRunnerState = {
        ...existing,
        projectId: input.projectId,
        userId: input.userId,
        currentStep: 'node_selection',
        stepResults: {
          nodeId: null,
          autoProvisioned: false,
          claimedWarmNodeId: null,
          workspaceId: null,
          chatSessionId: input.config.chatSessionId ?? null,
          agentSessionId: null,
          agentStarted: false,
          mcpToken: null,
          provisionedVmSize: null,
          capacityPlacementSnapshot,
        },
        config: input.config,
        retryCount: 0,
        workspaceReadyReceived: false,
        workspaceReadyStatus: null,
        workspaceErrorMessage: null,
        lastStepAt: now,
        provisioningStartedAt: null,
        admissionScopeKey: null,
        admissionLeaseToken: null,
        agentReadyStartedAt: null,
        machineUpdateWaitStartedAt: undefined,
        workspaceDispatchStartedAt: null,
        workspaceDispatchAttempts: 0,
        workspaceDispatchLastAttemptAt: null,
        workspaceDispatchLastError: null,
        workspaceDispatchAckedAt: null,
        lastD1Step: null,
        // Failure replay belongs to the previous attempt, not this fresh claim.
        wakeFailureMessage: undefined,
        wakeFailureEvictionGenerationRevoked: undefined,
        // A new wake is a new placement episode; replay of the same attempt returned above.
        rejectedAutoProvisionedNodeId: undefined,
        workspacePlacementRejections: 0,
        startupBacklogConflicts: 0,
        completed: false,
      };
      await transaction.put('state', state);
      await transaction.setAlarm(now);
      reactivated = true;
    });

    if (missingState) {
      await this.start(input);
      return;
    }
    if (reactivated) {
      log.info('task_runner_do.reactivated', {
        taskId: input.taskId,
        projectId: input.projectId,
      });
      this.ctx.waitUntil(recordTaskRunnerPlacementProbe(this.env, input));
    }
  }

  /**
   * Called when the workspace-ready callback arrives from the VM agent.
   * If the DO is waiting at `workspace_ready` step, this advances it immediately.
   * If the DO hasn't reached that step yet, the signal is stored for later.
   */
  async advanceWorkspaceReady(
    status: 'running' | 'recovery' | 'error',
    errorMessage: string | null,
    workspaceId: string
  ): Promise<void> {
    const state = await this.getState();
    if (!state || state.completed || state.stepResults.workspaceId !== workspaceId) return;

    state.workspaceReadyReceived = true;
    state.workspaceReadyStatus = status;
    state.workspaceErrorMessage = errorMessage;
    await putTaskRunnerState(this.ctx.storage, this.env.DATABASE, state);

    log.info('task_runner_do.workspace_ready_received', {
      taskId: state.taskId,
      currentStep: state.currentStep,
      status,
    });

    // If we're at the workspace_ready step, fire alarm immediately to process
    if (state.currentStep === 'workspace_ready') {
      await this.ctx.storage.setAlarm(Date.now());
    }
    // Otherwise the alarm handler will pick it up when it reaches workspace_ready
  }

  /**
   * Called when the VM agent starts provisioning a workspace: when it dequeues a full build, or
   * at once for a lightweight setup, which skips the build slot. The
   * callback route has already recorded the durable `workspaces.build_started_at`; the
   * workspace_ready step measures its deadline from that row (`workspace-creating-deadline.ts`),
   * so this only wakes the step to re-read it. It writes no clock of its own: a duplicate or a
   * lost notification cannot move the deadline.
   */
  async notifyWorkspaceBuildStarted(workspaceId: string): Promise<void> {
    const state = await this.getState();
    if (!state || state.completed) return;
    if (state.stepResults.workspaceId !== workspaceId) {
      log.warn('task_runner_do.build_started_workspace_mismatch', {
        taskId: state.taskId,
        expectedWorkspaceId: state.stepResults.workspaceId,
        workspaceId,
      });
      return;
    }

    log.info('task_runner_do.workspace_build_started', {
      taskId: state.taskId,
      currentStep: state.currentStep,
      workspaceId,
    });

    if (state.currentStep === 'workspace_ready') {
      await this.ctx.storage.setAlarm(Date.now());
    }
  }

  /**
   * Get the current DO state (for debugging/testing).
   */
  async getStatus(): Promise<TaskRunnerState | null> {
    const state = await this.getState();
    return redactTaskRunnerStatus(state);
  }

  /**
   * Confirm that a task run was initialized and repair a missing wake-up.
   * Used after an ambiguous start RPC and by webhook reconciliation.
   */
  async ensureStarted(recoveryAttemptId?: string): Promise<boolean> {
    const state = await this.getState();
    if (!state || (recoveryAttemptId && state.config.recoveryAttemptId !== recoveryAttemptId)) {
      return false;
    }
    if (recoveryAttemptId && !(await this.isCurrentRecoveryAttempt(state))) return false;
    await this.ensureAlarm(state);
    return true;
  }

  /**
   * Pull a non-terminal runner's alarm forward after external capacity changes.
   * Used by VM admission wakeups; safe to call repeatedly.
   */
  async nudge(reason?: string, approval?: ProviderLimitRecoveryApproval): Promise<boolean> {
    const state = await this.getState();
    if (!state || state.completed) return false;
    if (state.currentStep === 'running' || state.currentStep === 'awaiting_followup') {
      return false;
    }
    if (approval) {
      if (
        !(await providerLimitRecoveryApprovalIsCurrent(
          this.env,
          state.taskId,
          state.projectId,
          approval
        ))
      )
        return false;
      if (!state.config.recoveryAttemptId || !(await this.isCurrentRecoveryAttempt(state)))
        return false;
      return persistProviderLimitRecoveryNudge(this.ctx.storage, state, approval);
    }
    await this.ctx.storage.setAlarm(Date.now());
    log.info('task_runner_do.nudged', {
      taskId: state.taskId,
      currentStep: state.currentStep,
      reason: reason ?? null,
    });
    return true;
  }

  private async ensureAlarm(state: TaskRunnerState): Promise<void> {
    const isTerminal =
      state.completed ||
      state.currentStep === 'running' ||
      state.currentStep === 'awaiting_followup';
    if (!isTerminal && (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now());
    }
  }

  // =========================================================================
  // Alarm handler — step dispatch
  // =========================================================================

  async alarm(): Promise<void> {
    if (await deferAlarmWhenDisabled(this.env, this.ctx.storage, 'TaskRunner')) return;

    const state = await this.getState();
    if (!state || state.completed) return;

    const rc = this.buildContext(state);
    const stepStartMs = Date.now();

    // A crash after returning the task to sleeping must resume failure cleanup,
    // rather than failing the execution-authority check or replaying restoration.
    if (state.wakeFailureMessage !== undefined) {
      await failTask(state, state.wakeFailureMessage, rc);
      return;
    }

    try {
      await this.assertRecoveryAuthority(state);
      if (await holdTaskForProviderLimit(state, rc)) return;
      switch (state.currentStep) {
        case 'node_selection':
          await handleNodeSelection(state, rc);
          break;
        case 'node_provisioning':
          await handleNodeProvisioning(state, rc);
          break;
        case 'node_agent_ready':
          await handleNodeAgentReady(state, rc);
          break;
        case 'workspace_creation':
          await handleWorkspaceCreation(state, rc);
          break;
        case 'workspace_dispatch':
          await handleWorkspaceDispatch(state, rc);
          break;
        case 'workspace_ready':
          await handleWorkspaceReady(state, rc);
          break;
        case 'attachment_transfer':
          await handleAttachmentTransfer(state, rc);
          break;
        case 'agent_session':
          await handleAgentSession(state, rc);
          break;
        case 'running':
        case 'awaiting_followup':
          // Terminal DO steps — agent manages from here via callbacks
          return;
        default:
          log.error('task_runner_do.unknown_step', {
            taskId: state.taskId,
            step: state.currentStep,
          });
          await failTask(state, `Unknown execution step: ${state.currentStep}`, rc);
          return;
      }
    } catch (err) {
      if (err instanceof TaskExecutionAuthorityRevokedError) {
        if (await this.isCurrentRecoveryAttempt(state)) await retireRevokedTaskRunner(state, rc);
        return;
      }
      // A superseded alarm must not fail or overwrite the stable task's newer
      // wake. The snapshot claim, rather than the task ID, owns these effects.
      if (!(await this.isCurrentRecoveryAttempt(state))) return;
      const errorMessage = err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - stepStartMs;

      this.ctx.waitUntil(recordRunnerPhase(this.env.DATABASE, state, 'error'));
      log.error('task_runner_do.step_error', {
        taskId: state.taskId,
        step: state.currentStep,
        retryCount: state.retryCount,
        errorMessage,
        // Names the refusing predicate; `session_recovery.authority_revoked` has the claim.
        authorityCheck: err instanceof SessionRecoveryAuthorityRevokedError ? err.check : null,
        durationMs,
      });

      if (isTransientError(err) && hasTaskStepRetryBudget(state, this.getMaxRetries())) {
        // Transient failure — retry with backoff
        state.retryCount++;
        await putTaskRunnerState(this.ctx.storage, this.env.DATABASE, state);
        const backoff = computeBackoffMs(
          state.retryCount,
          this.getRetryBaseDelayMs(),
          this.getRetryMaxDelayMs()
        );
        await rc.ctx.storage.setAlarm(Date.now() + backoff);

        log.info('task_runner_do.step_retry_scheduled', {
          taskId: state.taskId,
          step: state.currentStep,
          retryCount: state.retryCount,
          backoffMs: backoff,
        });
      } else {
        // An explicit restart of the evicted source retires its continuation too.
        // Subscription refusal only stops this wake; unrelated subscriptions remain usable.
        if (
          err instanceof SessionRecoveryAuthorityRevokedError &&
          err.check === 'eviction_generation'
        ) {
          state.wakeFailureEvictionGenerationRevoked = true;
        }
        // Permanent failure or retry budget exhausted
        await failTask(state, errorMessage, rc);
      }
    }
  }

  // =========================================================================
  // Context builder
  // =========================================================================

  private buildContext(state: TaskRunnerState): TaskRunnerContext {
    const attemptCtx = taskRunnerAttemptContext(this.ctx, state, this.env.DATABASE);
    return {
      env: this.env,
      ctx: attemptCtx,
      assertRecoveryAuthority: async (state: TaskRunnerState) => {
        await this.assertRecoveryAuthority(state);
      },
      advanceToStep: async (state: TaskRunnerState, nextStep: TaskExecutionStep) => {
        await assertCurrentRecoveryAttempt(
          this.env,
          this.ctx,
          state,
          'task_runner.advance_to_step'
        );
        this.ctx.waitUntil(recordRunnerPhase(this.env.DATABASE, state, 'success'));
        state.currentStep = nextStep;
        state.retryCount = 0;
        state.lastStepAt = Date.now();
        await putTaskRunnerState(this.ctx.storage, this.env.DATABASE, state);
        // Schedule alarm immediately for next step
        await attemptCtx.storage.setAlarm(Date.now());
      },
      getAgentPollIntervalMs: () => this.getAgentPollIntervalMs(),
      getAgentReadyTimeoutMs: () => this.getAgentReadyTimeoutMs(),
      getAgentReadyFreshnessSkewMs: () => this.getAgentReadyFreshnessSkewMs(),
      getWorkspaceDispatchTimeoutMs: () => this.getWorkspaceDispatchTimeoutMs(),
      getWorkspaceDispatchBaseDelayMs: () => this.getWorkspaceDispatchBaseDelayMs(),
      getWorkspaceDispatchMaxDelayMs: () => this.getWorkspaceDispatchMaxDelayMs(),
      getWorkspaceReadyTimeoutMs: () => this.getWorkspaceReadyTimeoutMs(),
      getWorkspaceReadyPollIntervalMs: () => this.getWorkspaceReadyPollIntervalMs(),
      getProvisionPollIntervalMs: () => this.getProvisionPollIntervalMs(),
      getProvisionTimeoutMs: () => this.getProvisionTimeoutMs(),
      updateD1ExecutionStep: async (taskId: string, step: TaskExecutionStep) => {
        await assertCurrentRecoveryAttempt(
          this.env,
          this.ctx,
          state,
          'task_runner.update_execution_step'
        );
        // Idempotent guard: skip redundant D1 writes when the step hasn't changed.
        // This prevents updated_at from being refreshed on every poll cycle,
        // which was defeating the stuck-tasks cron's staleness detection.
        // Persisted in DO state so the guard survives DO eviction/reload.
        const currentState = await this.ctx.storage.get<TaskRunnerState>('state');
        if (
          currentState &&
          (currentState.config.recoveryAttemptId ?? null) !==
            (state.config.recoveryAttemptId ?? null)
        ) {
          throw await revokeRecoveryAuthority(
            this.env.DATABASE,
            state,
            'runner_attempt_superseded',
            'task_runner.update_execution_step',
            currentState.config.recoveryAttemptId ?? null
          );
        }
        if (currentState && step === currentState.lastD1Step) return;
        if (currentState) {
          currentState.lastD1Step = step;
          await putTaskRunnerState(this.ctx.storage, this.env.DATABASE, currentState);
        }
        await this.env.DATABASE.prepare(
          `UPDATE tasks SET execution_step = ?, updated_at = ? WHERE id = ?
            AND NOT EXISTS (
              SELECT 1 FROM session_snapshots snapshot
               WHERE snapshot.recovery_task_id = tasks.id
                 AND snapshot.recovery_attempt_id IS NOT ?
            )`
        )
          .bind(step, new Date().toISOString(), taskId, state.config.recoveryAttemptId ?? null)
          .run();

        // Push the phase to anyone watching the sleeping conversation this task is
        // waking. No-op for normal task runs. Kept off the critical path via
        // waitUntil and internally bounded + non-throwing, so a slow or broken
        // ProjectData DO can never stall or fail a wake — the client re-derives the
        // same phase from D1 on its next hydrate.
        const wakeChatSessionId = currentState?.config.resumeSnapshotChatSessionId;
        if (wakeChatSessionId) {
          this.ctx.waitUntil(
            notifyWakeProgress({
              env: this.env,
              projectId: currentState.projectId,
              chatSessionId: wakeChatSessionId,
              step,
              attemptId: currentState.config.recoveryAttemptId,
            })
          );
        }
      },
    };
  }

  // =========================================================================
  // State access
  // =========================================================================

  private async getState(): Promise<TaskRunnerState | null> {
    const raw = await this.ctx.storage.get<TaskRunnerState>('state');
    if (!raw) return null;
    // Normalize fields added after initial schema version (backward compat
    // for DOs started before deployment of the field).
    raw.config.systemPromptAppend ??= null;
    raw.config.agentProfileHint ??= null;
    raw.provisioningStartedAt ??= null;
    raw.admissionScopeKey ??= null;
    raw.admissionLeaseToken ??= null;
    raw.agentReadyStartedAt ??= null;
    raw.workspaceDispatchStartedAt ??= null;
    raw.workspaceDispatchAttempts ??= 0;
    raw.workspaceDispatchLastAttemptAt ??= null;
    raw.workspaceDispatchLastError ??= null;
    raw.workspaceDispatchAckedAt ??= null;
    raw.config.resumeSnapshotChatSessionId ??= null;
    raw.config.restoredSessionPrompt ??= null;
    raw.config.evictionFence ??= null;
    raw.config.recoverySourceTaskId ??= null;
    raw.config.retrySourceTaskId ??= null;
    raw.config.startGuard ??= null;
    raw.config.projectEventWakeGuard ??= null;
    raw.config.recoveryRequiredProjectMemberId ??= null;
    raw.stepResults.claimedWarmNodeId ??= null;
    raw.stepResults.capacityPlacementSnapshot ??= null;
    raw.lastD1Step ??= null;
    return raw;
  }

  private isCurrentRecoveryAttempt(input: StartTaskInput | TaskRunnerState): Promise<boolean> {
    return isCurrentRecoveryAttempt(this.env, this.ctx, input);
  }

  private assertRecoveryAuthority(
    input: StartTaskInput | TaskRunnerState,
    options: { requireStartGuardQueued?: boolean } = {}
  ): Promise<void> {
    return assertRecoveryAuthority(this.env, this.ctx, input, options);
  }

  // =========================================================================
  // Configuration (all configurable via env vars — Constitution Principle XI)
  // =========================================================================

  private getMaxRetries(): number {
    return parseEnvInt(this.env.TASK_RUNNER_STEP_MAX_RETRIES, DEFAULT_TASK_RUNNER_STEP_MAX_RETRIES);
  }

  private getRetryBaseDelayMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_RETRY_BASE_DELAY_MS,
      DEFAULT_TASK_RUNNER_RETRY_BASE_DELAY_MS
    );
  }

  private getRetryMaxDelayMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_RETRY_MAX_DELAY_MS,
      DEFAULT_TASK_RUNNER_RETRY_MAX_DELAY_MS
    );
  }

  private getAgentPollIntervalMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_AGENT_POLL_INTERVAL_MS,
      DEFAULT_TASK_RUNNER_AGENT_POLL_INTERVAL_MS
    );
  }

  private getAgentReadyTimeoutMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_AGENT_READY_TIMEOUT_MS,
      DEFAULT_TASK_RUNNER_AGENT_READY_TIMEOUT_MS
    );
  }

  private getAgentReadyFreshnessSkewMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_AGENT_READY_FRESHNESS_SKEW_MS,
      DEFAULT_TASK_RUNNER_AGENT_READY_FRESHNESS_SKEW_MS
    );
  }

  private getWorkspaceDispatchTimeoutMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_WORKSPACE_DISPATCH_TIMEOUT_MS,
      DEFAULT_TASK_RUNNER_WORKSPACE_DISPATCH_TIMEOUT_MS
    );
  }

  private getWorkspaceDispatchBaseDelayMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_WORKSPACE_DISPATCH_BASE_DELAY_MS,
      DEFAULT_TASK_RUNNER_WORKSPACE_DISPATCH_BASE_DELAY_MS
    );
  }

  private getWorkspaceDispatchMaxDelayMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_WORKSPACE_DISPATCH_MAX_DELAY_MS,
      DEFAULT_TASK_RUNNER_WORKSPACE_DISPATCH_MAX_DELAY_MS
    );
  }

  private getWorkspaceReadyTimeoutMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_WORKSPACE_READY_TIMEOUT_MS,
      DEFAULT_TASK_RUNNER_WORKSPACE_READY_TIMEOUT_MS
    );
  }

  private getWorkspaceReadyPollIntervalMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_WORKSPACE_READY_POLL_INTERVAL_MS,
      DEFAULT_TASK_RUNNER_WORKSPACE_READY_POLL_INTERVAL_MS
    );
  }

  private getProvisionPollIntervalMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_PROVISION_POLL_INTERVAL_MS,
      DEFAULT_TASK_RUNNER_PROVISION_POLL_INTERVAL_MS
    );
  }

  private getProvisionTimeoutMs(): number {
    return parseEnvInt(
      this.env.TASK_RUNNER_PROVISION_TIMEOUT_MS,
      DEFAULT_TASK_RUNNER_PROVISION_TIMEOUT_MS
    );
  }
}
