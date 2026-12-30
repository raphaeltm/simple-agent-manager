import { eq } from 'drizzle-orm';
import { Hono } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { errors } from '../../middleware/error';
import { sanitizeSnapshotDiagnosticText } from '../../services/secret-redaction';
import { sessionSnapshotCompressionConfig } from '../../services/session-snapshot-compression';
import {
  generateSessionSnapshotDirectUploadUrl,
  sessionSnapshotDirectUploadAvailable,
} from '../../services/session-snapshot-direct-upload';
import { reportSessionSnapshotCaptureFailure } from '../../services/session-snapshot-failure-report';
import { resolveSessionSnapshotCaptureBudgetBytes } from '../../services/session-snapshot-limits';
import { sessionSnapshotRestoreResponse } from '../../services/session-snapshot-restore-response';
import {
  ensureSessionSnapshotUploadRelay,
  resolveSessionSnapshotUploadTargets,
  SESSION_SNAPSHOT_RELAY_AUTHORIZATION_HEADER,
  SESSION_SNAPSHOT_RELAY_NODE_ID_HEADER,
  verifySessionSnapshotRelayAuthorization,
} from '../../services/session-snapshot-upload-relay';
import {
  buildSessionSnapshotR2Key,
  getRestorableSessionSnapshot,
  prepareSessionSnapshot,
  recordSessionSnapshotArtifactAuthorization,
  recordSessionSnapshotCaptureFailure,
  recordSessionSnapshotProgress,
  recordSessionSnapshotRestoreResult,
} from '../../services/session-snapshots';
import { verifyWorkspaceCallbackAuth } from './_helpers';
import { registerSessionSnapshotCompleteRoute } from './session-snapshot-complete';
import {
  artifactFromParam,
  readJsonBody,
  requiredStringField,
  requireSnapshotArtifactTarget,
  requireWorkspace,
  SHA256_HEX,
  stringField,
} from './session-snapshot-route-helpers';

const sessionSnapshotRoutes = new Hono<{ Bindings: Env }>();

