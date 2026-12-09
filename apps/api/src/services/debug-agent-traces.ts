/**
 * Full, redacted run traces for SAM's debugging agent (idea 01M9EB7X13ZS01R7GF2G2V3G42, Part A).
 *
 * Both drivers record one trace per run, successful or failed:
 * - the inline triage loop, `runDebugDiagnosis()` (`debug-agent-runs.ts`)
 * - the step-wise `DiagnosisRunner` Durable Object (`durable-objects/diagnosis-runner.ts`)
 *
 * The trace document is JSON in the private platform bucket (`env.R2`, the bucket that also holds
 * black box node log captures and diagnostic artifacts) under `debug-agent-traces/<yyyy>/<mm>/<id>.json`.
 * The ProjectData archive bucket is not used: its objects belong to project archive semantics.
 * A `debug_agent_traces` D1 row indexes each object so traces, including failed runs, can be
 * listed without scanning R2. The daily operations-telemetry retention sweep deletes both after
 * `operations.debugAgentTraceRetentionDays`.
 *
 * Capture never fails or stalls a diagnosis: `recordDebugAgentTrace` swallows and logs every
 * error and gives up after `operations.debugAgentTraceWriteTimeoutMs`.
 *
 * Redaction: tool results are already redacted where they are produced (`boundedResult` in
 * `debug-agent-tools.ts`), so the model never saw raw secrets in them. Assistant text, tool-call
 * arguments and failure messages are not redacted on the way into `messages`, so the whole
 * document passes through `redactSensitiveData` before it is stored.
 */
import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import type { ChatMessage, DebugConfig, DebugWindow } from './debug-agent-common';
import { classifyDiagnosisFailure, safeDiagnosisMessage } from './diagnosis-runner-policy';
import { withDeadline } from './fetch-timeout';
import { redactSensitiveData } from './observability';
import { OPERATIONS_TELEMETRY_DEFAULTS } from './operations-telemetry-defaults';
import { resolveOperationsTelemetrySetting } from './operations-telemetry-settings';
import { REDACTED } from './secret-redaction';

export const DEBUG_AGENT_TRACE_SCHEMA_VERSION = 1;
export const DEBUG_AGENT_TRACE_PREFIX = 'debug-agent-traces/';
/** Rows (and R2 objects) deleted per purge batch; the daily sweep drains up to 20 batches. */
export const DEFAULT_DEBUG_AGENT_TRACE_PURGE_BATCH = 100;
export const DEFAULT_DEBUG_AGENT_TRACE_LIST_LIMIT = 50;
export const MAX_DEBUG_AGENT_TRACE_LIST_LIMIT = 200;

export type DebugAgentTraceDriver = 'inline' | 'diagnosis-runner';
export type DebugAgentTraceOutcome = 'succeeded' | 'failed' | 'cancelled';

/** One model call. Token counts are null when the provider reported no usage. */
export interface DebugAgentTraceTurn {
  turn: number;
  startedAt: string;
  durationMs: number;
  maxTokens: number;
  promptTokens: number | null;
  completionTokens: number | null;
  /** The model this turn was actually sent to (see `Completion.resolvedModel`). */
  model: string;
}

/**
 * One tool execution. The exact result the model saw is `messages[resultMessageIndex].content`;
 * it is referenced rather than copied so a trace stays within its size estimate.
 */
export interface DebugAgentTraceToolCall {
  turn: number;
  toolCallId: string;
  name: string;
  arguments: string;
  resultMessageIndex: number;
  startedAt: string;
  durationMs: number;
}

/** Per-run timing log both drivers accumulate while the agent runs. */
export interface DebugAgentTraceLog {
  turns: DebugAgentTraceTurn[];
  toolCalls: DebugAgentTraceToolCall[];
}

export function createDebugAgentTraceLog(): DebugAgentTraceLog {
  return { turns: [], toolCalls: [] };
}

export interface DebugAgentTraceInput {
  driver: DebugAgentTraceDriver;
  featureKey: string;
  config: DebugConfig;
  window: DebugWindow;
  runId: string | null;
  diagnosisId: string | null;
  /** Null only for DO runs checkpointed before traces existed. */
  startedAt: string | null;
  messages: ChatMessage[];
  traceLog: DebugAgentTraceLog;
  usage: { turns: number; inputTokens: number; outputTokens: number };
  outcome: DebugAgentTraceOutcome;
  diagnosis: string | null;
  failure: { code: string; message: string } | null;
}

