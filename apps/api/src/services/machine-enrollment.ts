/**
 * Registered machines ("bring your own machine", prototype).
 *
 * A signed-in user creates a single-use join code for one pool. The machine trades the code for
 * its own identity: a `nodes` row (class `user-owned`), an outbound Cloudflare Tunnel, a node
 * callback token and a long-lived machine key. The key does one thing: fetch a fresh callback
 * token after the machine was off for longer than a callback token lives.
 *
 * Only SHA-256 hashes of the code and the key are stored.
 */
import {
  CLOUDFLARED_DOWNLOAD_BASE_URL,
  CLOUDFLARED_RELEASES,
  DEFAULT_CLOUDFLARED_VERSION,
} from '@simple-agent-manager/cloud-init';
import type { CapacityPoolScope } from '@simple-agent-manager/shared';
import { and, count, desc, eq, isNull, notInArray, or } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import { errors } from '../middleware/error';
import { reconcileDefaultPoolStatus } from './default-capacity-pool-summaries';
import { createDefaultPoolIfAbsent } from './default-capacity-pools-ensure';
import { signCurrentNodeCallbackToken } from './jwt';
import { ensureNodeTunnelForProvisioning } from './node-tunnel-provisioning';

export const DEFAULT_JOIN_CODE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_MACHINES_PER_USER = 5;
const JOIN_CODE_PREFIX = 'samreg_';
const MACHINE_KEY_PREFIX = 'sammk_';
const SECRET_BYTES = 20;
const MACHINE_LIST_LIMIT = 50;
const REMOVED_STATUSES = ['deleted', 'destroying', 'stopped'];
/** Shown where a cloud VM has a datacentre. */
const MACHINE_LOCATION = 'own-machine';

export interface MachineFacts {
  hostname: string;
  os: 'linux' | 'darwin';
  arch: 'amd64' | 'arm64';
  vcpu: number;
  memoryMb: number;
  diskGb: number;
}

export interface CreateEnrollmentInput {
  userId: string;
  scope: CapacityPoolScope;
  projectId: string | null;
  name: string;
}

export interface EnrolledMachine {
  nodeId: string;
  userId: string;
  name: string;
  runtimeIncarnationId: string;
  callbackToken: string;
  machineKey: string;
  controlPlaneUrl: string;
  agentRelease: string | null;
  tunnel: { hostname: string; port: number; connectorToken: string };
  /** Null on a system SAM has no pinned connector checksum for yet. */
  cloudflared: { version: string; url: string; sha256: string } | null;
}

function randomSecret(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(SECRET_BYTES));
  return prefix + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function createMachineEnrollment(
  env: Env,
  input: CreateEnrollmentInput
): Promise<{ id: string; code: string; expiresAt: string; poolId: string }> {
  const db = drizzle(env.DATABASE, { schema });
  const [owned] = await db
    .select({ value: count() })
    .from(schema.nodes)
    .where(
      and(
        eq(schema.nodes.userId, input.userId),
        eq(schema.nodes.nodeClass, 'user-owned'),
        notInArray(schema.nodes.status, REMOVED_STATUSES)
      )
    );
  if ((owned?.value ?? 0) >= DEFAULT_MAX_MACHINES_PER_USER) {
    throw errors.conflict(
      `You already have ${DEFAULT_MAX_MACHINES_PER_USER} machines. Remove one first.`
    );
  }

  const pool = await createDefaultPoolIfAbsent(db, {
    scope: input.scope,
    ownerUserId: input.scope === 'user' ? input.userId : null,
    ownerProjectId: input.scope === 'project' ? input.projectId : null,
    createdBy: input.userId,
  });
  if (pool.configurationState === 'migration-pending') {
    await reconcileDefaultPoolStatus(db, pool.id);
  }

  const id = ulid();
  const code = randomSecret(JOIN_CODE_PREFIX);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + DEFAULT_JOIN_CODE_TTL_MS).toISOString();
  await db.insert(schema.machineEnrollments).values({
    id,
    userId: input.userId,
    name: input.name,
    poolId: pool.id,
    poolScope: input.scope,
    poolProjectId: input.scope === 'project' ? input.projectId : null,
    codeHash: await sha256Hex(code),
    expiresAt,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  });
  return { id, code, expiresAt, poolId: pool.id };
}