sessionSnapshotRoutes.post('/:id/session-snapshot/prepare', async (c) => {
  const workspaceId = c.req.param('id');
  const callbackGeneration = await verifyWorkspaceCallbackAuth(c, workspaceId);
  const body = await readJsonBody(c);
  const { db, workspace } = await requireWorkspace(
    c,
    workspaceId,
    'session_snapshot_prepare',
    callbackGeneration
  );
  const chatSessionId = requiredStringField(body, 'chatSessionId');
  const agentSessionId = stringField(body, 'agentSessionId', false);
  const runtime = stringField(body, 'runtime', false) || 'runtime-neutral';

  if (!workspace.chatSessionId || workspace.chatSessionId !== chatSessionId) {
    throw errors.forbidden('Snapshot chat session does not match workspace');
  }

  const prepared = await prepareSessionSnapshot(db, c.env, {
    workspaceId,
    nodeId: workspace.nodeId,
    projectId: workspace.projectId,
    userId: workspace.userId,
    chatSessionId,
    agentSessionId,
    runtime,
    callbackGeneration,
  });
  const directUploadAvailable = sessionSnapshotDirectUploadAvailable(c.env);
  const directUploadSupported = body.directUploadSupported === true;
  const uploadTargets = await resolveSessionSnapshotUploadTargets(c.env, {
    workspaceId,
    userId: workspace.userId,
    projectId: workspace.projectId,
    chatSessionId,
    generation: prepared.generation,
    directUploadAvailable,
    directUploadSupported,
    sourceNodeId: workspace.nodeId,
  });
  if (uploadTargets.needsRelayProvisioning && workspace.nodeId) {
    c.executionCtx.waitUntil(
      ensureSessionSnapshotUploadRelay(c.env, {
        userId: workspace.userId,
        sourceNodeId: workspace.nodeId,
        projectId: workspace.projectId,
      }).catch((error) => {
        log.error('session_snapshot.relay_provision_failed', {
          userId: workspace.userId,
          sourceNodeId: workspace.nodeId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
    );
  }

  return c.json({
    snapshotId: prepared.snapshotId,
    generation: prepared.generation,
    expiresAt: prepared.expiresAt,
    config: { ...prepared.config, ...(await sessionSnapshotCompressionConfig(c.env)) },
    upload: uploadTargets.upload,
    directUpload: uploadTargets.directUpload,
  });
});

sessionSnapshotRoutes.post('/:id/session-snapshot/progress', async (c) => {
  const workspaceId = c.req.param('id');
  const callbackGeneration = await verifyWorkspaceCallbackAuth(c, workspaceId);
  const body = await readJsonBody(c);
  const { db, workspace } = await requireWorkspace(
    c,
    workspaceId,
    'session_snapshot_progress',
    callbackGeneration
  );
  const chatSessionId = requiredStringField(body, 'chatSessionId');
  const generation = requiredStringField(body, 'generation');
  if (!workspace.chatSessionId || workspace.chatSessionId !== chatSessionId) {
    throw errors.forbidden('Snapshot chat session does not match workspace');
  }
  const recorded = await recordSessionSnapshotProgress(db, { chatSessionId, generation });
  if (!recorded) {
    throw errors.conflict('Snapshot capture generation is no longer current');
  }
  return c.body(null, 204);
});

sessionSnapshotRoutes.post('/:id/session-snapshot/failure', async (c) => {
  const workspaceId = c.req.param('id');
  const callbackGeneration = await verifyWorkspaceCallbackAuth(c, workspaceId);
  const body = await readJsonBody(c);
  const { db, workspace } = await requireWorkspace(
    c,
    workspaceId,
    'session_snapshot_failure',
    callbackGeneration
  );
  const chatSessionId = requiredStringField(body, 'chatSessionId');
  const generation = requiredStringField(body, 'generation');
  // Capture errors quote transport errors, which can embed presigned R2 URLs.
  const error = sanitizeSnapshotDiagnosticText(requiredStringField(body, 'error'));
  if (!workspace.chatSessionId || workspace.chatSessionId !== chatSessionId) {
    throw errors.forbidden('Snapshot chat session does not match workspace');
  }
  const recorded = await recordSessionSnapshotCaptureFailure(db, c.env, {
    chatSessionId,
    generation,
    error,
  });
  if (!recorded) {
    throw errors.conflict('Snapshot capture generation is no longer current');
  }
  await reportSessionSnapshotCaptureFailure(c.env, {
    chatSessionId,
    workspaceId,
    nodeId: workspace.nodeId,
    userId: workspace.userId,
    generation,
    error,
  });
  return c.body(null, 204);
});

sessionSnapshotRoutes.post('/:id/session-snapshot/artifacts/:artifact/upload-url', async (c) => {
  const { artifact, body, chatSessionId, generation, db, workspace } =
    await requireSnapshotArtifactTarget(c, true);
  await verifySessionSnapshotRelayAuthorization(
    c.env,
    workspace.userId,
    workspace.projectId,
    c.req.header(SESSION_SNAPSHOT_RELAY_NODE_ID_HEADER),
    c.req.header(SESSION_SNAPSHOT_RELAY_AUTHORIZATION_HEADER),
    workspace.nodeId
  );
  const capture = await db
    .select({
      generation: schema.sessionSnapshots.captureGeneration,
      captureBudgetBytes: schema.sessionSnapshots.captureBudgetBytes,
    })
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.chatSessionId, chatSessionId))
    .get();
  if (!capture || capture.generation !== generation) {
    throw errors.conflict('Snapshot capture generation is no longer current');
  }
  const sizeBytes = body.sizeBytes;
  if (
    typeof sizeBytes !== 'number' ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    sizeBytes > (await resolveSessionSnapshotCaptureBudgetBytes(c.env, capture))
  ) {
    throw errors.badRequest('Snapshot artifact size is invalid');
  }
  const sha256 = requiredStringField(body, 'sha256').toLowerCase();
  if (!SHA256_HEX.test(sha256)) {
    throw errors.badRequest('Snapshot artifact SHA-256 is invalid');
  }
  const key = buildSessionSnapshotR2Key(c.env, chatSessionId, generation, artifact);
  const uploadUrl = await generateSessionSnapshotDirectUploadUrl(c.env, {
    key,
    sizeBytes,
    sha256,
    contentType: artifact === 'home' ? 'application/x-tar' : 'application/octet-stream',
    checksumHeader: body.checksumHeader === true,
    owner: {
      workspaceId: c.req.param('id'),
      userId: workspace.userId,
      projectId: workspace.projectId,
    },
  });
  const recorded = await recordSessionSnapshotArtifactAuthorization(db, {
    chatSessionId,
    generation,
    artifact,
    sizeBytes,
    sha256,
  });
  if (!recorded) {
    throw errors.conflict('Snapshot capture generation is no longer current');
  }
  return c.json({ uploadUrl });
});

sessionSnapshotRoutes.put('/:id/session-snapshot/artifacts/:artifact', async (c) => {
  const { artifact, chatSessionId, generation, db } = await requireSnapshotArtifactTarget(c);
  const contentLength = c.req.header('content-length');
  if (!contentLength) throw errors.badRequest('Snapshot artifact Content-Length is required');
  const declaredBytes = Number.parseInt(contentLength, 10);
  if (!Number.isFinite(declaredBytes) || declaredBytes < 0) {
    throw errors.badRequest('Invalid Content-Length');
  }
  if (!c.req.raw.body) throw errors.badRequest('Snapshot artifact body is required');

  const capture = await db
    .select({
      generation: schema.sessionSnapshots.captureGeneration,
      captureBudgetBytes: schema.sessionSnapshots.captureBudgetBytes,
    })
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.chatSessionId, chatSessionId))
    .get();
  if (!capture || capture.generation !== generation) {
    throw errors.conflict('Snapshot capture generation is no longer current');
  }
  if (declaredBytes > (await resolveSessionSnapshotCaptureBudgetBytes(c.env, capture))) {
    throw errors.badRequest('Snapshot artifact exceeds configured total budget');
  }
  const sha256 = c.req.header('x-sam-content-sha256')?.trim().toLowerCase();
  if (!sha256 || !SHA256_HEX.test(sha256)) {
    throw errors.badRequest('Snapshot artifact SHA-256 is required');
  }

  const key = buildSessionSnapshotR2Key(c.env, chatSessionId, generation, artifact);
  await c.env.R2.put(key, c.req.raw.body, {
    httpMetadata: {
      contentType: artifact === 'home' ? 'application/x-tar' : 'application/octet-stream',
    },
    sha256,
  });
  return c.json({ key, artifact });
});

