import type { ApprovedCommandsAction } from '@simple-agent-manager/shared';
import { Hono } from 'hono';
import * as v from 'valibot';

import type { Env } from '../../env';
import { readBoundedRequestBody } from '../../lib/bounded-request-body';
import { assertNotAgentSignInSession, getUserId } from '../../middleware/auth';
import { errors } from '../../middleware/error';
import { cancelRun } from '../../services/approved-commands/execution';
import { requireOwner } from '../../services/approved-commands/identity';
import {
  assertCommandsEnabled,
  commandLimits,
  loadRun,
} from '../../services/approved-commands/models';
import { decideRevision } from '../../services/approved-commands/revisions';
import { commandsView } from '../../services/approved-commands/view';
import { assertBrowserJsonWrite } from './secret-requests';

const actionSchema = v.variant('action', [
  v.strictObject({
    action: v.literal('approve'),
    revisionId: v.string(),
    secrets: v.record(v.string(), v.string()),
    outputReturned: v.optional(v.literal(true)),
  }),
  v.strictObject({ action: v.picklist(['decline', 'revoke']), revisionId: v.string() }),
  v.strictObject({ action: v.literal('cancel'), runId: v.string() }),
]) satisfies v.GenericSchema<ApprovedCommandsAction>;
export const approvedCommandsRoutes = new Hono<{ Bindings: Env }>();
const path = '/:id/sessions/:sessionId/approved-commands';
approvedCommandsRoutes.get(path, async (c) =>
  c.json(await commandsView(c.env, c.req.param('id'), c.req.param('sessionId'), getUserId(c)))
);
approvedCommandsRoutes.post(path, async (c) => {
  assertBrowserJsonWrite(c, 'command approval');
  assertNotAgentSignInSession(c);
  const project = c.req.param('id');
  const session = c.req.param('sessionId');
  const user = getUserId(c);
  await requireOwner(c.env, project, user);
  // Fixed error text: validators and JSON syntax errors must never echo secret fields.
  let input: ApprovedCommandsAction;
  try {
    const bytes = await readBoundedRequestBody(
      c.req.raw,
      (await commandLimits(c.env)).requestBytes
    );
    const parsed = v.safeParse(
      actionSchema,
      JSON.parse(new TextDecoder().decode(bytes)) as unknown
    );
    if (!parsed.success) throw new Error('invalid');
    input = parsed.output;
  } catch {
    throw errors.badRequest('Invalid command decision body');
  }
  if (input.action === 'approve') await assertCommandsEnabled(c.env);
  if (input.action === 'cancel') {
    await cancelRun(c.env, await loadRun(c.env, project, session, input.runId));
  } else {
    await decideRevision(c.env, project, session, user, input);
    // Revoke/replacement cancels the existing run; do not wait on a new command.
    const active = await c.env.DATABASE.prepare(
      'SELECT id FROM approved_command_runs WHERE project_id = ? AND session_id = ? AND released = 0 AND cancel_requested = 1'
    )
      .bind(project, session)
      .first('id');
    if (typeof active === 'string')
      await cancelRun(c.env, await loadRun(c.env, project, session, active));
  }
  return c.json(await commandsView(c.env, project, session, user));
});
