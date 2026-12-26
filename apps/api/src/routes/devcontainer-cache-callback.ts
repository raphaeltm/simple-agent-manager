import { isUserOwnedNodeClass } from '@simple-agent-manager/shared';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type { Context } from 'hono';
import { Hono } from 'hono';
import * as v from 'valibot';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { parseWithSchema, readRequestJsonRecord } from '../lib/runtime-validation';
import { errors } from '../middleware/error';
import { hasProjectCapability } from '../middleware/project-auth';
import {
  createDevcontainerCacheDownload,
  createDevcontainerCacheUpload,
  DEVCONTAINER_CACHE_ARCHITECTURES,
  type DevcontainerCacheScope,
} from '../services/devcontainer-cache';
import {
  nodeStatusTerminatesCallbacks,
  verifyNodeCallbackAuth,
} from '../services/node-callback-auth';
import { WORKSPACE_CALLBACK_ACTIVE_STATUSES } from '../services/workspace-callback-identity';

/**
 * Devcontainer cache links for a node's VM agent. Mounted BEFORE nodesRoutes in index.ts, because
 * the VM agent holds a callback JWT, not a session cookie (.claude/rules/34).
 *
 * These routes take the NODE's callback token, not the workspace's. Processes inside a devcontainer
 * are handed the workspace token, and must not be able to replace the image later workspaces start
 * from. SAM never hands a managed VM's node token to a devcontainer. An Instant session's container
 * holds its node token, so those nodes are refused below.
 */
const devcontainerCacheCallbackRoute = new Hono<{ Bindings: Env }>();

const downloadRequestSchema = v.object({
  architecture: v.picklist(DEVCONTAINER_CACHE_ARCHITECTURES),
});

const uploadRequestSchema = v.object({
  architecture: v.picklist(DEVCONTAINER_CACHE_ARCHITECTURES),
  sizeBytes: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});

async function parseBody<TSchema extends v.GenericSchema>(
  c: Context<{ Bindings: Env }>,
  bodySchema: TSchema
): Promise<v.InferOutput<TSchema>> {
  try {
    const body = await readRequestJsonRecord(c.req.raw, 'devcontainer_cache.body');
    return parseWithSchema(bodySchema, body, 'devcontainer_cache.body');
  } catch {
    throw errors.badRequest('Invalid devcontainer cache request');
  }
}

/** The scope of a live workspace on this live node, or a terminal response. */
async function requireCacheScope(
  c: Context<{ Bindings: Env }>,
  nodeId: string,
  workspaceId: string
): Promise<DevcontainerCacheScope> {
  const db = drizzle(c.env.DATABASE, { schema });
  const row = await db
    .select({
      nodeId: schema.workspaces.nodeId,
      projectId: schema.workspaces.projectId,
      userId: schema.workspaces.userId,
      repository: schema.workspaces.repository,
      devcontainerConfigName: schema.workspaces.devcontainerConfigName,
      status: schema.workspaces.status,
      nodeStatus: schema.nodes.status,
      nodeClass: schema.nodes.nodeClass,
      runtime: schema.nodes.runtime,
    })
    .from(schema.workspaces)
    .innerJoin(schema.nodes, eq(schema.nodes.id, schema.workspaces.nodeId))
    .where(
      and(
        eq(schema.workspaces.id, workspaceId),
        eq(schema.workspaces.nodeId, nodeId),
        // Placement never mixes owners. If it ever did, the node must not reach the other owner's image.
        eq(schema.nodes.userId, schema.workspaces.userId)
      )
    )
    .get();

  // The same answer for a missing workspace and one on another node, so a node learns nothing.
  if (!row || row.nodeId !== nodeId) {
    log.warn('devcontainer_cache.workspace_not_on_node', {
      nodeId,
      workspaceId,
      action: 'rejected',
    });
    throw errors.notFound('Workspace');
  }
  if (nodeStatusTerminatesCallbacks(row.nodeStatus)) {
    throw errors.gone(`Node is ${row.nodeStatus}; callback resource is gone`);
  }
  if (!WORKSPACE_CALLBACK_ACTIVE_STATUSES.has(row.status)) {
    throw errors.gone(`Workspace is ${row.status}; callback resource is gone`);
  }
  // Only SAM's own VMs build devcontainers. A person's own machine and an Instant container never do,
  // and whoever controls them holds their node token, so they must not supply an image.
  if (row.runtime !== 'vm' || isUserOwnedNodeClass(row.nodeClass)) {
    log.warn('devcontainer_cache.node_not_allowed', {
      nodeId,
      workspaceId,
      projectId: row.projectId,
      runtime: row.runtime,
      nodeClass: row.nodeClass,
      action: 'rejected',
    });
    throw errors.forbidden('Devcontainer cache is not available on this node');
  }
  if (!row.projectId) {
    throw errors.forbidden('Workspace is not linked to a project');
  }
  // The image holds the project's source, so its owner must still be allowed to work on the project.
  if (!(await hasProjectCapability(db, row.projectId, row.userId, 'workspace:write'))) {
    log.warn('devcontainer_cache.owner_lost_access', {
      nodeId,
      workspaceId,
      projectId: row.projectId,
      userId: row.userId,
      action: 'rejected',
    });
    throw errors.forbidden('The workspace owner can no longer work on this project');
  }
  return {
    projectId: row.projectId,
    userId: row.userId,
    repository: row.repository,
    devcontainerConfigName: row.devcontainerConfigName,
  };
}

devcontainerCacheCallbackRoute.post(
  '/:id/workspaces/:workspaceId/devcontainer-cache/download-url',
  async (c) => {
    const nodeId = c.req.param('id');
    const workspaceId = c.req.param('workspaceId');
    await verifyNodeCallbackAuth(c, nodeId);
    const { architecture } = await parseBody(c, downloadRequestSchema);
    const scope = await requireCacheScope(c, nodeId, workspaceId);

    const result = await createDevcontainerCacheDownload(c.env, scope, architecture);
    log.info('devcontainer_cache.download_requested', {
      nodeId,
      workspaceId,
      projectId: scope.projectId,
      architecture,
      enabled: result.enabled,
      sizeBytes: result.enabled ? (result.download?.sizeBytes ?? null) : null,
    });
    return c.json(result);
  }
);

devcontainerCacheCallbackRoute.post(
  '/:id/workspaces/:workspaceId/devcontainer-cache/upload-url',
  async (c) => {
    const nodeId = c.req.param('id');
    const workspaceId = c.req.param('workspaceId');
    await verifyNodeCallbackAuth(c, nodeId);
    const { architecture, sizeBytes } = await parseBody(c, uploadRequestSchema);
    const scope = await requireCacheScope(c, nodeId, workspaceId);

    const result = await createDevcontainerCacheUpload(c.env, scope, architecture, sizeBytes);
    log.info('devcontainer_cache.upload_requested', {
      nodeId,
      workspaceId,
      projectId: scope.projectId,
      architecture,
      enabled: result.enabled,
      sizeBytes,
    });
    return c.json(result);
  }
);

export { devcontainerCacheCallbackRoute };
