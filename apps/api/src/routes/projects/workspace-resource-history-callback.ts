import { Hono } from 'hono';
import type { GenericSchema } from 'valibot';

import type { Env } from '../../env';
import { extractBearerToken } from '../../lib/auth-helpers';
import {
  readRequestJsonWithSchema,
  RequestBodyTooLargeError,
  RuntimeValidationError,
} from '../../lib/runtime-validation';
import { errors } from '../../middleware/error';
import { WorkspaceResourceUploadSchema } from '../../schemas';
import { type CallbackTokenPayload, verifyCallbackToken } from '../../services/jwt';
import { NetworkAuditUploadSchema, storeNetworkAudit } from '../../services/network-audit';
import {
  callbackTokenMatchesNode,
  callbackTokenMatchesWorkspace,
} from '../../services/node-callback-auth';
import {
  getWorkspaceResourceUploadMaxBytes,
  storeWorkspaceResourceChunk,
  type WorkspaceResourceUploadBody,
} from '../../services/workspace-resource-history';
import {
  assertWorkspaceAcceptsCallback,
  loadWorkspaceCallbackIdentity,
  WORKSPACE_CALLBACK_ACTIVE_STATUSES,
} from '../workspaces/_helpers';

// Stop sets 'stopping' before asking the VM to flush. This exception is limited
// to the telemetry sink. It grants no other callback or credential access.
const auditStatuses = new Set([...WORKSPACE_CALLBACK_ACTIVE_STATUSES, 'stopping']);

/**
 * Workspace resource telemetry upload route — mounted BEFORE projectsRoutes in index.ts
 * because VM agents authenticate with callback JWTs, not browser session cookies.
 */
const workspaceResourceHistoryCallbackRoute = new Hono<{ Bindings: Env }>();

function authorizedUploader(
  payload: CallbackTokenPayload,
  body: Pick<WorkspaceResourceUploadBody, 'workspaceId' | 'nodeId'>
): string | null {
  if (payload.scope === 'node') {
    if (!callbackTokenMatchesNode(payload, body.nodeId)) {
      throw errors.forbidden('Callback token is not authorized for this node');
    }
    return payload.workspace;
  }

  if (callbackTokenMatchesWorkspace(payload, body.workspaceId)) {
    return null;
  }

  throw errors.forbidden('Callback token is not authorized for this workspace');
}

async function readUploadBody<T extends GenericSchema>(schema: T, request: Request, env: Env) {
  try {
    const requestMaxBytes = getWorkspaceResourceUploadMaxBytes(env) * 2 + 64 * 1024;
    return await readRequestJsonWithSchema(
      schema,
      request,
      'workspace-telemetry-upload',
      requestMaxBytes
    );
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      throw errors.badRequest(error.message);
    }
    if (error instanceof RuntimeValidationError) {
      throw errors.badRequest(error.message);
    }
    throw error;
  }
}

workspaceResourceHistoryCallbackRoute.post('/:id/workspace-resource-history', async (c) => {
  const projectId = c.req.param('id');
  const token = extractBearerToken(c.req.header('Authorization'));
  const payload = await verifyCallbackToken(token, c.env);
  const body = await readUploadBody(WorkspaceResourceUploadSchema, c.req.raw, c.env);
  const uploadedByNodeId = authorizedUploader(payload, body);
  const result = await storeWorkspaceResourceChunk(c.env, projectId, body, uploadedByNodeId);
  return c.json({
    summaryId: result.summaryId,
    chunkId: result.chunkId,
    idempotent: result.idempotent,
  });
});

// A separate callback keeps hosts out of long-lived R2 history even on rollback.
workspaceResourceHistoryCallbackRoute.post('/:id/workspace-network-audit', async (c) => {
  const token = extractBearerToken(c.req.header('Authorization'));
  const payload = await verifyCallbackToken(token, c.env);
  const body = await readUploadBody(NetworkAuditUploadSchema, c.req.raw, c.env);
  const nodeId = authorizedUploader(payload, body);
  const projectId = c.req.param('id');
  const { workspaceId, chunkSequence, startedAt, endedAt, networkAudit } = body;
  const workspace = await loadWorkspaceCallbackIdentity(c.env, workspaceId);
  if (!workspace || workspace.projectId !== projectId) throw errors.notFound('Workspace');
  if (
    (nodeId && nodeId !== workspace.nodeId) ||
    (body.nodeId != null && body.nodeId !== workspace.nodeId)
  )
    throw errors.forbidden('Node identity does not match workspace');
  await assertWorkspaceAcceptsCallback(
    c.env,
    workspace,
    workspaceId,
    'network_audit',
    auditStatuses
  );
  await storeNetworkAudit(
    c.env,
    {
      projectId,
      workspaceId,
      startedAt,
      endedAt,
      chunkId: workspaceId + ':' + chunkSequence,
      sessionId: null,
      taskId: null,
    },
    networkAudit,
    workspace.chatSessionId
  );
  return c.json({ saved: true });
});

export { workspaceResourceHistoryCallbackRoute };
