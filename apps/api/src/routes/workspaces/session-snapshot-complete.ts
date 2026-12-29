/**
 * `POST /:id/session-snapshot/complete`, split out of `session-snapshots.ts`
 * (`.claude/rules/18-file-size-limits.md`). Registered on the same router, so mounting and
 * callback auth are unchanged.
 */
import { and, eq } from 'drizzle-orm';
import { type Hono } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { expectJsonRecord, parseWithSchema } from '../../lib/runtime-validation';
import { errors } from '../../middleware/error';
import { isValidGitRefName } from '../../services/branch-name';
import { loadInstantStartupFailureAgent } from '../../services/instant-startup-preservation';
import { reportDegradedSessionSnapshot } from '../../services/session-snapshot-failure-report';
import { resolveSessionSnapshotCaptureBudgetBytes } from '../../services/session-snapshot-limits';
import { sanitizeSessionSnapshotManifest } from '../../services/session-snapshot-manifest-hygiene';
import {
  buildSessionSnapshotR2Key,
  completeSessionSnapshot,
  type SessionSnapshotDegradation,
  type SessionSnapshotManifest,
  type SessionSnapshotStatus,
} from '../../services/session-snapshots';
import { markVmAgentContainerActiveWorkEndedBestEffort } from '../../services/vm-agent-container';
import { verifyWorkspaceCallbackAuth } from './_helpers';
import {
  containsOnlyRegenerableOpenCodeSkips,
  SessionSnapshotManifestSchema,
} from './session-snapshot-manifest';
import {
  checksumHex,
  COMPLETE_STATUSES,
  DEGRADATIONS,
  FULL_GIT_OBJECT_ID,
  optionalStringField,
  readJsonBody,
  requiredStringField,
  requireWorkspace,
  SHA256_HEX,
  stringField,
} from './session-snapshot-route-helpers';

