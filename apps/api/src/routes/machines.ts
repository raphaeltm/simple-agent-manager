/**
 * People's own machines in a compute pool.
 *
 * People (session auth): create a join code, list, rename and move machines. Removing one is
 * `DELETE /api/nodes/:id`.
 * Asking for an update of a tool also needs a second factor used for it.
 * Machines (no session): `/install.sh`, `/enroll` (join code), `/:nodeId/token` and
 * `/:nodeId/tool-updates/:id/*`, `/:nodeId/lock-setup` and `/:nodeId/lock` (machine key).
 * Auth is per route on purpose: a wildcard would put session auth in front of the machine routes.
 */
import { type MachinePool, UPDATABLE_MACHINE_TOOLS } from '@simple-agent-manager/shared';
import { drizzle } from 'drizzle-orm/d1';
import { Hono, type MiddlewareHandler } from 'hono';
import * as v from 'valibot';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { extractBearerToken } from '../lib/auth-helpers';
import { requireExactBrowserOrigin } from '../lib/browser-write-origin';
import { log, serializeError } from '../lib/logger';
import {
  getAuth,
  rejectAgentSignInSession,
  requireApproved,
  requireAuth,
} from '../middleware/auth';
import { errors } from '../middleware/error';
import { requireProjectCapability } from '../middleware/project-auth';
import { rateLimit } from '../middleware/rate-limit';
import { assertSecondFactorProved } from '../middleware/two-factor';
import { jsonValidator } from '../schemas';
import type { MachineLimitName } from '../services/admin-settings-machine-definitions';
import {
  createMachineEnrollment,
  enrollMachine,
  MACHINE_POOL_CAPABILITY,
  machineSetting,
  refreshMachineToken,
  requireMachine,
} from '../services/machine-enrollment';
import { buildMachineInstallScript } from '../services/machine-install-script';
import { keptFilesRules, KeptFilesSchema } from '../services/machine-kept-files';
import {
  answerLockSetup,
  finishLockSetup,
  LockAnswerSchema,
  LockReportSchema,
  LockSetupSchema,
  machineLockSetup,
  MachineSignatureSchema,
  recordMachineLock,
} from '../services/machine-lock';
import { listMachines, updateMachine } from '../services/machine-management';
import {
  finishToolUpdate,
  recordMachineTools,
  requestToolUpdate,
  takeToolUpdate,
  ToolUpdateResultSchema,
  waitingToolUpdate,
} from '../services/machine-tool-updates';
import { requestWaitUntil, scheduleSecurityAlert } from '../services/security-alerts';

export const machinesRoutes = new Hono<{ Bindings: Env }>();

const perMinute =
  (
    setting: MachineLimitName,
    keyPrefix: string,
    useIp: boolean
  ): MiddlewareHandler<{ Bindings: Env }> =>
  async (c, next) => {
    const limit = await machineSetting(c.env, setting);
    return rateLimit({ limit, windowSeconds: 60, keyPrefix, useIp })(c, next);
  };
const createRateLimit = perMinute('machines.joinAttemptsPerMinute', 'rl:machine-code', false);
const toolRateLimit = perMinute('machines.joinAttemptsPerMinute', 'rl:machine-tool', false);
// Per internet address: these callers have no session.
const enrollRateLimit = perMinute('machines.joinAttemptsPerMinute', 'rl:machine-enroll', true);
const tokenRateLimit = perMinute('machines.keyRequestsPerMinute', 'rl:machine-token', true);

const NameSchema = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64));
// A pool for the whole installation needs machine sharing first.
const PoolSchema = v.variant('scope', [
  v.object({ scope: v.literal('user') }),
  v.object({
    scope: v.literal('project'),
    projectId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  }),
]);
const CreateSchema = v.object({ name: NameSchema, pool: PoolSchema });
const UpdateSchema = v.pipe(
  v.object({ name: v.optional(NameSchema), pool: v.optional(PoolSchema) }),
  v.check((body) => Boolean(body.name || body.pool), 'Give a name or a pool to change')
);

