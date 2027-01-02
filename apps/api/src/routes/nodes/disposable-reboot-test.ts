import { Hono } from 'hono';
import * as v from 'valibot';

import type { Env } from '../../env';
import { getAuth, getUserId } from '../../middleware/auth';
import { errors } from '../../middleware/error';
import { jsonValidator } from '../../schemas';
import {
  inspectDisposableNodeReboot,
  startDisposableNodeReboot,
} from '../../services/disposable-node-reboot';
import { requireRebootTestEnvironment } from '../../services/disposable-node-reboot-plan';

/** Only mounted under the existing authenticated nodes surface. Never a production control. */
export const disposableNodeRebootRoutes = new Hono<{ Bindings: Env }>();
disposableNodeRebootRoutes.use('/:id/disposable-reboot-test', async (c, next) => {
  requireRebootTestEnvironment(c.env);
  const { user } = getAuth(c);
  if (user.role !== 'superadmin' || user.status !== 'active')
    throw errors.forbidden('Active superadmin access required for disposable staging tests');
  c.header('Cache-Control', 'no-store');
  await next();
});
const ConfirmationSchema = v.strictObject({
  confirmInstanceId: v.string(),
  confirmIncarnation: v.string(),
  disposable: v.literal(true),
});
disposableNodeRebootRoutes.post(
  '/:id/disposable-reboot-test',
  jsonValidator(ConfirmationSchema),
  async (c) =>
    c.json(
      await startDisposableNodeReboot(c.env, c.req.param('id'), getUserId(c), c.req.valid('json')),
      202
    )
);
disposableNodeRebootRoutes.get('/:id/disposable-reboot-test', async (c) =>
  c.json(await inspectDisposableNodeReboot(c.env, c.req.param('id'), getUserId(c)))
);
