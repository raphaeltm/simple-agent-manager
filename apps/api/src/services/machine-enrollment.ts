/**
 * A person's own machine joining a compute pool.
 *
 * A signed-in user creates a single-use join code. The machine trades the code for its own
 * identity: a `nodes` row (class `user-owned`), an outbound Cloudflare Tunnel, a node callback
 * token and a lasting machine key. The key does one thing: fetch a fresh callback token, because a
 * machine can be off for longer than a callback token lives. Only SHA-256 hashes of the code and
 * the key are stored. Deleting the node deletes this record, which ends both.
 *
 * The node's pool columns are its only pool membership, so a machine is in one pool at a time.
 */
import {
  CLOUDFLARED_DOWNLOAD_BASE_URL,
  CLOUDFLARED_RELEASES,
  DEFAULT_CLOUDFLARED_VERSION,
} from '@simple-agent-manager/cloud-init';
import { DEFAULT_VM_SIZE } from '@simple-agent-manager/shared';
import { and, desc, eq, gt, isNotNull, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import * as v from 'valibot';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import { errors } from '../middleware/error';
import { type ProjectCapability, requireProjectCapability } from '../middleware/project-auth';
import type { MachineLimitName } from './admin-settings-machine-definitions';
import { resolveAdminSetting } from './admin-settings-resolution';
import {
  MACHINE_LOCATION,
  type MachinePoolOwner,
  machinePoolScope,
  pruneEmptyMachinePool,
} from './capacity-pool-machines';
import { liveMachineSql } from './capacity-pool-precedence';
import { createDefaultPoolIfAbsent } from './default-capacity-pools-ensure';
import { signCurrentNodeCallbackToken } from './jwt';
import { ensureNodeTunnelForProvisioning } from './node-tunnel-provisioning';
import { assertUserAllowedBySignupApproval, isSignupApprovalRequired } from './signup-approval';

const JOIN_CODE_PREFIX = 'samreg_';
const MACHINE_KEY_PREFIX = 'sammk_';
const SECRET_BYTES = 32;
/** Project owners and admins only: a project pool decides where that project's work may run. */
export const MACHINE_POOL_CAPABILITY: ProjectCapability = 'secret:write';
const CODE_REFUSED = 'This join code is invalid, expired or already used';

export interface MachineFacts {
  hostname: string;
  os: 'linux';
  arch: 'amd64' | 'arm64';
  vcpu: number;
  memoryMb: number;
  diskGb: number;
}

export interface EnrolledMachine {
  nodeId: string;
  userId: string;
  name: string;
  runtimeIncarnationId: string;
  callbackToken: string;
  machineKey: string;
  controlPlaneUrl: string;
  tunnel: { hostname: string; port: number; connectorToken: string };
  cloudflared: { version: string; url: string; sha256: string };
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomSecret(prefix: string): string {
  return prefix + toHex(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
}

async function sha256Hex(value: string): Promise<string> {
  return toHex(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
  );
}

async function requireRegistrationEnabled(env: Env): Promise<void> {
  if ((await resolveAdminSetting(env, 'machines.registrationEnabled')) !== true) {
    throw errors.forbidden('Adding machines is turned off on this SAM installation');
  }
}

export async function machineSetting(env: Env, name: MachineLimitName): Promise<number> {
  return Number(await resolveAdminSetting(env, name));
}

function limitReached(limit: number) {
  return errors.conflict(
    `You already have ${limit} machine${limit === 1 ? '' : 's'}, the most this SAM installation allows. Remove one first.`
  );
}

async function countMachines(env: Env, userId: string): Promise<number> {
  const row = await env.DATABASE.prepare(
    `SELECT COUNT(*) AS value FROM nodes n WHERE n.user_id = ? AND ${liveMachineSql('n')}`
  )
    .bind(userId)
    .first<{ value: number }>();
  return row?.value ?? 0;
}

/** Create a single-use join code. The caller has checked that `input.userId` may use the pool. */
export async function createMachineEnrollment(
  env: Env,
  input: { userId: string; name: string; pool: MachinePoolOwner }
): Promise<{ id: string; code: string; expiresAt: string }> {
  await requireRegistrationEnabled(env);
  const [limit, minutes, owned] = await Promise.all([
    machineSetting(env, 'machines.maxPerUser'),
    machineSetting(env, 'machines.joinCodeMinutes'),
    countMachines(env, input.userId),
  ]);
  // An early answer for the person. The write that adds the machine enforces the limit.
  if (owned >= limit) throw limitReached(limit);

  const id = ulid();
  const code = randomSecret(JOIN_CODE_PREFIX);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + minutes * 60_000).toISOString();
  const project = input.pool.scope === 'project' ? input.pool.projectId : null;
  await env.DATABASE.batch([
    // An unused code is worthless once it expires; the next one takes its place.
    env.DATABASE.prepare(
      `DELETE FROM machine_enrollments WHERE user_id = ? AND node_id IS NULL AND expires_at <= ?`
    ).bind(input.userId, createdAt),
    env.DATABASE.prepare(
      `INSERT INTO machine_enrollments
         (id, user_id, name, pool_scope, pool_project_id, code_hash, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id,
      input.userId,
      input.name,
      input.pool.scope,
      project,
      await sha256Hex(code),
      expiresAt,
      createdAt,
      createdAt
    ),
  ]);
  return { id, code, expiresAt };
}

/** This user's machines, and the join codes still waiting for one. */
export async function listMachines(env: Env, userId: string) {
  const { machineEnrollments: enrollments, nodes } = schema;
  const rows = await drizzle(env.DATABASE, { schema })
    .select({
      id: enrollments.id,
      name: sql<string>`COALESCE(${nodes.name}, ${enrollments.name})`,
      nodeId: nodes.id,
      poolScope: sql<
        string | null
      >`CASE WHEN ${nodes.id} IS NULL THEN ${enrollments.poolScope} ELSE ${nodes.capacityPoolScope} END`,
      projectId: sql<
        string | null
      >`CASE WHEN ${nodes.id} IS NULL THEN ${enrollments.poolProjectId} ELSE ${nodes.capacityPoolProjectId} END`,
      codeExpiresAt: enrollments.expiresAt,
      status: nodes.status,
      healthStatus: nodes.healthStatus,
      lastHeartbeatAt: nodes.lastHeartbeatAt,
      agentVersion: nodes.agentVersion,
      facts: enrollments.factsJson,
    })
    .from(enrollments)
    .leftJoin(nodes, and(eq(nodes.id, enrollments.nodeId), eq(nodes.userId, enrollments.userId)))
    .where(
      and(
        eq(enrollments.userId, userId),
        or(isNotNull(nodes.id), gt(enrollments.expiresAt, new Date().toISOString()))
      )
    )
    .orderBy(desc(enrollments.createdAt));
  return rows.map(({ facts, codeExpiresAt, ...row }) => ({
    ...row,
    codeExpiresAt: row.nodeId ? null : codeExpiresAt,
    ...machineSystem(facts),
  }));
}

/** What the machine said it is when it joined. An unreadable value must not hide the machine. */
function machineSystem(factsJson: string | null): { os: string | null; arch: string | null } {
  const facts = readStoredFacts(factsJson);
  return { os: facts?.os ?? null, arch: facts?.arch ?? null };
}

const StoredFactsSchema = v.object({ os: v.string(), arch: v.string() });

function readStoredFacts(factsJson: string | null) {
  if (!factsJson) return null;
  try {
    const parsed = v.safeParse(StoredFactsSchema, JSON.parse(factsJson));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}

/** Trade a join code for a machine identity. The same install may retry until the code expires. */
export async function enrollMachine(
  env: Env,
  input: { code: string; installId: string; facts: MachineFacts }
): Promise<EnrolledMachine> {
  await requireRegistrationEnabled(env);
  const codeHash = await sha256Hex(input.code);
  const machineKey = randomSecret(MACHINE_KEY_PREFIX);
  const machine = await claimMachine(env, codeHash, machineKey, input);
  const tunnel = await ensureNodeTunnelForProvisioning(env, {
    nodeId: machine.id,
    userId: machine.userId,
    runtimeIncarnationId: machine.runtimeIncarnationId,
  });
  log.info('machine_enrollment.enrolled', {
    nodeId: machine.id,
    poolScope: machine.poolScope,
    os: input.facts.os,
    arch: input.facts.arch,
  });
  return {
    nodeId: machine.id,
    userId: machine.userId,
    name: machine.name,
    runtimeIncarnationId: machine.runtimeIncarnationId,
    callbackToken: await signCurrentNodeCallbackToken(machine.id, env),
    machineKey,
    controlPlaneUrl: `https://api.${env.BASE_DOMAIN}`,
    tunnel: {
      hostname: tunnel.hostname,
      port: Number(tunnel.tunnelPort),
      connectorToken: tunnel.connectorToken,
    },
    cloudflared: cloudflaredDownload(env, input.facts.arch),
  };
}

interface ClaimedMachine {
  id: string;
  userId: string;
  name: string;
  runtimeIncarnationId: string;
  poolScope: string;
}

/** Time passes between making a code and using it: the person may have lost access since. */
async function requireMayStillAdd(
  env: Env,
  db: ReturnType<typeof drizzle<typeof schema>>,
  offer: typeof schema.machineEnrollments.$inferSelect
): Promise<void> {
  const [user] = await db
    .select({ role: schema.users.role, status: schema.users.status })
    .from(schema.users)
    .where(eq(schema.users.id, offer.userId))
    .limit(1);
  if (!user) throw errors.unauthorized(CODE_REFUSED);
  assertUserAllowedBySignupApproval(await isSignupApprovalRequired(env), user);
  if (offer.poolProjectId) {
    await requireProjectCapability(db, offer.poolProjectId, offer.userId, MACHINE_POOL_CAPABILITY);
  }
}

/**
 * Turn a valid code into the machine's node, or find the node this install already got for it.
 * Both writes are one D1 transaction and carry every condition themselves: two machines racing
 * with one code, or two codes racing for a person's last place, leave exactly one machine.
 */
async function claimMachine(
  env: Env,
  codeHash: string,
  machineKey: string,
  input: { installId: string; facts: MachineFacts }
): Promise<ClaimedMachine> {
  const db = drizzle(env.DATABASE, { schema });
  const enrollments = schema.machineEnrollments;
  const now = new Date().toISOString();
  const [offer] = await db
    .select()
    .from(enrollments)
    .where(and(eq(enrollments.codeHash, codeHash), gt(enrollments.expiresAt, now)))
    .limit(1);
  const usedElsewhere = offer?.nodeId && offer.installId !== input.installId;
  const projectGone = offer?.poolScope === 'project' && !offer.poolProjectId;
  if (!offer || usedElsewhere || projectGone) {
    throw errors.unauthorized(CODE_REFUSED);
  }
  await requireMayStillAdd(env, db, offer);
  const pool = await createDefaultPoolIfAbsent(db, {
    ...machinePoolScope(offer),
    createdBy: offer.userId,
  });
  const limit = await machineSetting(env, 'machines.maxPerUser');
  const nodeId = ulid();
  await env.DATABASE.batch([
    env.DATABASE.prepare(
      `INSERT INTO nodes (
         id, user_id, name, status, health_status, vm_size, vm_location, node_class, node_role,
         workload_role, runtime, transport, credential_source, runtime_incarnation_id,
         capacity_pool_id, capacity_pool_scope, capacity_pool_revision, capacity_pool_project_id,
         observed_provider_instance_vcpu_count, observed_provider_instance_memory_mb,
         observed_provider_instance_disk_gb, observed_hardware_source, created_at, updated_at)
       SELECT ?, e.user_id, e.name, 'creating', 'stale', ?, ?, 'user-owned', 'workspace',
              'workspace', 'vm', 'cloudflare-tunnel', 'self-hosted', ?,
              p.id, p.scope, p.revision, p.owner_project_id, ?, ?, ?, 'observed', ?, ?
         FROM machine_enrollments e
         JOIN capacity_pools p ON p.id = ? AND p.scope = e.pool_scope
        WHERE e.code_hash = ? AND e.expires_at > ? AND e.node_id IS NULL
          AND (SELECT COUNT(*) FROM nodes n
                WHERE n.user_id = e.user_id AND ${liveMachineSql('n')}) < ?`
    ).bind(
      nodeId,
      DEFAULT_VM_SIZE,
      MACHINE_LOCATION,
      crypto.randomUUID(),
      input.facts.vcpu,
      input.facts.memoryMb,
      input.facts.diskGb,
      now,
      now,
      pool.id,
      codeHash,
      now,
      limit
    ),
    env.DATABASE.prepare(
      `UPDATE machine_enrollments
          SET node_id = COALESCE(node_id, ?1), install_id = ?2, machine_key_hash = ?3,
              facts_json = ?4, updated_at = ?5
        WHERE code_hash = ?6 AND expires_at > ?5
          AND ((node_id IS NULL AND EXISTS (SELECT 1 FROM nodes WHERE id = ?1))
            OR (node_id IS NOT NULL AND install_id = ?2))`
    ).bind(
      nodeId,
      input.installId,
      await sha256Hex(machineKey),
      JSON.stringify(input.facts),
      now,
      codeHash
    ),
  ]);

  const [claimed] = await db
    .select({
      id: schema.nodes.id,
      userId: schema.nodes.userId,
      name: schema.nodes.name,
      runtimeIncarnationId: schema.nodes.runtimeIncarnationId,
      nodeId: enrollments.nodeId,
      installId: enrollments.installId,
    })
    .from(enrollments)
    .leftJoin(schema.nodes, eq(schema.nodes.id, enrollments.nodeId))
    .where(eq(enrollments.codeHash, codeHash))
    .limit(1);
  if (claimed && !claimed.nodeId) {
    await pruneEmptyMachinePool(env, pool.id);
    if ((await countMachines(env, offer.userId)) >= limit) throw limitReached(limit);
    throw errors.conflict('The compute pool changed while this machine joined. Try again.');
  }
  if (!claimed?.id || claimed.installId !== input.installId) {
    await pruneEmptyMachinePool(env, pool.id);
    throw errors.unauthorized(CODE_REFUSED);
  }
  if (!claimed.userId || !claimed.name || !claimed.runtimeIncarnationId) {
    throw errors.internal('The machine was not recorded completely');
  }
  return {
    id: claimed.id,
    userId: claimed.userId,
    name: claimed.name,
    runtimeIncarnationId: claimed.runtimeIncarnationId,
    poolScope: offer.poolScope,
  };
}

export function cloudflaredDownload(env: Env, arch: MachineFacts['arch']): EnrolledMachine['cloudflared'] {
  const version = env.CLOUDFLARED_VERSION?.trim() || DEFAULT_CLOUDFLARED_VERSION;
  const release = CLOUDFLARED_RELEASES[version];
  if (!release) throw errors.internal('No tunnel connector is pinned');
  return {
    version,
    url: `${CLOUDFLARED_DOWNLOAD_BASE_URL}/${version}/cloudflared-linux-${arch}`,
    sha256: release[arch],
  };
}

/** A fresh callback token for a machine that was offline longer than a callback token lives. */
export async function refreshMachineToken(
  env: Env,
  nodeId: string,
  machineKey: string
): Promise<{
  callbackToken: string;
  agentRelease: string | null;
  cloudflared: EnrolledMachine['cloudflared'] | null;
}> {
  const { machineEnrollments: enrollments, nodes } = schema;
  const [match] = await drizzle(env.DATABASE, { schema })
    .select({ nodeId: nodes.id, facts: enrollments.factsJson })
    .from(enrollments)
    .innerJoin(nodes, and(eq(nodes.id, enrollments.nodeId), eq(nodes.userId, enrollments.userId)))
    .innerJoin(schema.users, eq(schema.users.id, nodes.userId))
    .where(
      and(
        ne(schema.users.status, 'suspended'),
        eq(enrollments.nodeId, nodeId),
        eq(enrollments.machineKeyHash, await sha256Hex(machineKey)),
        eq(nodes.nodeClass, 'user-owned'),
        notInArray(nodes.status, ['deleted', 'destroying', 'stopped']),
        isNull(nodes.runtimeTerminationConfirmedAt)
      )
    )
    .limit(1);
  if (!match) throw errors.unauthorized('This machine is no longer registered');
  const arch = readStoredFacts(match.facts)?.arch;
  return {
    callbackToken: await signCurrentNodeCallbackToken(nodeId, env),
    agentRelease: env.VM_AGENT_REQUIRED_VERSION?.trim() || null,
    // The machine follows this installation's pinned tunnel connector, as rented machines do.
    cloudflared: arch === 'amd64' || arch === 'arm64' ? cloudflaredDownload(env, arch) : null,
  };
}
