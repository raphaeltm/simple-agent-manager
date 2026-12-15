import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { requireRouteParam } from '../../lib/route-helpers';
import { getUserId, requireApproved, requireAuth } from '../../middleware/auth';
import { errors } from '../../middleware/error';
import { nodeAgentRequest } from '../../services/node-agent';
import { getOwnedWorkspace } from './_helpers';

const messageQuarantineRoutes = new Hono<{ Bindings: Env }>();

// Read-only export; uses owner session auth, never callback auth. Original
// message and sequence IDs make an exported row recoverable without relabeling.
messageQuarantineRoutes.get(
  '/:id/message-quarantine',
  requireAuth(),
  requireApproved(),
  async (c) => {
    const userId = getUserId(c);
    const workspaceId = requireRouteParam(c, 'id');
    const workspace = await getOwnedWorkspace(
      drizzle(c.env.DATABASE, { schema }),
      workspaceId,
      userId,
      { includeDeleted: true }
    );
    if (!workspace.nodeId) throw errors.conflict('Workspace has no node for quarantine export');
    const cursor = c.req.query('after') ?? '0';
    if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) {
      throw errors.badRequest('Invalid after cursor');
    }
    const page = await nodeAgentRequest(
      workspace.nodeId,
      c.env,
      `/workspaces/${encodeURIComponent(workspaceId)}/message-quarantine?after=${cursor}`,
      {
        method: 'GET',
        userId,
        workspaceId,
        noWakeContainer: true,
      }
    );
    return c.json(page);
  }
);

export { messageQuarantineRoutes };