export interface DebugAgentTraceDocument {
  schemaVersion: number;
  traceId: string;
  driver: DebugAgentTraceDriver;
  featureKey: string;
  model: string;
  config: DebugConfig;
  input: { errorId: string | null; startTime: string; endTime: string };
  runId: string | null;
  diagnosisId: string | null;
  startedAt: string | null;
  finishedAt: string;
  outcome: DebugAgentTraceOutcome;
  failure: { code: string; message: string } | null;
  diagnosis: string | null;
  usage: { turns: number; inputTokens: number; outputTokens: number };
  turns: DebugAgentTraceTurn[];
  toolCalls: DebugAgentTraceToolCall[];
  messages: ChatMessage[];
}

export interface DebugAgentTraceSummary {
  id: string;
  schemaVersion: number;
  driver: string;
  featureKey: string;
  model: string;
  outcome: string;
  failureCode: string | null;
  runId: string | null;
  diagnosisId: string | null;
  errorId: string | null;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  sizeBytes: number;
  createdAt: string;
}

interface TraceRow {
  id: string;
  r2_key: string;
  schema_version: number;
  driver: string;
  feature_key: string;
  model: string;
  outcome: string;
  failure_code: string | null;
  run_id: string | null;
  diagnosis_id: string | null;
  error_id: string | null;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  size_bytes: number;
  created_at: string;
}

const TRACE_COLUMNS =
  'id, r2_key, schema_version, driver, feature_key, model, outcome, failure_code, run_id, diagnosis_id, error_id, turns, input_tokens, output_tokens, size_bytes, created_at';

function toSummary(row: TraceRow): DebugAgentTraceSummary {
  return {
    id: row.id,
    schemaVersion: row.schema_version,
    driver: row.driver,
    featureKey: row.feature_key,
    model: row.model,
    outcome: row.outcome,
    failureCode: row.failure_code,
    runId: row.run_id,
    diagnosisId: row.diagnosis_id,
    errorId: row.error_id,
    turns: row.turns,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
  };
}

export function debugAgentTraceKey(traceId: string, at: Date): string {
  const year = String(at.getUTCFullYear());
  const month = String(at.getUTCMonth() + 1).padStart(2, '0');
  return `${DEBUG_AGENT_TRACE_PREFIX}${year}/${month}/${traceId}.json`;
}

/**
 * A failure code a replay harness can group on. The agent's own limit errors get specific codes;
 * anything else keeps the runner's transient/permanent classification (or the caller's code).
 */
export function debugAgentTraceFailureCode(error: unknown, fallback?: string): string {
  const message = safeDiagnosisMessage(error).toLowerCase();
  if (message.includes('turn limit')) return 'TURN_LIMIT';
  if (message.includes('token ceiling')) return 'RUN_TOKEN_CEILING';
  if (message.includes('budget exhausted')) return 'DAILY_BUDGET_EXHAUSTED';
  return fallback ?? classifyDiagnosisFailure(error).code;
}

/**
 * Traces are kept for months, so on top of the shared secret redaction they also drop personal
 * data that the key-based pass cannot see inside free text and JSON-in-string tool results:
 * email addresses and IPv4 addresses. Where this changes a tool result, the stored text differs
 * from what the model saw only by the `[REDACTED]` marker.
 */
const TRACE_PERSONAL_DATA_PATTERNS = [
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g,
] as const;

function redactTracePersonalData<T>(value: T): T {
  if (typeof value === 'string') {
    return TRACE_PERSONAL_DATA_PATTERNS.reduce(
      (text, pattern) => text.replace(pattern, REDACTED),
      value as string
    ) as T;
  }
  if (Array.isArray(value)) return value.map((item) => redactTracePersonalData(item)) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, nested]) => [
      key,
      redactTracePersonalData(nested),
    ])
  ) as T;
}

/**
 * The model a trace is attributed to: the one the last model turn was actually sent to, or the
 * configured model when the run failed before any model call. `config.model` stays in the
 * document as the configured value, and every turn records its own model.
 */
function traceModel(input: DebugAgentTraceInput): string {
  return input.traceLog.turns.at(-1)?.model ?? input.config.model;
}

