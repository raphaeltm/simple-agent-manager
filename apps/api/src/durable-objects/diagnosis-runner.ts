import { DurableObject } from 'cloudflare:workers';

import type { Env } from '../env';
import { maybeJsonRecord } from '../lib/runtime-validation';
import { ulid } from '../lib/ulid';
import { consumeFeatureTokenBudget, releaseFeatureTokenBudget } from '../services/ai-token-budget';
import {
  complete,
  estimatedTokens,
  executeTool,
  INTERACTIVE_DEBUG_FEATURE_KEY,
  resolveDebugAgentConfig,
} from '../services/debug-agent';
import {
  completeDiagnosisRunTransition,
  finishDiagnosisRunTransition,
} from '../services/diagnosis-run-transitions';
import {
  classifyDiagnosisFailure,
  diagnosisRetryDelay,
  resolveDiagnosisCompletedStepDelayMs,
  safeDiagnosisMessage,
} from '../services/diagnosis-runner-policy';
import { redactSensitiveData } from '../services/observability';
import { deferAlarmWhenDisabled } from '../services/operational-kill-switch';
import {
  appendRunEvent,
  initialRunnerState,
  recordRunnerTrace,
  resultCount,
  type RunnerState,
  runnerTraceLog,
} from './diagnosis-runner-support';

const EXECUTOR_VERSION = 'diagnosis-runner-v1';

function safeMessage(error: unknown): string {
  return safeDiagnosisMessage(error);
}

export class DiagnosisRunner extends DurableObject<Env> {
  async start(runId: string): Promise<void> {
    const existing = await this.ctx.storage.get<RunnerState>('state');
    if (existing) {
      await this.ensureStarted();
      return;
    }
    const row = await this.env.DATABASE.prepare(
      'SELECT id, created_by, error_id, start_time, end_time FROM debug_diagnosis_runs WHERE id = ?'
    )
      .bind(runId)
      .first<{
        id: string;
        created_by: string;
        error_id: string | null;
        start_time: string;
        end_time: string;
      }>();
    if (!row) throw new Error('Diagnosis run not found');
    const state = initialRunnerState(row);
    await this.ctx.storage.transaction(async (tx) => {
      await tx.put('state', state);
      await tx.setAlarm(Date.now());
    });
  }

  async ensureStarted(): Promise<boolean> {
    const state = await this.ctx.storage.get<RunnerState>('state');
    if (!state) return false;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
    return true;
  }

