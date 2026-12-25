/**
 * Registered machines ("bring your own machine", prototype).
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
import { getAuth, requireApproved, requireAuth } from '../middleware/auth';
import { errors } from '../middleware/error';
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

export const runnersRoutes = new Hono<{ Bindings: Env }>();

const machineRateLimit = rateLimit({
  limit: 20,
  windowSeconds: 60,
  keyPrefix: 'rl:machine-enroll',
  useIp: true,
});

const CreateSchema = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64)),
  scope: v.picklist(['user', 'project', 'installation']),
  projectId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
});

const positiveInt = (max: number) =>
  v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(max));

const EnrollSchema = v.object({
  code: v.pipe(v.string(), v.maxLength(128)),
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

runnersRoutes.get('/', requireAuth(), requireApproved(), async (c) =>
  c.json({ machines: await listMachines(c.env, getAuth(c).user.id) })
);

runnersRoutes.post('/', requireAuth(), requireApproved(), jsonValidator(CreateSchema), async (c) => {
  const { user } = getAuth(c);
  const body = c.req.valid('json');
  if (body.scope === 'project') {
    if (!body.projectId) throw errors.badRequest('projectId is required for a project machine');
    await requireProjectCapability(
      drizzle(c.env.DATABASE, { schema }),
      body.projectId,
      user.id,
      'secret:write'
    );
  }
  if (body.scope === 'installation' && user.role !== 'superadmin') {
    throw errors.forbidden('Only an installation admin can add a machine for everyone');
  }
  const created = await createMachineEnrollment(c.env, {
    userId: user.id,
    scope: body.scope,
    projectId: body.scope === 'project' ? (body.projectId ?? null) : null,
    name: body.name,
  });
  const apiUrl = `https://api.${c.env.BASE_DOMAIN}`;
  return c.json(
    {
      ...created,
      command: `curl -fsSL ${apiUrl}/api/runners/install.sh | sudo sh -s -- --code ${created.code}`,
    },
    201
  );
});

runnersRoutes.get('/install.sh', (c) => {
  const release = c.env.VM_AGENT_REQUIRED_VERSION?.trim() || null;
  return c.body(buildMachineInstallScript(`https://api.${c.env.BASE_DOMAIN}`, release), 200, {
    'Content-Type': 'text/x-shellscript; charset=utf-8',
    'Cache-Control': 'no-store',
  });
});

runnersRoutes.post('/enroll', machineRateLimit, jsonValidator(EnrollSchema), async (c) =>
  c.json(await enrollMachine(c.env, c.req.valid('json')), 201, { 'Cache-Control': 'no-store' })
);

runnersRoutes.post('/:nodeId/token', machineRateLimit, async (c) => {
  const header = c.req.header('Authorization') ?? '';
  const key = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!key) throw errors.unauthorized('Machine key is required');
  return c.json(await refreshMachineToken(c.env, c.req.param('nodeId'), key), 200, {
    'Cache-Control': 'no-store',
  });
});