export async function listMachines(env: Env, userId: string) {
  const db = drizzle(env.DATABASE, { schema });
  return db
    .select({
      id: schema.machineEnrollments.id,
      name: schema.machineEnrollments.name,
      poolScope: schema.machineEnrollments.poolScope,
      projectId: schema.machineEnrollments.poolProjectId,
      expiresAt: schema.machineEnrollments.expiresAt,
      usedAt: schema.machineEnrollments.usedAt,
      nodeId: schema.machineEnrollments.nodeId,
      status: schema.nodes.status,
      healthStatus: schema.nodes.healthStatus,
      lastHeartbeatAt: schema.nodes.lastHeartbeatAt,
      agentReadyAt: schema.nodes.agentReadyAt,
      agentVersion: schema.nodes.agentVersion,
      factsJson: schema.machineEnrollments.factsJson,
    })
    .from(schema.machineEnrollments)
    .leftJoin(schema.nodes, eq(schema.nodes.id, schema.machineEnrollments.nodeId))
    .where(
      and(
        eq(schema.machineEnrollments.userId, userId),
        or(
          isNull(schema.nodes.id),
          notInArray(schema.nodes.status, ['deleted'])
        )
      )
    )
    .orderBy(desc(schema.machineEnrollments.createdAt))
    .limit(MACHINE_LIST_LIMIT);
}

