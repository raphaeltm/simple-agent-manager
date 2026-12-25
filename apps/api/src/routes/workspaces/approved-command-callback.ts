import { Hono } from 'hono';
import * as v from 'valibot';

import type { Env } from '../../env';
import { extractBearerToken } from '../../lib/auth-helpers';
import { readBoundedRequestBody } from '../../lib/bounded-request-body';
import { errors } from '../../middleware/error';
import { authorizeRun, finishRun } from '../../services/approved-commands/execution';
import {
  assertCommandsEnabled,
  commandLimits,
  loadRun,
  resultSchema,
  shaSchema,
} from '../../services/approved-commands/models';
import { verifyCallbackToken } from '../../services/jwt';
import { ACTIVE_WORKSPACE_STATUSES, assertWorkspaceCallbackResourceById } from './_helpers';

const authSchema = v.strictObject({
  agentSessionId: v.string(),
  revisionId: v.string(),
  commitSha: shaSchema,
});
/** Callback JWT only; mounted before the workspace browser/session middleware. */
export const approvedCommandCallbackRoutes = new Hono<{ Bindings: Env }>();
for (const operation of ['authorize', 'finish'] as const) {
  approvedCommandCallbackRoutes.post(`/:id/approved-commands/:runId/${operation}`, async (c) => {
    if (operation === 'authorize') await assertCommandsEnabled(c.env);
    const workspaceId = c.req.param('id');
    const token = await verifyCallbackToken(
      extractBearerToken(c.req.header('Authorization')),
      c.env
    );
    if (token.scope !== 'workspace' || token.workspace !== workspaceId)
      throw errors.forbidden('Workspace callback scope is required');
    if (!token.callbackGeneration)
      throw errors.gone('Restart this workspace to establish a command callback generation');
    const workspace = await assertWorkspaceCallbackResourceById(
      c.env,
      workspaceId,
      'approved_command',
      ACTIVE_WORKSPACE_STATUSES
    );
    if (workspace.callbackGeneration !== token.callbackGeneration)
      throw errors.gone('Workspace credential generation changed');
    const scope = await c.env.DATABASE.prepare(
      'SELECT project_id, session_id FROM approved_command_runs WHERE id = ? AND workspace_id = ? AND generation IS ? AND user_id = ?'
    )
      .bind(c.req.param('runId'), workspaceId, token.callbackGeneration, workspace.userId)
      .first();
    const parsedScope = v.safeParse(
      v.object({ project_id: v.string(), session_id: v.string() }),
      scope
    );
    if (!parsedScope.success || parsedScope.output.project_id !== workspace.projectId)
      throw errors.notFound('Command run');
    const run = await loadRun(
      c.env,
      parsedScope.output.project_id,
      parsedScope.output.session_id,
      c.req.param('runId')
    );
    let body: unknown;
    try {
      body = JSON.parse(
        new TextDecoder().decode(
          await readBoundedRequestBody(c.req.raw, (await commandLimits(c.env)).requestBytes)
        )
      ) as unknown;
    } catch {
      throw errors.badRequest('Invalid command callback body');
    }
    if (operation === 'authorize') {
      const p = v.safeParse(authSchema, body);
      if (!p.success) throw errors.badRequest('Invalid command authorization');
      return c.json(await authorizeRun(c.env, run, p.output));
    }
    const p = v.safeParse(resultSchema, body);
    if (!p.success) throw errors.badRequest('Invalid command result');
    await finishRun(c.env, run, p.output);
    return c.json({ ok: true });
  });
}