export function registerSessionSnapshotCompleteRoute(routes: Hono<{ Bindings: Env }>): void {
  routes.post('/:id/session-snapshot/complete', async (c) => {
    const workspaceId = c.req.param('id');
    const callbackGeneration = await verifyWorkspaceCallbackAuth(c, workspaceId);
    const body = await readJsonBody(c);
    const { db, workspace } = await requireWorkspace(
      c,
      workspaceId,
      'session_snapshot_complete',
      callbackGeneration
    );
    const chatSessionId = stringField(body, 'chatSessionId');
    if (!workspace.chatSessionId || workspace.chatSessionId !== chatSessionId) {
      throw errors.forbidden('Snapshot chat session does not match workspace');
    }

    let status = requiredStringField(body, 'status') as SessionSnapshotStatus;
    let degradation = requiredStringField(body, 'degradation') as SessionSnapshotDegradation;
    const generation = requiredStringField(body, 'generation');
    if (!COMPLETE_STATUSES.has(status)) throw errors.badRequest('Invalid snapshot status');
    if (!DEGRADATIONS.has(degradation)) throw errors.badRequest('Invalid snapshot degradation');
    const manifestRecord = expectJsonRecord(body.manifest, 'snapshot manifest');
    let manifest: SessionSnapshotManifest;
    try {
      manifest = sanitizeSessionSnapshotManifest(
        parseWithSchema(SessionSnapshotManifestSchema, manifestRecord, 'session snapshot manifest')
      );
    } catch {
      throw errors.badRequest('Snapshot manifest is invalid');
    }
    if (
      manifest.version !== 1 ||
      manifest.chatSessionId !== chatSessionId ||
      manifest.workspaceId !== workspaceId
    ) {
      throw errors.badRequest('Snapshot manifest identity does not match request');
    }
    if (manifest.status !== status || manifest.degradation !== degradation) {
      throw errors.badRequest('Snapshot manifest lifecycle does not match request');
    }
    const requestedBaseCommit = stringField(body, 'baseCommit', false);
    if (
      requestedBaseCommit !== null &&
      manifest.baseCommit &&
      requestedBaseCommit !== manifest.baseCommit
    ) {
      throw errors.badRequest('Snapshot base commit does not match manifest');
    }
    const baseCommit = requestedBaseCommit ?? manifest.baseCommit ?? null;
    if (manifest.git) {
      if (!baseCommit) throw errors.badRequest('Snapshot Git metadata requires a base commit');
      if (!FULL_GIT_OBJECT_ID.test(baseCommit)) {
        throw errors.badRequest('Snapshot Git metadata requires a full Git object ID');
      }
      if (manifest.git.detached === Boolean(manifest.git.branch)) {
        throw errors.badRequest('Snapshot Git branch and detached state are inconsistent');
      }
      if (manifest.git.branch && !isValidGitRefName(manifest.git.branch)) {
        throw errors.badRequest('Snapshot Git branch is invalid');
      }
      if (manifest.git.detached && (manifest.git.upstream || manifest.git.remote)) {
        throw errors.badRequest('Detached snapshot Git state cannot include upstream metadata');
      }
      if (manifest.git.upstream && !manifest.git.remote) {
        throw errors.badRequest('Snapshot Git upstream requires remote metadata');
      }
      if (manifest.git.remote && !manifest.git.upstream) {
        throw errors.badRequest('Snapshot Git remote requires upstream metadata');
      }
      if (
        manifest.git.upstream &&
        (manifest.git.remote !== 'origin' || !manifest.git.upstream.startsWith('origin/'))
      ) {
        throw errors.badRequest('Snapshot Git upstream must use the canonical origin remote');
      }
      if (
        manifest.git.upstream &&
        !isValidGitRefName(manifest.git.upstream.slice('origin/'.length))
      ) {
        throw errors.badRequest('Snapshot Git upstream branch is invalid');
      }
    }
    if (
      (status === 'available' && degradation !== 'none') ||
      (status !== 'available' && degradation === 'none')
    ) {
      throw errors.badRequest('Snapshot lifecycle status and degradation are inconsistent');
    }
    const agentSessionId = optionalStringField(body, 'agentSessionId');
    const manifestAgentSessionId = optionalStringField(manifestRecord, 'agentSessionId');
    if (manifestAgentSessionId !== agentSessionId) {
      throw errors.badRequest('Snapshot agent session does not match request');
    }
    const acpSessionId = optionalStringField(manifestRecord, 'acpSessionId');
    const agentType = optionalStringField(manifestRecord, 'agentType');
    const freshHarness = manifest.harnessResumeMode === 'fresh';
    if (!freshHarness && (acpSessionId === null) !== (agentType === null)) {
      throw errors.badRequest('Snapshot agent context identity is incomplete');
    }
    const manifestArtifacts = expectJsonRecord(
      manifestRecord.artifacts ?? {},
      'snapshot manifest artifacts'
    );
    if (
      status === 'available' &&
      ((!freshHarness && acpSessionId === null) ||
        agentType === null ||
        manifest.skipped.length > 0)
    ) {
      throw errors.badRequest('Complete snapshots require harness identity and no skipped state');
    }
    if (status === 'available' && !('home' in manifestArtifacts)) {
      throw errors.badRequest('Complete snapshots require the state archive');
    }
    const authorization = await db
      .select()
      .from(schema.sessionSnapshots)
      .where(
        and(
          eq(schema.sessionSnapshots.chatSessionId, chatSessionId),
          eq(schema.sessionSnapshots.captureGeneration, generation)
        )
      )
      .get();
    if (!authorization) {
      throw errors.conflict('Snapshot capture generation is no longer current');
    }
    const startupCapture =
      Boolean(authorization.startupFailureIntentJson) && status === 'available';
    if (manifest.workspaceMutationFenceId && !startupCapture)
      throw errors.badRequest(
        'Workspace mutation fence requires current startup preservation authority'
      );
    if (startupCapture && !manifest.workspaceMutationFenceId)
      throw errors.badRequest(
        'Startup preservation snapshot requires a held workspace mutation fence'
      );
    if (startupCapture && body.quiesced === true)
      throw errors.badRequest('Startup mutation fence is not a stopped-source deletion proof');
    if (freshHarness || startupCapture) {
      const startupAgent = await loadInstantStartupFailureAgent(c.env, authorization);
      if (
        !startupAgent ||
        startupAgent.id !== agentSessionId ||
        startupAgent.agentType !== agentType ||
        authorization.workspaceId !== workspaceId ||
        authorization.nodeId !== workspace.nodeId ||
        stringField(body, 'runtime', false) !== 'cf-container' ||
        status !== 'available' ||
        degradation !== 'none' ||
        (freshHarness && acpSessionId !== null) ||
        !agentType ||
        manifest.skipped.length !== 0
      ) {
        throw errors.badRequest(
          'Fresh harness snapshot requires current startup preservation authority'
        );
      }
    }
    const artifactSizes: { homeBytes?: number; wipBytes?: number } = {};
    const artifactSha256: { homeSha256?: string; wipSha256?: string } = {};
    for (const [artifact, sizeKey] of [
      ['home', 'homeBytes'],
      ['wip', 'wipBytes'],
    ] as const) {
      if (!(artifact in manifestArtifacts)) continue;
      const artifactRecord = expectJsonRecord(
        manifestArtifacts[artifact],
        'snapshot ' + artifact + ' artifact'
      );
      const claimedSize = artifactRecord.sizeBytes;
      if (
        typeof claimedSize !== 'number' ||
        !Number.isSafeInteger(claimedSize) ||
        claimedSize < 0
      ) {
        throw errors.badRequest('Snapshot ' + artifact + ' size is invalid');
      }
      const claimedSha256 =
        typeof artifactRecord.sha256 === 'string' ? artifactRecord.sha256.toLowerCase() : '';
      if (!SHA256_HEX.test(claimedSha256)) {
        throw errors.badRequest('Snapshot ' + artifact + ' SHA-256 is invalid');
      }
      const object = await c.env.R2.head(
        buildSessionSnapshotR2Key(c.env, chatSessionId, generation, artifact)
      );
      if (!object) throw errors.badRequest('Snapshot ' + artifact + ' artifact is missing');
      if (object.size !== claimedSize)
        throw errors.badRequest('Snapshot ' + artifact + ' size does not match upload');
      const uploadedSha256 = checksumHex(object.checksums.sha256);
      if (uploadedSha256 !== null) {
        if (uploadedSha256 !== claimedSha256) {
          throw errors.badRequest('Snapshot ' + artifact + ' SHA-256 does not match upload');
        }
      } else {
        const authorizedSize =
          artifact === 'home'
            ? authorization.authorizedHomeBytes
            : authorization.authorizedWipBytes;
        const authorizedSha256 =
          artifact === 'home'
            ? authorization.authorizedHomeSha256
            : authorization.authorizedWipSha256;
        if (authorizedSize == null || authorizedSha256 == null) {
          throw errors.badRequest(
            'Snapshot ' +
              artifact +
              ' SHA-256 is absent from upload and no authorized checksum was recorded'
          );
        }
        if (authorizedSize !== claimedSize) {
          throw errors.badRequest(
            'Snapshot ' + artifact + ' size does not match authorized upload'
          );
        }
        if (authorizedSha256.toLowerCase() !== claimedSha256) {
          throw errors.badRequest(
            'Snapshot ' + artifact + ' SHA-256 does not match authorized upload'
          );
        }
      }
      artifactSizes[sizeKey] = object.size;
      artifactSha256[artifact === 'home' ? 'homeSha256' : 'wipSha256'] = claimedSha256;
    }
    const totalArtifactBytes = (artifactSizes.homeBytes ?? 0) + (artifactSizes.wipBytes ?? 0);
    if (
      (freshHarness || startupCapture) &&
      (!(artifactSizes.homeBytes && artifactSizes.homeBytes > 0) ||
        !baseCommit ||
        !manifest.git ||
        (artifactSizes.wipBytes !== undefined && artifactSizes.wipBytes <= 0))
    ) {
      throw errors.badRequest(
        'Fresh harness snapshot requires complete filesystem recovery artifacts'
      );
    }
    if (
      totalArtifactBytes > (await resolveSessionSnapshotCaptureBudgetBytes(c.env, authorization))
    ) {
      throw errors.badRequest('Snapshot artifacts exceed configured total budget');
    }
    if (
      status === 'degraded' &&
      degradation === 'entries-skipped' &&
      'home' in manifestArtifacts &&
      containsOnlyRegenerableOpenCodeSkips(manifest)
    ) {
      status = 'available';
      degradation = 'none';
      manifest = { ...manifest, status, degradation, skipped: [] };
    }

    await completeSessionSnapshot(db, c.env, {
      workspaceId,
      callbackGeneration,
      chatSessionId,
      agentSessionId,
      runtime: stringField(body, 'runtime', false) || 'runtime-neutral',
      baseCommit,
      captureGeneration: generation,
      status,
      degradation,
      manifest,
      ...(freshHarness || startupCapture
        ? { expectedStartupFailureIntentJson: authorization.startupFailureIntentJson }
        : {}),
      artifactSizes,
      artifactSha256,
      quiesced: body.quiesced === true,
    });

    await reportDegradedSessionSnapshot(c.env, {
      chatSessionId,
      workspaceId,
      nodeId: workspace.nodeId,
      userId: workspace.userId,
      generation,
      status,
      degradation,
      manifest,
    });

    await markVmAgentContainerActiveWorkEndedBestEffort(
      c.env,
      workspace.nodeId,
      'session_snapshot_complete'
    );

    return c.json({ status, degradation });
  });
}
