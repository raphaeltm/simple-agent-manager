/**
 * Plain state and helpers for the DiagnosisRunner Durable Object, kept out of the DO module so
 * they can be unit-tested without the `cloudflare:workers` runtime and so the DO stays within the
 * file size limit (.claude/rules/18-file-size-limits.md).
 */
import type { Env } from '../env';
import { maybeJsonRecord } from '../lib/runtime-validation';
import { ulid } from '../lib/ulid';
import {
  type ChatMessage,
  type DebugConfig,
  type DebugWindow,
  INTERACTIVE_DEBUG_FEATURE_KEY,
  SYSTEM_PROMPT,
  type ToolCall,
} from '../services/debug-agent-common';
import {
  createDebugAgentTraceLog,
  debugAgentTraceFailureCode,
  type DebugAgentTraceLog,
  type DebugAgentTraceOutcome,
  recordDebugAgentTrace,
} from '../services/debug-agent-traces';
import { safeDiagnosisMessage } from '../services/diagnosis-runner-policy';

export interface RunnerState {
  runId: string;
  createdBy: string;
  window: DebugWindow;
  messages: ChatMessage[];
  pendingTools: ToolCall[];
  currentStep: 'model' | 'tool';
  turns: number;
  inputTokens: number;
  outputTokens: number;
  dailyTokensUsed: number;
  sequence: number;
  attempt: number;
  completedStepKeys: string[];
  inFlightStepKey: string | null;
  /**
   * Trace timing (debug-agent-traces.ts). Optional because runs checkpointed before traces
   * existed have neither field; their trace starts from what the checkpoint still holds.
   */
  traceStartedAt?: string;
  traceLog?: DebugAgentTraceLog;
}

export function initialRunnerState(row: {
  id: string;
  created_by: string;
  error_id: string | null;
  start_time: string;
  end_time: string;
}): RunnerState {
  const diagnosisTarget = row.error_id
    ? `platform error ${row.error_id}`
    : 'the selected error window';
  return {
    runId: row.id,
    createdBy: row.created_by,
    window: {
      errorId: row.error_id,
      startMs: Date.parse(row.start_time),
      endMs: Date.parse(row.end_time),
    },
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: `Diagnose ${diagnosisTarget} from ${row.start_time} to ${row.end_time}.`,
      },
    ],
    pendingTools: [],
    currentStep: 'model',
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    dailyTokensUsed: 0,
    sequence: 0,
    attempt: 0,
    completedStepKeys: [],
    inFlightStepKey: null,
    traceStartedAt: new Date().toISOString(),
    traceLog: createDebugAgentTraceLog(),
  };
}

/** The state's trace log, created in place for runs checkpointed before traces existed. */
export function runnerTraceLog(state: RunnerState): DebugAgentTraceLog {
  state.traceLog ??= createDebugAgentTraceLog();
  return state.traceLog;
}

/** Record the run's trace on a terminal transition the runner won. Never throws. */
export async function recordRunnerTrace(
  env: Env,
  state: RunnerState,
  config: DebugConfig,
  outcome: DebugAgentTraceOutcome,
  result: { diagnosisId?: string; diagnosis?: string; code?: string; message?: string }
): Promise<void> {
  await recordDebugAgentTrace(env, {
    driver: 'diagnosis-runner',
    featureKey: INTERACTIVE_DEBUG_FEATURE_KEY,
    config,
    window: state.window,
    runId: state.runId,
    diagnosisId: result.diagnosisId ?? null,
    startedAt: state.traceStartedAt ?? null,
    messages: state.messages,
    traceLog: runnerTraceLog(state),
    usage: { turns: state.turns, inputTokens: state.inputTokens, outputTokens: state.outputTokens },
    outcome,
    diagnosis: result.diagnosis ?? null,
    failure:
      outcome === 'succeeded'
        ? null
        : {
            code: debugAgentTraceFailureCode(result.message ?? '', result.code),
            message: safeDiagnosisMessage(result.message ?? ''),
          },
  });
}

/** Exported for direct unit testing — see tests/unit/durable-objects/diagnosis-runner.test.ts. */
export function resultCount(result: string): number | null {
  try {
    const parsedRaw = JSON.parse(result) as unknown;
    const value = maybeJsonRecord(parsedRaw);
    if (!value) return null;
    if (typeof value.total === 'number') return value.total;
    const arrays = Object.values(value).filter(Array.isArray);
    return arrays.length ? arrays.reduce((count, items) => count + items.length, 0) : null;
  } catch {
    return null;
  }
}

/** Append one run event while the run is still active (idempotent on `stepKey`). */
export async function appendRunEvent(
  db: D1Database,
  state: RunnerState,
  event: {
    stepKey: string;
    type: string;
    status: string;
    source: string | null;
    args: string | null;
    evidence: string | null;
    duration: number;
    code: string | null;
    message: string | null;
    count: number | null;
  }
): Promise<void> {
  const { stepKey, type, status, source, args, evidence, duration, code, message, count } = event;
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT OR IGNORE INTO debug_diagnosis_run_events
        (id,run_id,sequence,step_key,event_type,status,source_name,arguments_preview,evidence_preview,result_count,duration_ms,retry_attempt,error_code,error_message,created_at)
       SELECT ?,?,COALESCE((SELECT MAX(sequence) FROM debug_diagnosis_run_events WHERE run_id=?),0)+1,?,?,?,?,?,?,?,?,?,?,?,?
       WHERE EXISTS (
         SELECT 1 FROM debug_diagnosis_runs
         WHERE id=? AND run_status IN ('queued','running')
           AND cancel_requested_at IS NULL
           AND (deadline_at IS NULL OR deadline_at>?)
       )`
    )
    .bind(
      ulid(),
      state.runId,
      state.runId,
      stepKey,
      type,
      status,
      source,
      args,
      evidence,
      count,
      duration,
      state.attempt,
      code,
      message,
      now,
      state.runId,
      now
    )
    .run();
  const persisted = await db
    .prepare('SELECT sequence FROM debug_diagnosis_run_events WHERE run_id=? AND step_key=?')
    .bind(state.runId, stepKey)
    .first<{ sequence: number }>();
  if (persisted) state.sequence = Math.max(state.sequence, persisted.sequence);
}