  async cancel(runId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.env.DATABASE.prepare(
      "UPDATE debug_diagnosis_runs SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ? WHERE id = ? AND run_status IN ('queued','running')"
    )
      .bind(now, now, runId)
      .run();
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm(): Promise<void> {
    if (await deferAlarmWhenDisabled(this.env, this.ctx.storage, 'DiagnosisRunner')) return;

    const state = await this.ctx.storage.get<RunnerState>('state');
    if (!state) return;
    const run = await this.env.DATABASE.prepare(
      'SELECT run_status AS status, cancel_requested_at, deadline_at, created_at FROM debug_diagnosis_runs WHERE id = ?'
    )
      .bind(state.runId)
      .first<{
        status: string;
        cancel_requested_at: string | null;
        deadline_at: string | null;
        created_at: string;
      }>();
    if (!run || ['succeeded', 'failed', 'cancelled'].includes(run.status)) return;
    if (run.cancel_requested_at)
      return this.finish(
        state,
        'cancelled',
        'Diagnosis cancelled by an administrator',
        'CANCELLED'
      );
    if (
      Date.now() >=
      (run.deadline_at
        ? Date.parse(run.deadline_at)
        : Date.parse(run.created_at) + resolveDebugAgentConfig(this.env).hardDeadlineMs)
    )
      return this.finish(
        state,
        'failed',
        'Diagnosis exceeded its configured hard deadline',
        'DEADLINE_EXCEEDED'
      );

    const stepKey =
      state.currentStep === 'model'
        ? `model:${state.turns + 1}`
        : `tool:${state.turns}:${state.pendingTools[0]?.id ?? 'missing'}`;
    if (state.completedStepKeys.includes(stepKey)) {
      const now = Date.now();
      const minimumDelayMs = resolveDiagnosisCompletedStepDelayMs(
        this.env.DIAGNOSIS_COMPLETED_STEP_MIN_DELAY_MS
      );
      await this.ctx.storage.setAlarm(Math.max(now + minimumDelayMs, now + 1));
      return;
    }
    if (state.inFlightStepKey === stepKey) {
      await this.finish(
        state,
        'failed',
        'Executor restarted while an external step outcome was ambiguous; retry this run safely',
        'AMBIGUOUS_STEP_OUTCOME'
      );
      return;
    }
    const started = Date.now();
    await this.heartbeat(state, stepKey);
    state.inFlightStepKey = stepKey;
    await this.ctx.storage.put('state', state);
    await this.event(
      state,
      `${stepKey}:started`,
      state.currentStep === 'model' ? 'model_turn' : 'evidence',
      'running',
      state.currentStep === 'tool' ? (state.pendingTools[0]?.function.name ?? null) : null,
      null,
      null,
      0
    );
    try {
      if (state.currentStep === 'model') await this.runModelStep(state, stepKey, started);
      else await this.runToolStep(state, stepKey, started);
    } catch (error) {
      await this.handleFailure(state, stepKey, started, error);
    }
  }

  private async runModelStep(state: RunnerState, stepKey: string, started: number): Promise<void> {
    const config = resolveDebugAgentConfig(this.env);
    if (state.turns >= config.maxTurns)
      throw new Error('Debugging agent reached its turn limit without a diagnosis');
    const estimate = estimatedTokens(state.messages);
    const remaining = config.runTokenLimit - state.inputTokens - state.outputTokens;
    if (remaining <= estimate) throw new Error('Per-run debugging token ceiling reached');
    const reservation = await consumeFeatureTokenBudget(
      this.env.KV,
      INTERACTIVE_DEBUG_FEATURE_KEY,
      remaining,
      config.dailyTokenLimit,
      this.env
    );
    if (!reservation.allowed) throw new Error('Daily deployment debugging budget exhausted');
    let completion;
    const maxTokens = Math.min(config.modelOutputTokens, remaining - estimate);
    const turnStartedMs = Date.now();
    try {
      completion = await complete(
        this.env,
        config,
        INTERACTIVE_DEBUG_FEATURE_KEY,
        state.messages,
        maxTokens
      );
    } catch (error) {
      await releaseFeatureTokenBudget(
        this.env.KV,
        INTERACTIVE_DEBUG_FEATURE_KEY,
        remaining,
        config.dailyTokenLimit,
        this.env
      );
      throw error;
    }
    const message = completion.choices?.[0]?.message;
    if (!message) throw new Error('Debugging model returned no message');
    state.turns++;
    runnerTraceLog(state).turns.push({
      turn: state.turns,
      startedAt: new Date(turnStartedMs).toISOString(),
      durationMs: Date.now() - turnStartedMs,
      maxTokens,
      promptTokens: completion.usage?.prompt_tokens ?? null,
      completionTokens: completion.usage?.completion_tokens ?? null,
      model: completion.resolvedModel ?? config.model,
    });
    const usedOutput = completion.usage?.completion_tokens ?? 0;
    const usedInput = completion.usage?.prompt_tokens ?? estimate;
    state.inputTokens += usedInput;
    state.outputTokens += usedOutput;
    const released = await releaseFeatureTokenBudget(
      this.env.KV,
      INTERACTIVE_DEBUG_FEATURE_KEY,
      Math.max(0, remaining - usedInput - usedOutput),
      config.dailyTokenLimit,
      this.env
    );
    state.dailyTokensUsed = released.usedTokens;
    const tools = message.tool_calls ?? [];
    state.messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: tools });
    state.pendingTools = tools;
    state.currentStep = tools.length ? 'tool' : 'model';
    state.attempt = 0;
    state.completedStepKeys.push(stepKey);
    state.inFlightStepKey = null;
    await this.event(
      state,
      stepKey,
      'model_turn',
      'succeeded',
      null,
      null,
      null,
      Date.now() - started
    );
    if (!tools.length) {
      const diagnosis = String(redactSensitiveData(message.content?.trim() ?? ''));
      if (!diagnosis) throw new Error('Debugging model returned an empty diagnosis');
      await this.completeRun(state, diagnosis, config.model);
      return;
    }
    await this.checkpointAndSchedule(state);
  }

  private async runToolStep(state: RunnerState, stepKey: string, started: number): Promise<void> {
    const call = state.pendingTools[0];
    if (!call) throw new Error('Diagnosis tool checkpoint is missing its tool call');
    const config = resolveDebugAgentConfig(this.env);
    const toolStartedMs = Date.now();
    const result = await executeTool(this.env, state.window, config, call);
    state.messages.push({ role: 'tool', content: result, tool_call_id: call.id });
    runnerTraceLog(state).toolCalls.push({
      turn: state.turns,
      toolCallId: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
      resultMessageIndex: state.messages.length - 1,
      startedAt: new Date(toolStartedMs).toISOString(),
      durationMs: Date.now() - toolStartedMs,
    });
    state.pendingTools.shift();
    state.currentStep = state.pendingTools.length ? 'tool' : 'model';
    state.attempt = 0;
    state.completedStepKeys.push(stepKey);
    state.inFlightStepKey = null;
    const parsed: Record<string, unknown> = (() => {
      try {
        const parsedRaw = JSON.parse(result) as unknown;
        return maybeJsonRecord(parsedRaw) ?? {};
      } catch {
        return {};
      }
    })();
    await this.event(
      state,
      stepKey,
      'evidence',
      parsed.error ? 'failed' : 'succeeded',
      call.function.name,
      String(redactSensitiveData(call.function.arguments)).slice(0, 300),
      String(redactSensitiveData(result)).slice(0, 1000),
      Date.now() - started,
      parsed.error ? 'EVIDENCE_SOURCE_UNAVAILABLE' : null,
      parsed.error ? safeMessage(parsed.cause ?? parsed.error) : null,
      resultCount(result)
    );
    await this.checkpointAndSchedule(state);
  }

  private async checkpointAndSchedule(state: RunnerState, delay = 0): Promise<void> {
    const now = new Date().toISOString();
    const config = resolveDebugAgentConfig(this.env);
    await this.env.DATABASE.prepare(
      "UPDATE debug_diagnosis_runs SET current_step=?,heartbeat_at=?,turns=?,input_tokens=?,output_tokens=?,daily_tokens_used=?,daily_token_limit=?,attempt=?,updated_at=? WHERE id=? AND run_status IN ('queued','running')"
    )
      .bind(
        state.currentStep,
        now,
        state.turns,
        state.inputTokens,
        state.outputTokens,
        state.dailyTokensUsed,
        config.dailyTokenLimit,
        state.attempt,
        now,
        state.runId
      )
      .run();
    await this.ctx.storage.put('state', state);
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }

  private async heartbeat(state: RunnerState, step: string): Promise<void> {
    const now = new Date().toISOString();
    await this.env.DATABASE.prepare(
      "UPDATE debug_diagnosis_runs SET status='running',run_status='running',started_at=COALESCE(started_at, ?),current_step=?,heartbeat_at=?,updated_at=?,executor_version=?,attempt=? WHERE id=? AND run_status IN ('queued','running') AND cancel_requested_at IS NULL"
    )
      .bind(now, step, now, now, EXECUTOR_VERSION, state.attempt, state.runId)
      .run();
  }

  private async event(
    state: RunnerState,
    stepKey: string,
    type: string,
    status: string,
    source: string | null,
    args: string | null,
    evidence: string | null,
    duration: number,
    code: string | null = null,
    message: string | null = null,
    count: number | null = null
  ): Promise<void> {
    await appendRunEvent(this.env.DATABASE, state, {
      stepKey,
      type,
      status,
      source,
      args,
      evidence,
      duration,
      code,
      message,
      count,
    });
  }

  private async handleFailure(
    state: RunnerState,
    stepKey: string,
    started: number,
    error: unknown
  ): Promise<void> {
    const config = resolveDebugAgentConfig(this.env);
    const kind = classifyDiagnosisFailure(error);
    const message = safeMessage(error);
    if (kind.transient && state.attempt < config.stepMaxRetries) {
      state.inFlightStepKey = null;
      state.attempt++;
      const delay = diagnosisRetryDelay(
        state.attempt,
        config.retryBaseDelayMs,
        config.retryMaxDelayMs
      );
      await this.event(
        state,
        `${stepKey}:retry:${state.attempt}`,
        'retry',
        'retrying',
        null,
        null,
        null,
        Date.now() - started,
        kind.code,
        message
      );
      await this.checkpointAndSchedule(state, delay);
      return;
    }
    await this.finish(state, 'failed', message, kind.code);
  }

  private async completeRun(state: RunnerState, diagnosis: string, model: string): Promise<void> {
    const id = ulid();
    const now = new Date().toISOString();
    const config = resolveDebugAgentConfig(this.env);
    const completed = await completeDiagnosisRunTransition(this.env.DATABASE, {
      runId: state.runId,
      diagnosisId: id,
      eventId: ulid(),
      errorId: state.window.errorId,
      startTime: new Date(state.window.startMs).toISOString(),
      endTime: new Date(state.window.endMs).toISOString(),
      diagnosis,
      model,
      turns: state.turns,
      inputTokens: state.inputTokens,
      outputTokens: state.outputTokens,
      dailyTokensUsed: state.dailyTokensUsed,
      dailyTokenLimit: config.dailyTokenLimit,
      createdBy: state.createdBy,
      now,
    });
    if (completed) {
      await recordRunnerTrace(this.env, state, config, 'succeeded', { diagnosisId: id, diagnosis });
    } else {
      await this.settleBlockedCompletion(state);
    }
    await this.ctx.storage.put('state', state);
  }

  private async finish(
    state: RunnerState,
    status: 'failed' | 'cancelled',
    message: string,
    code: string
  ): Promise<void> {
    const now = new Date().toISOString();
    const won = await finishDiagnosisRunTransition(this.env.DATABASE, {
      runId: state.runId,
      eventId: ulid(),
      status,
      message,
      code,
      now,
    });
    // Only the writer that won the terminal transition records the trace, so a run has one.
    if (won) await this.captureTrace(state, status, code, message);
    await this.ctx.storage.put('state', state);
  }

  /**
   * The stale-run reconciler (`reconcileDiagnosisRuns`) terminalizes deadline-exceeded runs from
   * the cron, outside this object. It calls this after winning that transition so the run still
   * leaves a trace of what its checkpoint holds. If the runner is mid-step, the trace stops at the
   * last checkpoint and omits the in-flight model turn or tool call. Never throws.
   */
  async captureTerminalTrace(
    status: 'failed' | 'cancelled',
    code: string,
    message: string
  ): Promise<void> {
    const state = await this.ctx.storage.get<RunnerState>('state');
    if (state) await this.captureTrace(state, status, code, message);
  }

  private async captureTrace(
    state: RunnerState,
    status: 'failed' | 'cancelled',
    code: string,
    message: string
  ): Promise<void> {
    let config;
    try {
      config = resolveDebugAgentConfig(this.env);
    } catch {
      return; // A misconfigured model already failed the run; there is no config to record.
    }
    await recordRunnerTrace(this.env, state, config, status, { code, message });
  }

  private async settleBlockedCompletion(state: RunnerState): Promise<void> {
    const run = await this.env.DATABASE.prepare(
      'SELECT run_status,cancel_requested_at,deadline_at,created_at FROM debug_diagnosis_runs WHERE id=?'
    )
      .bind(state.runId)
      .first<{
        run_status: string;
        cancel_requested_at: string | null;
        deadline_at: string | null;
        created_at: string;
      }>();
    if (!run || ['succeeded', 'failed', 'cancelled'].includes(run.run_status)) return;
    if (run.cancel_requested_at) {
      await this.finish(state, 'cancelled', 'Diagnosis cancelled by an administrator', 'CANCELLED');
      return;
    }
    const deadline = run.deadline_at
      ? Date.parse(run.deadline_at)
      : Date.parse(run.created_at) + resolveDebugAgentConfig(this.env).hardDeadlineMs;
    if (Date.now() >= deadline) {
      await this.finish(
        state,
        'failed',
        'Diagnosis exceeded its configured hard deadline',
        'DEADLINE_EXCEEDED'
      );
    }
  }
}
