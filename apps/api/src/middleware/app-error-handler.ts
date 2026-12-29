import {
  CLOUDFLARE_BUILD_DELETION_CONFLICT,
  isCloudflareBuildDeletionConflict,
} from '@simple-agent-manager/app-deployment';
import { GitHubOAuthRateLimitError } from '@simple-agent-manager/repo-hosting';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import type { Env } from '../env';
import { clientIpFromHeaders } from '../lib/client-ip';
import { d1CauseCode, d1ErrorCategory, isFailedQueryError } from '../lib/d1-error-code';
import { log, serializeError } from '../lib/logger';
import { redactRequestPath } from '../lib/redact-request-path';
import { getTaskSubmitOperation } from '../lib/task-submit-diagnostics';
import { AdminSettingsUnavailableError } from '../services/admin-settings-unavailable';
import { GcpApiError, sanitizeGcpError } from '../services/gcp-errors';
import { GitHubWebhookUnavailableError } from '../services/github-webhook-availability';
import { persistError, redactSensitiveData } from '../services/observability';
import { TaskSubmitAuthorizationUnavailableError } from '../services/task-submit-authorization';
import { AppError } from './error';

type AppContext = Context<{ Bindings: Env }>;

interface RequestIdentifiers {
  nodeId?: string;
  workspaceId?: string;
  taskId?: string;
  sessionId?: string;
  projectId?: string;
}

const BENIGN_DISCONNECT_PATHS = new Set([
  '/api/notifications/ws',
  '/api/admin/observability/logs/ingest',
]);

function isBenignDisconnect(err: Error, path: string): boolean {
  if (!BENIGN_DISCONNECT_PATHS.has(path)) return false;
  const message = err.message.toLowerCase();
  return (
    message === 'network connection lost.' ||
    message.includes('network connection lost') ||
    message.includes('client disconnected') ||
    message.includes('canceled') ||
    message.includes('cancelled')
  );
}

function requestIdentifiers(c: AppContext): RequestIdentifiers {
  const params = c.req.param() as Record<string, string>;
  const path = new URL(c.req.url).pathname;
  return {
    nodeId: params.nodeId ?? (path.startsWith('/api/nodes/') ? params.id : undefined),
    workspaceId:
      params.workspaceId ?? (path.startsWith('/api/workspaces/') ? params.id : undefined),
    taskId: params.taskId,
    sessionId: params.sessionId,
    projectId: params.projectId,
  };
}

function configReadDiagnostic(err: Error) {
  if (err instanceof GitHubWebhookUnavailableError)
    return { step: err.step, category: err.category, ...err.operation };
  if (err instanceof AdminSettingsUnavailableError)
    return { category: err.failureCategory, ...err.diagnostic };
  return undefined;
}

/** Schedule best-effort error persistence without allowing the error path to throw. */
function scheduleErrorPersistence(
  c: AppContext,
  err: Error,
  status: number,
  requestId: string
): void {
  try {
    if (!c.env.OBSERVABILITY_DATABASE) return;
    const identifiers = requestIdentifiers(c);
    const auth = c.get('auth') as { user?: { id?: string } } | undefined;
    const causeCode = d1CauseCode(err);
    const d1Category = d1ErrorCategory(err);
    const failingOperation = getTaskSubmitOperation(err);
    const failedQuery = isFailedQueryError(err);
    const configDiagnostic = configReadDiagnostic(err);
    const safe = redactSensitiveData({
      message: failedQuery ? 'Failed query: [REDACTED]' : err.message || 'Unhandled API error',
      stack: failedQuery ? null : (err.stack ?? null),
      context: {
        requestId,
        ...(configDiagnostic ? { configRead: configDiagnostic } : {}),
        ...(failingOperation ? { failingOperation } : {}),
        ...(causeCode ? { causeCode } : {}),
        ...(d1Category ? { d1Category } : {}),
        path: redactRequestPath(new URL(c.req.url).pathname),
        method: c.req.method,
        status,
        ...identifiers,
      },
    });
    const persistence = persistError(
      c.env.OBSERVABILITY_DATABASE,
      {
        source: 'api',
        level: 'error',
        message: safe.message,
        stack: safe.stack,
        context: safe.context,
        userId: auth?.user?.id ?? null,
        nodeId: identifiers.nodeId ?? null,
        workspaceId: identifiers.workspaceId ?? null,
        taskId: identifiers.taskId ?? null,
        sessionId: identifiers.sessionId ?? null,
        ipAddress: clientIpFromHeaders((name) => c.req.header(name)) ?? null,
        userAgent: c.req.header('User-Agent') ?? null,
      },
      c.env
    ).catch(() => undefined);
    try {
      c.executionCtx.waitUntil(persistence);
    } catch {
      // The response path remains authoritative even if waitUntil is unavailable.
    }
  } catch {
    // Recording an error must never throw, recurse, or replace the original response.
  }
}

/** Global Hono error handler shared by the production Worker and worker integration tests. */
export function handleAppError(err: Error, c: AppContext): Response {
  if (err instanceof GitHubWebhookUnavailableError) c.header('Retry-After', '1');
  const path = new URL(c.req.url).pathname;
  if (isBenignDisconnect(err, path)) {
    // Only the fixed BENIGN_DISCONNECT_PATHS reach here; none carries a credential.
    log.warn('request_disconnected', {
      path,
      method: c.req.method,
      error: err.message,
    });
    return new Response(null, { status: 204 });
  }

  if (err instanceof TaskSubmitAuthorizationUnavailableError) {
    c.header('Retry-After', String(err.retryAfterSeconds));
  }
  if (err instanceof GitHubOAuthRateLimitError && err.retryAt !== undefined) {
    c.header('Retry-After', String(Math.max(1, Math.ceil((err.retryAt - Date.now()) / 1000))));
  }

  let status: number;
  let body: Record<string, unknown>;

  if (isCloudflareBuildDeletionConflict(err)) {
    status = 409;
    body = { error: 'CONFLICT', message: CLOUDFLARE_BUILD_DELETION_CONFLICT };
  } else if (err instanceof AppError) {
    status = err.statusCode;
    body = { ...err.toJSON() };
  } else if (err instanceof GcpApiError) {
    status = 502;
    body = {
      error: 'GCP_UPSTREAM_ERROR',
      message: sanitizeGcpError(err, 'global-handler'),
    };
  } else {
    status = 500;
    body = { error: 'INTERNAL_ERROR', message: 'Internal server error' };
  }

  if (status < 500) {
    if (status === 401 || status === 410) {
      log.info('request_rejected', { status, ...serializeError(err) });
    } else {
      log.warn('request_rejected', { status, ...serializeError(err) });
    }
    return c.json(body, status as ContentfulStatusCode);
  }

  const requestId = crypto.randomUUID();
  const failingOperation = getTaskSubmitOperation(err);
  const d1Category = d1ErrorCategory(err);
  log.error('request_error', {
    requestId,
    status,
    ...(failingOperation ? { failingOperation } : {}),
    ...(d1Category ? { d1Category } : {}),
    ...serializeError(err),
  });
  scheduleErrorPersistence(c, err, status, requestId);
  return c.json({ ...body, requestId }, status as ContentfulStatusCode);
}