registerSessionSnapshotCompleteRoute(sessionSnapshotRoutes);

sessionSnapshotRoutes.get('/:id/session-snapshot/restore', async (c) => {
  const workspaceId = c.req.param('id');
  await verifyWorkspaceCallbackAuth(c, workspaceId);
  const { db, workspace } = await requireWorkspace(c, workspaceId, 'session_snapshot_restore');
  const chatSessionId = c.req.query('chatSessionId')?.trim() || workspace.chatSessionId;
  if (!chatSessionId) throw errors.badRequest('chatSessionId is required');
  if (workspace.chatSessionId !== chatSessionId) {
    throw errors.forbidden('Snapshot chat session does not match workspace');
  }

  const snapshot = await getRestorableSessionSnapshot(db, chatSessionId);
  if (!snapshot) {
    return c.json({ available: false, reason: 'snapshot_missing_or_unavailable' });
  }
  return c.json(
    await sessionSnapshotRestoreResponse(
      c.env,
      workspaceId,
      chatSessionId,
      snapshot,
      c.req.query('homeCompression')
    )
  );
});

sessionSnapshotRoutes.get('/:id/session-snapshot/artifacts/:artifact', async (c) => {
  const workspaceId = c.req.param('id');
  await verifyWorkspaceCallbackAuth(c, workspaceId);
  const artifact = artifactFromParam(c.req.param('artifact'));
  const chatSessionId = c.req.query('chatSessionId')?.trim();
  if (!chatSessionId) throw errors.badRequest('chatSessionId is required');
  const { db, workspace } = await requireWorkspace(
    c,
    workspaceId,
    'session_snapshot_artifact_download'
  );
  if (workspace.chatSessionId !== chatSessionId) {
    throw errors.forbidden('Snapshot chat session does not match workspace');
  }
  const snapshot = await getRestorableSessionSnapshot(db, chatSessionId);
  const key =
    artifact === 'home'
      ? snapshot?.homeR2Key
      : artifact === 'wip'
        ? snapshot?.wipR2Key
        : snapshot?.manifestR2Key;
  if (!key) throw errors.notFound('Snapshot artifact');
  const object = await c.env.R2.get(key);
  if (!object) throw errors.notFound('Snapshot artifact');
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  return new Response(object.body, { headers });
});

sessionSnapshotRoutes.post('/:id/session-snapshot/restore-result', async (c) => {
  const workspaceId = c.req.param('id');
  const callbackGeneration = await verifyWorkspaceCallbackAuth(c, workspaceId);
  const body = await readJsonBody(c);
  const { db, workspace } = await requireWorkspace(
    c,
    workspaceId,
    'session_snapshot_restore_result',
    callbackGeneration
  );
  const chatSessionId = requiredStringField(body, 'chatSessionId');
  if (workspace.chatSessionId !== chatSessionId) {
    throw errors.forbidden('Snapshot chat session does not match workspace');
  }
  await recordSessionSnapshotRestoreResult(db, c.env, {
    chatSessionId,
    status: requiredStringField(body, 'status'),
    // Restore errors can quote the presigned download URL.
    message: (() => {
      const message = stringField(body, 'message', false);
      return message === null ? null : sanitizeSnapshotDiagnosticText(message);
    })(),
  });
  return c.body(null, 204);
});

export { sessionSnapshotRoutes };
