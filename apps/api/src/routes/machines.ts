/**
 * People's own machines in a compute pool.
 *
 * People (session auth): create a join code, list machines. Removing one is `DELETE /api/nodes/:id`.
 * Machines (no session): `/install.sh`, `/enroll` (join code), `/:nodeId/token` (machine key).
 * Auth is per route on purpose: a wildcard would put session auth in front of the machine routes.
 */
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import * as v from 'valibot';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { extractBearerToken } from '../lib/auth-helpers';
import { getAuth, requireApproved, requireAuth } from '../middleware/auth';
import { requireProjectCapability } from '../middleware/project-auth';
import { rateLimit } from '../middleware/rate-limit';
import { jsonValidator } from '../schemas';
import {
  createMachineEnrollment,
  enrollMachine,
  listMachines,
  refreshMachineToken,
} from '../services/machine-enrollment';
import { buildMachineInstallScript } from '../services/machine-install-script';

export const machinesRoutes = new Hono<{ Bindings: Env }>();

/** Joining is rare; this only slows down guessing. */
const enrollRateLimit = rateLimit({
  limit: 20,
  windowSeconds: 60,
  keyPrefix: 'rl:machine-enroll',
  useIp: true,
});
/** Every machine behind one address asks every two minutes, so this one is much wider. */
const tokenRateLimit = rateLimit({
  limit: 300,
  windowSeconds: 60,
  keyPrefix: 'rl:machine-token',
  useIp: true,
});

const CreateSchema = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64)),
  pool: v.variant('scope', [
    v.object({ scope: v.literal('user') }),
    v.object({
      scope: v.literal('project'),
      projectId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
    }),
  ]),
});

const positiveInt = (max: number) =>
  v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(max));

const EnrollSchema = v.object({
  code: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  installId: v.pipe(v.string(), v.uuid()),
  facts: v.object({
    hostname: v.pipe(v.string(), v.maxLength(255)),
    os: v.picklist(['linux', 'darwin']),
    arch: v.picklist(['amd64', 'arm64']),
    vcpu: positiveInt(1024),
    memoryMb: positiveInt(16 * 1024 * 1024),
    diskGb: positiveInt(1024 * 1024),
  }),
});

machinesRoutes.get('/', requireAuth(), requireApproved(), async (c) =>
  c.json({ machines: await listMachines(c.env, getAuth(c).user.id) })
);

machinesRoutes.post(
  '/',
  requireAuth(),
  requireApproved(),
  jsonValidator(CreateSchema),
  async (c) => {
    const { user } = getAuth(c);
    const { name, pool } = c.req.valid('json');
    if (pool.scope === 'project') {
      // Project owners and admins only: the pool decides where every member's work may run.
      await requireProjectCapability(
        drizzle(c.env.DATABASE, { schema }),
        pool.projectId,
        user.id,
        'secret:write'
      );
    }
    const created = await createMachineEnrollment(c.env, { userId: user.id, name, pool });
    const script = `https://api.${c.env.BASE_DOMAIN}/api/machines/install.sh`;
    return c.json(
      { ...created, command: `curl -fsSL ${script} | sudo sh -s -- --code ${created.code}` },
      201,
      { 'Cache-Control': 'no-store' }
    );
  }
);

machinesRoutes.get('/install.sh', (c) => {
  const release = c.env.VM_AGENT_REQUIRED_VERSION?.trim() || null;
  return c.body(buildMachineInstallScript(`https://api.${c.env.BASE_DOMAIN}`, release), 200, {
    'Content-Type': 'text/x-shellscript; charset=utf-8',
    'Cache-Control': 'no-store',
  });
});

machinesRoutes.post('/enroll', enrollRateLimit, jsonValidator(EnrollSchema), async (c) =>
  c.json(await enrollMachine(c.env, c.req.valid('json')), 201, { 'Cache-Control': 'no-store' })
);

machinesRoutes.post('/:nodeId/token', tokenRateLimit, async (c) => {
  const key = extractBearerToken(c.req.header('Authorization'));
  return c.json(await refreshMachineToken(c.env, c.req.param('nodeId'), key), 200, {
    'Cache-Control': 'no-store',
  });
});
