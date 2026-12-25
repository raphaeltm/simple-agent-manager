import type { WorkspaceConnectionTokenResponse } from '@simple-agent-manager/shared';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { credentialNotAfter, getAuth, requireApproved, requireAuth } from '../middleware/auth';
import { errors } from '../middleware/error';
import { rateLimitWorkspaceConnectionToken } from '../middleware/rate-limit';
import { jsonValidator, WorkspaceConnectionRequestSchema } from '../schemas';
import { signWorkspaceConnectionToken } from '../services/jwt';

const workspaceConnectionRoutes = new Hono<{ Bindings: Env }>();

// Apply auth middleware to all routes
workspaceConnectionRoutes.use('*', requireAuth(), requireApproved());

/**
 * POST /api/workspace-connection/token - Generate a workspace connection token for a workspace.
 * The token can be used to authenticate WebSocket connections to the VM agent.
 */
workspaceConnectionRoutes.post(
  '/token',
  (c, next) => rateLimitWorkspaceConnectionToken(c.env)(c, next),
  jsonValidator(WorkspaceConnectionRequestSchema),
  async (c) => {
    const auth = getAuth(c);
    const userId = auth.user.id;
    const db = drizzle(c.env.DATABASE, { schema });

    const body = c.req.valid('json');

    // Verify the workspace exists and belongs to the user
    const workspace = await db
      .select()
      .from(schema.workspaces)
      .where(and(eq(schema.workspaces.id, body.workspaceId), eq(schema.workspaces.userId, userId)))
      .limit(1);

    const ws = workspace[0];
    if (!ws) {
      throw errors.notFound('Workspace');
    }

    // Check workspace status — allow 'creating' so the UI can connect to
    // the boot-log WebSocket endpoint during workspace provisioning.
    if (ws.status !== 'running' && ws.status !== 'recovery' && ws.status !== 'creating') {
      throw errors.badRequest(`Workspace is not accessible (status: ${ws.status})`);
    }

    // Generate the workspace connection token
    if (!auth.session.token) {
      throw errors.unauthorized('Authentication required');
    }
    const { token, expiresAt } = await signWorkspaceConnectionToken(
      userId,
      body.workspaceId,
      c.env,
      {
        sessionToken: auth.session.token,
        notAfter: credentialNotAfter(c),
      }
    );

    // Canonical workspace URL is derived from workspace ID and base domain.
    // In multi-workspace-per-node mode, routing no longer depends on vmIp in this record.
    const workspaceUrl = `https://ws-${ws.id}.${c.env.BASE_DOMAIN}`;

    const response: WorkspaceConnectionTokenResponse = {
      token,
      expiresAt,
      workspaceUrl,
    };

    return c.json(response);
  }
);

export { workspaceConnectionRoutes };