export function buildDebugAgentTraceDocument(
  traceId: string,
  input: DebugAgentTraceInput,
  finishedAt: string
): DebugAgentTraceDocument {
  return redactTracePersonalData(
    redactSensitiveData({
      schemaVersion: DEBUG_AGENT_TRACE_SCHEMA_VERSION,
      traceId,
      driver: input.driver,
      featureKey: input.featureKey,
      model: traceModel(input),
      config: { ...input.config },
      input: {
        errorId: input.window.errorId,
        startTime: new Date(input.window.startMs).toISOString(),
        endTime: new Date(input.window.endMs).toISOString(),
      },
      runId: input.runId,
      diagnosisId: input.diagnosisId,
      startedAt: input.startedAt,
      finishedAt,
      outcome: input.outcome,
      failure: input.failure,
      diagnosis: input.diagnosis,
      usage: { ...input.usage },
      turns: input.traceLog.turns,
      toolCalls: input.traceLog.toolCalls,
      messages: input.messages,
    })
  );
}

async function writeTrace(
  env: Env,
  traceId: string,
  input: DebugAgentTraceInput,
  now: Date
): Promise<string> {
  const createdAt = now.toISOString();
  const r2Key = debugAgentTraceKey(traceId, now);
  const body = JSON.stringify(buildDebugAgentTraceDocument(traceId, input, createdAt));
  const sizeBytes = new TextEncoder().encode(body).byteLength;
  // Index row first, object second. If the object write fails, or the isolate stops before it
  // lands, the row is the worst that is left: reads return `document: null` and the retention
  // sweep deletes it on schedule. The reverse order could leave an object no sweep ever finds.
  await env.DATABASE.prepare(
    `INSERT INTO debug_agent_traces (${TRACE_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )
    .bind(
      traceId,
      r2Key,
      DEBUG_AGENT_TRACE_SCHEMA_VERSION,
      input.driver,
      input.featureKey,
      traceModel(input),
      input.outcome,
      input.failure?.code ?? null,
      input.runId,
      input.diagnosisId,
      input.window.errorId,
      input.usage.turns,
      input.usage.inputTokens,
      input.usage.outputTokens,
      sizeBytes,
      createdAt
    )
    .run();
  try {
    await env.R2.put(r2Key, body, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { traceId, driver: input.driver, outcome: input.outcome },
    });
  } catch (error) {
    await env.DATABASE.prepare('DELETE FROM debug_agent_traces WHERE id = ?')
      .bind(traceId)
      .run()
      .catch(() => undefined);
    throw error;
  }
  return traceId;
}

/**
 * Store one run's trace. Never throws, and never holds the diagnosis longer than the configured
 * write timeout: a trace is evidence about a diagnosis, not part of it. The deadline starts
 * before the timeout setting is read, so a slow settings read spends the same budget (the read
 * itself is capped at the default) instead of adding to it. Returns the trace id, or null when
 * the trace could not be saved.
 */
export async function recordDebugAgentTrace(
  env: Env,
  input: DebugAgentTraceInput,
  now: Date = new Date()
): Promise<string | null> {
  const traceId = ulid();
  const startedMs = Date.now();
  const defaultTimeoutMs = OPERATIONS_TELEMETRY_DEFAULTS.debugAgentTraceWriteTimeoutMs;
  let timeoutMs: number = defaultTimeoutMs;
  try {
    timeoutMs = await withDeadline(
      () => resolveOperationsTelemetrySetting(env, 'debugAgentTraceWriteTimeoutMs'),
      defaultTimeoutMs
    ).catch(() => defaultTimeoutMs);
    const remainingMs = timeoutMs - (Date.now() - startedMs);
    if (remainingMs <= 0) throw new Error(`trace write budget of ${timeoutMs}ms already spent`);
    return await withDeadline(() => writeTrace(env, traceId, input, now), remainingMs);
  } catch (error) {
    log.warn('debug_agent_trace.write_failed', {
      traceId,
      driver: input.driver,
      featureKey: input.featureKey,
      runId: input.runId,
      diagnosisId: input.diagnosisId,
      errorId: input.window.errorId,
      outcome: input.outcome,
      timeoutMs,
      elapsedMs: Date.now() - startedMs,
      error: safeDiagnosisMessage(error),
      action: 'diagnosis_continues_without_trace',
    });
    return null;
  }
}

export interface ListDebugAgentTracesFilter {
  since?: string;
  until?: string;
  outcome?: DebugAgentTraceOutcome;
  runId?: string;
  diagnosisId?: string;
  limit?: number;
}

/** Newest first. `truncated` says more rows matched than were returned. */
export async function listDebugAgentTraces(
  env: Env,
  filter: ListDebugAgentTracesFilter
): Promise<{ traces: DebugAgentTraceSummary[]; truncated: boolean }> {
  const limit = Math.max(
    1,
    Math.min(MAX_DEBUG_AGENT_TRACE_LIST_LIMIT, filter.limit ?? DEFAULT_DEBUG_AGENT_TRACE_LIST_LIMIT)
  );
  const conditions: string[] = [];
  const binds: unknown[] = [];
  if (filter.since) {
    conditions.push('created_at >= ?');
    binds.push(filter.since);
  }
  if (filter.until) {
    conditions.push('created_at < ?');
    binds.push(filter.until);
  }
  if (filter.outcome) {
    conditions.push('outcome = ?');
    binds.push(filter.outcome);
  }
  if (filter.runId) {
    conditions.push('run_id = ?');
    binds.push(filter.runId);
  }
  if (filter.diagnosisId) {
    conditions.push('diagnosis_id = ?');
    binds.push(filter.diagnosisId);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = await env.DATABASE.prepare(
    `SELECT ${TRACE_COLUMNS} FROM debug_agent_traces ${where} ORDER BY created_at DESC, id DESC LIMIT ?`
  )
    .bind(...binds, limit + 1)
    .all<TraceRow>();
  return {
    traces: rows.results.slice(0, limit).map(toSummary),
    truncated: rows.results.length > limit,
  };
}

/** One trace: its index row and the stored document (null when the object is gone). */
export async function getDebugAgentTrace(
  env: Env,
  traceId: string
): Promise<{ trace: DebugAgentTraceSummary; document: unknown } | null> {
  const row = await env.DATABASE.prepare(
    `SELECT ${TRACE_COLUMNS} FROM debug_agent_traces WHERE id = ?`
  )
    .bind(traceId)
    .first<TraceRow>();
  if (!row) return null;
  // Keys are written only by `writeTrace`; refuse anything outside this feature's prefix anyway,
  // because the bucket also holds other diagnostic objects.
  if (!row.r2_key.startsWith(DEBUG_AGENT_TRACE_PREFIX)) {
    log.warn('debug_agent_trace.unexpected_key', { traceId, action: 'document_withheld' });
    return { trace: toSummary(row), document: null };
  }
  const object = await env.R2.get(row.r2_key);
  if (!object) return { trace: toSummary(row), document: null };
  try {
    return { trace: toSummary(row), document: JSON.parse(await object.text()) as unknown };
  } catch (error) {
    log.warn('debug_agent_trace.unreadable', { traceId, error: safeDiagnosisMessage(error) });
    return { trace: toSummary(row), document: null };
  }
}

/**
 * Delete one bounded batch of traces older than the retention: R2 objects first, then rows, so a
 * failure part-way leaves rows that the next run retries.
 */
export async function purgeExpiredDebugAgentTraces(
  env: Env,
  retentionDays: number,
  now: Date = new Date(),
  batchLimit: number = DEFAULT_DEBUG_AGENT_TRACE_PURGE_BATCH
): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const rows = await env.DATABASE.prepare(
    'SELECT id, r2_key FROM debug_agent_traces WHERE created_at < ? ORDER BY created_at, id LIMIT ?'
  )
    .bind(cutoff, batchLimit)
    .all<{ id: string; r2_key: string }>();
  if (rows.results.length === 0) return 0;
  const keys = rows.results
    .map((row) => row.r2_key)
    .filter((key) => key.startsWith(DEBUG_AGENT_TRACE_PREFIX));
  if (keys.length) await env.R2.delete(keys);
  await env.DATABASE.prepare(
    'DELETE FROM debug_agent_traces WHERE id IN (SELECT value FROM json_each(?))'
  )
    .bind(JSON.stringify(rows.results.map((row) => row.id)))
    .run();
  log.info('debug_agent_trace.purged', { count: rows.results.length, cutoff });
  return rows.results.length;
}