/** Adding a machine to a pool, or moving one there, needs the same right. */
async function requireMayUsePool(env: Env, userId: string, pool: MachinePool | undefined) {
  if (pool?.scope !== 'project') return;
  const db = drizzle(env.DATABASE, { schema });
  await requireProjectCapability(db, pool.projectId, userId, MACHINE_POOL_CAPABILITY);
}

const positiveInt = (max: number) =>
  v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(max));

const ToolUpdateSchema = v.object({
  tool: v.picklist(UPDATABLE_MACHINE_TOOLS),
  signature: v.optional(MachineSignatureSchema),
});

const EnrollSchema = v.object({
  code: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  installId: v.pipe(v.string(), v.uuid()),
  facts: v.pipe(
    v.object({
      hostname: v.pipe(v.string(), v.maxLength(255)),
      os: v.picklist(['linux', 'darwin']),
      arch: v.picklist(['amd64', 'arm64']),
      vcpu: positiveInt(1024),
      memoryMb: positiveInt(16 * 1024 * 1024),
      diskGb: positiveInt(1024 * 1024),
    }),
    v.check(
      ({ os, arch }) => os !== 'darwin' || arch === 'arm64',
      'Only Macs with Apple silicon can be added'
    )
  ),
});

machinesRoutes.get('/', requireAuth(), requireApproved(), async (c) =>
  c.json(await listMachines(c.env, getAuth(c).user.id))
);

machinesRoutes.post(
  '/',
  requireAuth(),
  requireApproved(),
  // A machine keeps its own key, and gets every later chat of this person.
  rejectAgentSignInSession(),
  createRateLimit,
  jsonValidator(CreateSchema),
  async (c) => {
    const { user } = getAuth(c);
    const { name, pool } = c.req.valid('json');
    await requireMayUsePool(c.env, user.id, pool);
    const created = await createMachineEnrollment(c.env, { userId: user.id, name, pool });
    const script = `https://api.${c.env.BASE_DOMAIN}/api/machines/install.sh`;
    // The code is on no command line, which other users of that computer could read: echo is part of
    // the shell. It is made of letters, digits, "_" and "-".
    return c.json(
      {
        ...created,
        command: `{ echo SAM_JOIN_CODE=${created.code}; curl -fsSL ${script}; } | sudo sh`,
      },
      201,
      { 'Cache-Control': 'no-store' }
    );
  }
);

machinesRoutes.patch(
  '/:nodeId',
  requireAuth(),
  requireApproved(),
  jsonValidator(UpdateSchema),
  async (c) => {
    const { user } = getAuth(c);
    const change = c.req.valid('json');
    await requireMayUsePool(c.env, user.id, change.pool);
    await updateMachine(c.env, { userId: user.id, nodeId: c.req.param('nodeId'), ...change });
    return c.json({ success: true });
  }
);

/** Change software on a person's computer: only from the app, by the person, with a second factor. */
machinesRoutes.post(
  '/:nodeId/tool-updates',
  requireAuth(),
  requireApproved(),
  rejectAgentSignInSession(),
  async (c, next) => {
    requireExactBrowserOrigin(c, 'machine update');
    await next();
  },
  toolRateLimit,
  jsonValidator(ToolUpdateSchema),
  async (c) => {
    const { user, session } = getAuth(c);
    const { tool, signature } = c.req.valid('json');
    const nodeId = c.req.param('nodeId');
    if (!session.id) throw errors.unauthorized('Session not found');
    const maxAgeMs = (await machineSetting(c.env, 'machines.toolUpdateProofSeconds')) * 1000;
    const { provedAtMs } = assertSecondFactorProved(c, maxAgeMs);
    const update = await requestToolUpdate(c.env, {
      userId: user.id,
      nodeId,
      tool,
      proof: { sessionId: session.id, provedAtMs },
      signature,
    });
    scheduleSecurityAlert(c.env, requestWaitUntil(c), {
      kind: 'machine-tool-update',
      userId: user.id,
      nodeId,
      machine: update.machineName,
      tool,
    });
    return c.json({ id: update.id }, 202);
  }
);

