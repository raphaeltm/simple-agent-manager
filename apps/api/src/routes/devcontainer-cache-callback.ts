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

/**
 * Devcontainer cache links for a node's VM agent. Mounted BEFORE nodesRoutes in index.ts, because
 * the VM agent holds a callback JWT, not a session cookie (.claude/rules/34).
 *
 * These routes take the NODE's callback token, not the workspace's. Processes inside a devcontainer
 * can read the workspace token, and must not be able to replace an image that every later workspace
 * of the project starts from. The node token never enters a container.
 */
const devcontainerCacheCallbackRoute = new Hono<{ Bindings: Env }>();

const WORKSPACE_STATUSES_USING_CACHE: ReadonlySet<string> = new Set([
  'creating',
  'running',
  'recovery',
]);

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
  const row = await drizzle(c.env.DATABASE, { schema })
    .select({
      nodeId: schema.workspaces.nodeId,
      projectId: schema.workspaces.projectId,
      repository: schema.workspaces.repository,
      devcontainerConfigName: schema.workspaces.devcontainerConfigName,
      status: schema.workspaces.status,
      nodeStatus: schema.nodes.status,
      nodeClass: schema.nodes.nodeClass,
    })
    .from(schema.workspaces)
    .innerJoin(schema.nodes, eq(schema.nodes.id, schema.workspaces.nodeId))
    .where(and(eq(schema.workspaces.id, workspaceId), eq(schema.workspaces.nodeId, nodeId)))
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
  if (!WORKSPACE_STATUSES_USING_CACHE.has(row.status)) {
    throw errors.gone(`Workspace is ${row.status}; callback resource is gone`);
  }
  // A person's own machine is under that person's control, so it must not supply an image that other
  // members' workspaces start from. It also keeps its own Docker build cache between chats.
  if (isUserOwnedNodeClass(row.nodeClass)) {
    throw errors.forbidden('Devcontainer cache is not available on this node');
  }
  if (!row.projectId) {
    throw errors.forbidden('Workspace is not linked to a project');
  }
  return {
    projectId: row.projectId,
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
