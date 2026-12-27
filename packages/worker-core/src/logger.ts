/**
 * Structured Logging Utility
 *
 * Provides consistent structured JSON logging for Cloudflare Workers.
 * All log entries are searchable in Cloudflare's log dashboard.
 *
 * Each log entry is emitted as a single-line JSON object for Cloudflare
 * Workers dashboard filtering (e.g. filter by event name or level).
 *
 * Usage:
 *   import { log } from '@simple-agent-manager/worker-core';
 *   log.info('task_run.state_change', { taskId, fromStatus, toStatus });
 *   log.error('node_provisioning_failed', { nodeId, error: err.message });
 *
 * Module-scoped logger (prefixes all events with module name):
 *   import { createModuleLogger } from '@simple-agent-manager/worker-core';
 *   const log = createModuleLogger('transcribe');
 *   log.info('request_received');  // emits event: "transcribe.request_received"
 *
 * Error serialization:
 *   import { serializeError } from '@simple-agent-manager/worker-core';
 *   log.error('operation_failed', { ...serializeError(err), nodeId });
 *
 * Error-sink logger (hands error-level entries to a caller-supplied sink):
 *   import { createErrorSinkLogger } from '@simple-agent-manager/worker-core';
 *   const ilog = createErrorSinkLogger((entry) => persist(entry), ctx.waitUntil.bind(ctx));
 *   ilog.error('api_failure', { path: '/api/test' }); // also handed to the sink
 *
 * The worker's `createInstrumentedLogger` (apps/api/src/lib/logger.ts) is this
 * logger with the observability D1 writer plugged in as the sink. The package
 * owns no persistence and reads no environment.
 */

import { redactCredentialTokens } from './credential-token-redaction';
import { d1CauseCode } from './d1-error-code';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug: (event: string, details?: Record<string, unknown>) => void;
  info: (event: string, details?: Record<string, unknown>) => void;
  warn: (event: string, details?: Record<string, unknown>) => void;
  error: (event: string, details?: Record<string, unknown>) => void;
}

interface LogEntry {
  timestamp: string;
  level: LogLevel;
  event: string;
  [key: string]: unknown;
}

const REDACTED = '[REDACTED]';
const REDACTED_MESSAGE = '[REDACTED_ERROR_MESSAGE]';
const SENSITIVE_KEY_RE =
  /(?:^|[_-])(authorization|cookie|token|secret|password|passwd|credential|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session|set[_-]?cookie)(?:$|[_-])/i;
const SENSITIVE_VALUE_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*|\bsam_[A-Za-z0-9_]*\b/gi;
// A compact JWS (three base64url segments, header starting `eyJ`), wherever it sits in a value:
// a request path, a URL, an error message. Kept separate from `redactCredentialTokens`, whose
// shapes are shared with the VM agent's canary fixture.
// A match may only start at an `eyJ` that is not inside a longer base64url run. With `\b` it could
// start after every `-`, so a long `eyJ-eyJ-…` value (a logged URL path) cost quadratic time.
const JWT_VALUE_RE =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;

function sanitizeString(value: string, redactWholeValue: boolean): string {
  if (redactWholeValue) return REDACTED;
  // Credential tokens first: `sam_[A-Za-z0-9_]*` stops at a `-`, so on its own it would leave the
  // tail of a base64url `sam_pat_…` token in the log line.
  return redactCredentialTokens(value, REDACTED)
    .replace(JWT_VALUE_RE, REDACTED)
    .replace(SENSITIVE_VALUE_RE, REDACTED);
}

function sanitizeLogValue(value: unknown, key?: string): unknown {
  const redactWholeValue = key ? SENSITIVE_KEY_RE.test(key) : false;

  if (typeof value === 'string') return sanitizeString(value, redactWholeValue);
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (value instanceof Error) return serializeError(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeLogValue(item));

  const sanitized: Record<string, unknown> = {};
  for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
    sanitized[childKey] = sanitizeLogValue(childValue, childKey);
  }
  return sanitized;
}

function sanitizeLogDetails(details: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    sanitized[key] = sanitizeLogValue(value, key);
  }
  return sanitized;
}

/** Serialize an Error (or unknown) into a structured log-safe object. */
export function serializeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const result: Record<string, unknown> = {
      error: REDACTED_MESSAGE,
      errorName: err.name,
    };
    const causeCode = d1CauseCode(err);
    if (causeCode) result.causeCode = causeCode;
    if (err.cause) {
      result.cause = REDACTED_MESSAGE;
    }
    return result;
  }
  return { error: sanitizeString(String(err), false) };
}

function emit(level: LogLevel, event: string, details: Record<string, unknown> = {}): void {
  const entry: LogEntry = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...sanitizeLogDetails(details),
  };

  const json = JSON.stringify(entry);
  switch (level) {
    case 'error':
      console.error(json);
      break;
    case 'warn':
      console.warn(json);
      break;
    case 'debug':
      console.debug(json);
      break;
    default:
      console.log(json);
  }
}

export const log: Logger = {
  debug: (event: string, details?: Record<string, unknown>) => emit('debug', event, details),
  info: (event: string, details?: Record<string, unknown>) => emit('info', event, details),
  warn: (event: string, details?: Record<string, unknown>) => emit('warn', event, details),
  error: (event: string, details?: Record<string, unknown>) => emit('error', event, details),
};

/** Create a logger that prefixes all event names with `module.` */
export function createModuleLogger(module: string): Logger {
  return {
    debug: (event: string, details?: Record<string, unknown>) =>
      emit('debug', `${module}.${event}`, details),
    info: (event: string, details?: Record<string, unknown>) =>
      emit('info', `${module}.${event}`, details),
    warn: (event: string, details?: Record<string, unknown>) =>
      emit('warn', `${module}.${event}`, details),
    error: (event: string, details?: Record<string, unknown>) =>
      emit('error', `${module}.${event}`, details),
  };
}

/** An error-level entry handed to a {@link LoggedErrorSink}. `context` is already sanitized. */
export interface LoggedErrorEntry {
  event: string;
  context: Record<string, unknown> | null;
}

/** Port: persists an error-level entry. Implemented by the worker (observability D1). */
export type LoggedErrorSink = (entry: LoggedErrorEntry) => Promise<unknown>;

/**
 * Create a logger that also hands error-level entries to `sink`.
 * Non-error entries are logged to console only. Sink calls are fire-and-forget via waitUntil.
 * If sink or waitUntil is null, behaves identically to the standard `log` object.
 */
export function createErrorSinkLogger(
  sink: LoggedErrorSink | null,
  waitUntil: ((promise: Promise<unknown>) => void) | null
): Logger {
  return {
    debug: (event: string, details?: Record<string, unknown>) => emit('debug', event, details),
    info: (event: string, details?: Record<string, unknown>) => emit('info', event, details),
    warn: (event: string, details?: Record<string, unknown>) => emit('warn', event, details),
    error: (event: string, details?: Record<string, unknown>) => {
      emit('error', event, details);

      if (sink && waitUntil) {
        waitUntil(sink({ event, context: details ? sanitizeLogDetails(details) : null }));
      }
    },
  };
}