/** The new passkey of a person who runs `machine lock` on their machine and typed its code in. */
machinesRoutes.post(
  '/:nodeId/lock-setup/answer',
  requireAuth(),
  requireApproved(),
  rejectAgentSignInSession(),
  async (c, next) => {
    requireExactBrowserOrigin(c, 'machine lock');
    await next();
  },
  toolRateLimit,
  jsonValidator(LockAnswerSchema),
  async (c) => {
    await answerLockSetup(c.env, {
      userId: getAuth(c).user.id,
      nodeId: c.req.param('nodeId'),
      answer: c.req.valid('json'),
    });
    return c.json({ success: true });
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

machinesRoutes.post('/:nodeId/token', tokenRateLimit, jsonValidator(KeptFilesSchema), async (c) => {
  const nodeId = c.req.param('nodeId');
  const key = extractBearerToken(c.req.header('Authorization'));
  const machine = await requireMachine(c.env, nodeId, key);
  const renewed = await refreshMachineToken(c.env, machine);
  // Without an answer about its files the machine keeps them all. It must get its token regardless.
  const kept = await keptFilesRules(c.env, nodeId, c.req.valid('json')).catch((err: unknown) => {
    log.error('machines.kept_files_rules_failed', { nodeId, ...serializeError(err) });
    return null;
  });
  const { tools, lock } = c.req.valid('json');
  // A machine says this each time. Without it, SAM's program there no longer knows a lock.
  await recordMachineLock(c.env, machine, lock ?? null).catch((err: unknown) => {
    log.error('machines.lock_not_recorded', { nodeId, ...serializeError(err) });
  });
  const toolUpdate = await recordMachineTools(c.env, machine, tools)
    .then(() => waitingToolUpdate(c.env, nodeId))
    .catch((err: unknown) => {
      log.error('machines.tool_updates_failed', { nodeId, ...serializeError(err) });
      return null;
    });
  return c.json({ ...renewed, kept, toolUpdate }, 200, { 'Cache-Control': 'no-store' });
});

machinesRoutes.post('/:nodeId/tool-updates/:id/start', tokenRateLimit, async (c) => {
  const nodeId = c.req.param('nodeId');
  await requireMachine(c.env, nodeId, extractBearerToken(c.req.header('Authorization')));
  await takeToolUpdate(c.env, nodeId, c.req.param('id'));
  return c.json({ success: true });
});

machinesRoutes.post(
  '/:nodeId/tool-updates/:id/finish',
  tokenRateLimit,
  jsonValidator(ToolUpdateResultSchema),
  async (c) => {
    const nodeId = c.req.param('nodeId');
    const key = extractBearerToken(c.req.header('Authorization'));
    const machine = await requireMachine(c.env, nodeId, key);
    const { tools, lock, ...result } = c.req.valid('json');
    await recordMachineTools(c.env, machine, tools);
    await recordMachineLock(c.env, machine, lock);
    await finishToolUpdate(c.env, nodeId, c.req.param('id'), result);
    return c.json({ success: true });
  }
);

machinesRoutes.post(
  '/:nodeId/lock-setup',
  tokenRateLimit,
  jsonValidator(LockSetupSchema),
  async (c) => {
    const nodeId = c.req.param('nodeId');
    await requireMachine(c.env, nodeId, extractBearerToken(c.req.header('Authorization')));
    const setup = await machineLockSetup(c.env, nodeId, c.req.valid('json'));
    return c.json(setup, 200, { 'Cache-Control': 'no-store' });
  }
);

machinesRoutes.post('/:nodeId/lock', tokenRateLimit, jsonValidator(LockReportSchema), async (c) => {
  const key = extractBearerToken(c.req.header('Authorization'));
  const machine = await requireMachine(c.env, c.req.param('nodeId'), key);
  await finishLockSetup(c.env, machine, c.req.valid('json').lock);
  return c.json({ success: true });
});