/** Trade a join code for a machine identity. The same install may retry until the code expires. */
export async function enrollMachine(
  env: Env,
  input: { code: string; installId: string; facts: MachineFacts }
): Promise<EnrolledMachine> {
  const db = drizzle(env.DATABASE, { schema });
  const now = new Date().toISOString();
  const machineKey = randomSecret(MACHINE_KEY_PREFIX);
  const codeHash = await sha256Hex(input.code);
  const enrollments = schema.machineEnrollments;

  // One conditional write claims the code: a second machine with the same code matches no row.
  const claimed = await env.DATABASE.prepare(
    `UPDATE poc_machine_enrollments
        SET install_id = ?, used_at = COALESCE(used_at, ?), node_id = COALESCE(node_id, ?),
            machine_key_hash = ?, facts_json = ?, updated_at = ?
      WHERE code_hash = ? AND expires_at > ? AND (install_id IS NULL OR install_id = ?)`
  )
    .bind(
      input.installId,
      now,
      ulid(),
      await sha256Hex(machineKey),
      JSON.stringify(input.facts),
      now,
      codeHash,
      now,
      input.installId
    )
    .run();
  if ((claimed.meta?.changes ?? 0) !== 1) {
    throw errors.unauthorized('This join code is invalid, expired or already used');
  }
  const [enrollment] = await db
    .select()
    .from(enrollments)
    .where(eq(enrollments.codeHash, codeHash))
    .limit(1);
  if (!enrollment?.nodeId) throw errors.internal('Machine enrollment was not recorded');

  const [pool] = await db
    .select({ revision: schema.capacityPools.revision })
    .from(schema.capacityPools)
    .where(eq(schema.capacityPools.id, enrollment.poolId))
    .limit(1);
  if (!pool) throw errors.conflict('The pool this code was made for no longer exists');

  await db
    .insert(schema.nodes)
    .values({
      id: enrollment.nodeId,
      userId: enrollment.userId,
      name: enrollment.name,
      status: 'creating',
      healthStatus: 'stale',
      vmSize: 'medium',
      vmLocation: MACHINE_LOCATION,
      nodeClass: 'user-owned',
      nodeRole: 'workspace',
      runtime: 'vm',
      transport: 'cloudflare-tunnel',
      credentialSource: 'self-hosted',
      runtimeIncarnationId: crypto.randomUUID(),
      workloadRole: 'workspace',
      capacityPoolId: enrollment.poolId,
      capacityPoolScope: enrollment.poolScope,
      capacityPoolRevision: pool.revision,
      capacityPoolProjectId: enrollment.poolProjectId,
      observedProviderInstanceVcpuCount: input.facts.vcpu,
      observedProviderInstanceMemoryMb: input.facts.memoryMb,
      observedProviderInstanceDiskGb: input.facts.diskGb,
      observedHardwareSource: 'observed',
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();

  const [node] = await db
    .select({ incarnation: schema.nodes.runtimeIncarnationId })
    .from(schema.nodes)
    .where(and(eq(schema.nodes.id, enrollment.nodeId), eq(schema.nodes.nodeClass, 'user-owned')))
    .limit(1);
  if (!node?.incarnation) throw errors.internal('Machine node was not recorded');

  const tunnel = await ensureNodeTunnelForProvisioning(env, {
    nodeId: enrollment.nodeId,
    userId: enrollment.userId,
    runtimeIncarnationId: node.incarnation,
  });
  log.info('machine_enrollment.enrolled', {
    nodeId: enrollment.nodeId,
    poolScope: enrollment.poolScope,
    os: input.facts.os,
    arch: input.facts.arch,
  });
  return {
    nodeId: enrollment.nodeId,
    userId: enrollment.userId,
    name: enrollment.name,
    runtimeIncarnationId: node.incarnation,
    callbackToken: await signCurrentNodeCallbackToken(enrollment.nodeId, env),
    machineKey,
    controlPlaneUrl: `https://api.${env.BASE_DOMAIN}`,
    agentRelease: env.VM_AGENT_REQUIRED_VERSION?.trim() || null,
    tunnel: {
      hostname: tunnel.hostname,
      port: Number(tunnel.tunnelPort),
      connectorToken: tunnel.connectorToken,
    },
    cloudflared: cloudflaredDownload(input.facts),
  };
}

function cloudflaredDownload(facts: MachineFacts): EnrolledMachine['cloudflared'] {
  if (facts.os !== 'linux') return null;
  const version = DEFAULT_CLOUDFLARED_VERSION;
  const release = CLOUDFLARED_RELEASES[version];
  if (!release) return null;
  return {
    version,
    url: `${CLOUDFLARED_DOWNLOAD_BASE_URL}/${version}/cloudflared-linux-${facts.arch}`,
    sha256: release[facts.arch],
  };
}

/** A fresh callback token for a machine that was offline longer than a callback token lives. */
export async function refreshMachineToken(
  env: Env,
  nodeId: string,
  machineKey: string
): Promise<{ callbackToken: string; agentRelease: string | null }> {
  const db = drizzle(env.DATABASE, { schema });
  const [match] = await db
    .select({ nodeId: schema.nodes.id })
    .from(schema.machineEnrollments)
    .innerJoin(schema.nodes, eq(schema.nodes.id, schema.machineEnrollments.nodeId))
    .where(
      and(
        eq(schema.machineEnrollments.nodeId, nodeId),
        eq(schema.machineEnrollments.machineKeyHash, await sha256Hex(machineKey)),
        eq(schema.nodes.nodeClass, 'user-owned'),
        eq(schema.nodes.userId, schema.machineEnrollments.userId),
        notInArray(schema.nodes.status, REMOVED_STATUSES),
        isNull(schema.nodes.runtimeTerminationConfirmedAt)
      )
    )
    .limit(1);
  if (!match) throw errors.unauthorized('This machine is no longer registered');
  return {
    callbackToken: await signCurrentNodeCallbackToken(nodeId, env),
    agentRelease: env.VM_AGENT_REQUIRED_VERSION?.trim() || null,
  };
}
