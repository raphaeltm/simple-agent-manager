/** What people do with the machines they added: see them, rename them, move them to another pool. */
import type {
  Machine,
  MachinePool,
  MachinesResponse,
  UpdateMachineRequest,
} from '@simple-agent-manager/shared';
import { deriveNodeHealth } from '@simple-agent-manager/worker-core';
import { and, asc, desc, eq, gt, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { errors } from '../middleware/error';
import { projectMemberRolesWithCapability } from '../middleware/project-auth';
import { resolveAdminSetting } from './admin-settings-resolution';
import { machinePoolScope, pruneEmptyMachinePoolStatement } from './capacity-pool-machines';
import { liveMachineSql } from './capacity-pool-precedence';
import { createDefaultPoolIfAbsent } from './default-capacity-pools-ensure';
import { MACHINE_POOL_CAPABILITY, machineSetting, readStoredFacts } from './machine-enrollment';
import { openLockSetup, readMachineLock } from './machine-lock';
import { lastToolUpdates, readMachineTools, toolUpdateTerms } from './machine-tool-updates';

/** This user's machines, the join codes still waiting for one, and what they may add. */
export async function listMachines(env: Env, userId: string): Promise<MachinesResponse> {
  const [machines, poolProjects, registrationEnabled, maxMachines, toolUpdates] = await Promise.all(
    [
      readMachines(env, userId),
      readPoolProjects(env, userId),
      resolveAdminSetting(env, 'machines.registrationEnabled'),
      machineSetting(env, 'machines.maxPerUser'),
      toolUpdateTerms(env, userId),
    ]
  );
  return {
    machines: toolUpdates.enabled ? machines : machines.map(withoutToolUpdates),
    toolUpdates,
    poolProjects,
    registrationEnabled: registrationEnabled === true,
    maxMachines,
  };
}

const withoutToolUpdates = (machine: Machine): Machine => ({
  ...machine,
  tools: machine.tools?.map((tool) => ({ ...tool, canUpdate: false })) ?? null,
  lock: null,
  lockSetupHash: null,
});

async function readMachines(env: Env, userId: string): Promise<Machine[]> {
  const { machineEnrollments: enrollments, nodes, projectMembers: members, projects } = schema;
  const poolProjectId = sql<
    string | null
  >`CASE WHEN ${nodes.id} IS NULL THEN ${enrollments.poolProjectId} ELSE ${nodes.capacityPoolProjectId} END`;
  const machineRows = drizzle(env.DATABASE, { schema })
    .select({
      id: enrollments.id,
      name: sql<string>`COALESCE(${nodes.name}, ${enrollments.name})`,
      nodeId: nodes.id,
      poolScope: sql<
        string | null
      >`CASE WHEN ${nodes.id} IS NULL THEN ${enrollments.poolScope} ELSE ${nodes.capacityPoolScope} END`,
      // Null when the project is gone or the person is no longer in it: the machine then takes no chats.
      projectId: projects.id,
      projectName: projects.name,
      codeExpiresAt: enrollments.expiresAt,
      status: nodes.status,
      healthStatus: nodes.healthStatus,
      lastHeartbeatAt: nodes.lastHeartbeatAt,
      createdAt: nodes.createdAt,
      heartbeatStaleAfterSeconds: nodes.heartbeatStaleAfterSeconds,
      agentVersion: nodes.agentVersion,
      facts: enrollments.factsJson,
      tools: enrollments.toolsJson,
      lock: enrollments.lockJson,
      lockSetup: enrollments.lockSetupJson,
    })
    .from(enrollments)
    .leftJoin(nodes, and(eq(nodes.id, enrollments.nodeId), eq(nodes.userId, enrollments.userId)))
    .leftJoin(
      members,
      and(
        eq(members.projectId, poolProjectId),
        eq(members.userId, enrollments.userId),
        eq(members.status, 'active')
      )
    )
    .leftJoin(projects, eq(projects.id, members.projectId))
    .where(
      and(
        eq(enrollments.userId, userId),
        or(isNotNull(nodes.id), gt(enrollments.expiresAt, new Date().toISOString()))
      )
    )
    .orderBy(desc(enrollments.createdAt));
  const [rows, toolUpdates] = await Promise.all([machineRows, lastToolUpdates(env, userId)]);
  const now = Date.now();
  return rows.map(
    ({
      facts,
      tools,
      lock,
      lockSetup,
      codeExpiresAt,
      createdAt,
      heartbeatStaleAfterSeconds,
      ...row
    }) => {
      // What the machine said it is when it joined. An unreadable value must not hide the machine.
      const system = readStoredFacts(facts);
      return {
        ...row,
        // Derived like the Nodes page does: silence changes nothing in the stored value.
        healthStatus:
          row.status && createdAt && heartbeatStaleAfterSeconds
            ? deriveNodeHealth(
                {
                  status: row.status,
                  healthStatus: row.healthStatus ?? 'stale',
                  lastHeartbeatAt: row.lastHeartbeatAt,
                  createdAt,
                  heartbeatStaleAfterSeconds,
                },
                now
              )
            : null,
        codeExpiresAt: row.nodeId ? null : codeExpiresAt,
        os: system?.os ?? null,
        arch: system?.arch ?? null,
        tools: readMachineTools(tools),
        lock: readMachineLock(lock),
        lockSetupHash: openLockSetup(lockSetup),
        toolUpdate: (row.nodeId && toolUpdates.get(row.nodeId)) || null,
      };
    }
  );
}

async function readPoolProjects(env: Env, userId: string) {
  const { projectMembers: members, projects } = schema;
  return drizzle(env.DATABASE, { schema })
    .select({ id: projects.id, name: projects.name })
    .from(members)
    .innerJoin(projects, eq(projects.id, members.projectId))
    .where(
      and(
        eq(members.userId, userId),
        eq(members.status, 'active'),
        inArray(members.role, projectMemberRolesWithCapability(MACHINE_POOL_CAPABILITY))
      )
    )
    .orderBy(asc(projects.name));
}

/**
 * Rename a machine, move it to another pool, or both. The caller has checked that the person may
 * use the new pool. Chats that are open on the machine keep running: their place is already given,
 * and only new ones look at the pool.
 */
export async function updateMachine(
  env: Env,
  input: { userId: string; nodeId: string } & UpdateMachineRequest
): Promise<void> {
  const machine = await env.DATABASE.prepare(
    `SELECT n.capacity_pool_id AS poolId FROM nodes n
      WHERE n.id = ? AND n.user_id = ? AND ${liveMachineSql('n')}`
  )
    .bind(input.nodeId, input.userId)
    .first<{ poolId: string | null }>();
  if (!machine) throw errors.notFound('Machine');
  if (input.pool) await moveMachine(env, input, input.pool, machine.poolId);
  if (input.name === undefined) return;
  const renamed = await env.DATABASE.prepare(
    `UPDATE nodes AS n SET name = ?, updated_at = ?
      WHERE n.id = ? AND n.user_id = ? AND ${liveMachineSql('n')}`
  )
    .bind(input.name, new Date().toISOString(), input.nodeId, input.userId)
    .run();
  if (!renamed.meta.changes) throw errors.notFound('Machine');
}

async function moveMachine(
  env: Env,
  input: { userId: string; nodeId: string },
  pool: MachinePool,
  from: string | null
): Promise<void> {
  const target = await createDefaultPoolIfAbsent(drizzle(env.DATABASE, { schema }), {
    ...machinePoolScope({
      userId: input.userId,
      poolScope: pool.scope,
      poolProjectId: pool.scope === 'project' ? pool.projectId : null,
    }),
    createdBy: input.userId,
  });
  if (target.id === from) return;
  // One transaction: a pool that lost its last machine must not stay behind, because an empty
  // pool still outranks the ones below it. The same goes for the new pool when nothing moved.
  const [moved] = await env.DATABASE.batch([
    env.DATABASE.prepare(
      `UPDATE nodes AS n
          SET (capacity_pool_id, capacity_pool_scope, capacity_pool_revision, capacity_pool_project_id) =
                (SELECT p.id, p.scope, p.revision, p.owner_project_id FROM capacity_pools p WHERE p.id = ?1),
              updated_at = ?2
        WHERE n.id = ?3 AND n.user_id = ?4 AND ${liveMachineSql('n')} AND n.capacity_pool_id IS ?5
          AND EXISTS (SELECT 1 FROM capacity_pools p WHERE p.id = ?1)`
    ).bind(target.id, new Date().toISOString(), input.nodeId, input.userId, from),
    pruneEmptyMachinePoolStatement(env, target.id),
    ...(from ? [pruneEmptyMachinePoolStatement(env, from)] : []),
  ]);
  if (!moved?.meta.changes) {
    throw errors.conflict('The machine or its compute pool changed in the meantime. Try again.');
  }
}
