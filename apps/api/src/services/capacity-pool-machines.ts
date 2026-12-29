/**
 * People's own machines (`nodes.node_class = 'user-owned'`) as compute pool members.
 *
 * Membership is the capacity-pool columns on the machine's own `nodes` row, so a machine is in at
 * most one pool by construction. There is no candidate or source row for it.
 */
import { effectiveDefaultCapacityPoolScopeChain } from '@simple-agent-manager/scheduler-core';
import type { RequiredOs } from '@simple-agent-manager/shared';
import { and, count, eq, notInArray, sql } from 'drizzle-orm';
import { type drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { errors } from '../middleware/error';
import { REMOVED_MACHINE_STATUSES } from './capacity-pool-precedence';
import { findServingDefaultPool } from './default-capacity-pool-summaries';
import { requiredOsConditionSql } from './required-os';

/** Where a person's own machine is, as far as placement is concerned: no cloud location matches. */
export const MACHINE_LOCATION = 'own-machine';

type Db = ReturnType<typeof drizzle<typeof schema>>;

/** The pool identity behind a stored enrollment row. */
export function machinePoolScope(row: {
  userId: string;
  poolScope: string;
  poolProjectId: string | null;
}) {
  if (row.poolScope === 'user') {
    return { scope: 'user' as const, ownerUserId: row.userId, ownerProjectId: null };
  }
  if (row.poolScope !== 'project' || !row.poolProjectId) {
    throw errors.internal('Machine enrollment names no pool');
  }
  return { scope: 'project' as const, ownerUserId: null, ownerProjectId: row.poolProjectId };
}

/**
 * Drop a pool that existed only for machines and has none left. An empty default pool outranks the
 * ones below it, so keeping it would leave everyone it covers with nowhere to run. A pool
 * that ever had a cloud account keeps its source and candidate rows and is never touched here.
 */
export async function pruneEmptyMachinePool(
  env: Pick<Env, 'DATABASE'>,
  poolId: string | null
): Promise<void> {
  if (poolId) await pruneEmptyMachinePoolStatement(env, poolId).run();
}

/** The same as one statement, for a write that takes a machine out of the pool. */
export function pruneEmptyMachinePoolStatement(
  env: Pick<Env, 'DATABASE'>,
  poolId: string
): D1PreparedStatement {
  return env.DATABASE.prepare(
    `DELETE FROM capacity_pools AS p
      WHERE p.id = ? AND p.scope IN ('user', 'project')
        AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.capacity_pool_id = p.id)
        AND NOT EXISTS (SELECT 1 FROM capacity_pool_candidates c WHERE c.pool_id = p.id)
        AND NOT EXISTS (
          SELECT 1 FROM capacity_sources s
           WHERE s.scope = p.scope AND s.owner_user_id IS p.owner_user_id
             AND s.owner_project_id IS p.owner_project_id)`
  ).bind(poolId);
}

/**
 * Count this user's registered machines in a pool, online or not. Placement uses it to tell a
 * machines-only pool from an empty one. A run can only use machines its own user registered,
 * because every reuse query scopes `nodes.user_id`.
 */
export async function countPoolMachines(
  db: Db,
  poolId: string,
  userId: string,
  requiredOs?: RequiredOs
): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(schema.nodes)
    .where(
      and(
        eq(schema.nodes.capacityPoolId, poolId),
        ...liveMachinesOf(userId),
        sql.raw(requiredOsConditionSql(requiredOs))
      )
    );
  return row?.value ?? 0;
}

function liveMachinesOf(userId: string) {
  return [
    eq(schema.nodes.userId, userId),
    eq(schema.nodes.nodeClass, 'user-owned'),
    eq(schema.nodes.nodeRole, 'workspace'),
    notInArray(schema.nodes.status, [...REMOVED_MACHINE_STATUSES]),
  ];
}

/** Whether the pool that decides this user's placement holds a machine they registered. */
export async function hasMachineInEffectivePool(
  db: Db,
  userId: string,
  projectId: string | null
): Promise<boolean> {
  const machines = await db
    .select({ poolId: schema.nodes.capacityPoolId })
    .from(schema.nodes)
    .where(and(...liveMachinesOf(userId)));
  if (machines.length === 0) return false;
  for (const scope of effectiveDefaultCapacityPoolScopeChain({ userId, projectId })) {
    const pool = await findServingDefaultPool(db, scope, { userId, workloadRole: 'workspace' });
    if (pool) return machines.some((machine) => machine.poolId === pool.id);
  }
  return false;
}
