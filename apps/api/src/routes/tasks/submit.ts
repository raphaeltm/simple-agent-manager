import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { markTaskSubmitOperation } from '../../lib/task-submit-diagnostics';
import { finishIfClientLeaves } from '../../lib/wait-until';
import { getAuth, requireApproved, requireAuth } from '../../middleware/auth';
import { AppError, errors } from '../../middleware/error';
import { jsonValidator, SubmitTaskSchema } from '../../schemas';
import { requireArchivedForkSource } from '../../services/archived-chat-fork';
import { cliOperationReceipt } from '../../services/cli-operation-receipts';
import { submitTask } from '../../services/submit-task';
import { requireTaskSubmitProjectCapability } from '../../services/task-submit-authorization';
import { requireRepositoryUserAccess } from '../projects/_helpers';
const submitRoutes = new Hono<{ Bindings: Env }>();
submitRoutes.post(
  '/submit',
  requireAuth(),
  requireApproved(),
  jsonValidator(SubmitTaskSchema),
  async (c, next) => {
    const projectId = c.req.param('projectId');
    if (!projectId) throw errors.badRequest('projectId is required');
    try {
      await requireTaskSubmitProjectCapability(
        c.env,
        drizzle(c.env.DATABASE, { schema }),
        projectId,
        getAuth(c).user.id
      );
    } catch (error) {
      markTaskSubmitOperation(error, 'route_project_authorization');
      throw error;
    }
    const body = c.req.valid('json');
    if (body.sourceSessionId) {
      try {
        if (!c.req.header('Idempotency-Key'))
          throw errors.badRequest('Archived Fork requires Idempotency-Key');
        await requireArchivedForkSource(c.env, projectId, getAuth(c).user.id, body.sourceSessionId);
      } catch (error) {
        if (error instanceof AppError)
          return c.json(
            { ...error.toJSON(), rejectedBeforeEffects: true },
            error.statusCode as 400
          );
        throw error;
      }
    }
    return cliOperationReceipt(c, next);
  },
  async (c) => {
    const projectId = c.req.param('projectId');
    if (!projectId) throw errors.badRequest('projectId is required');
    // A first message with files waits for their copies; closing the tab must not drop it.
    return c.json(
      await finishIfClientLeaves(
        c,
        submitTask(
          c.env,
          getAuth(c).user,
          projectId,
          c.req.valid('json'),
          (promise) => c.executionCtx.waitUntil(promise),
          'web',
          undefined,
          (project) =>
            requireRepositoryUserAccess(
              c,
              drizzle(c.env.DATABASE, { schema }),
              project,
              getAuth(c).user.id
            )
        )
      ),
      202
    );
  }
);

export { submitRoutes };
