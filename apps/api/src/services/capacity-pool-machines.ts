/**
 * Registered machines ("bring your own machine") as pool members.
 *
 * Membership is the capacity-pool columns on the machine's own `nodes` row, so a machine is in at
 * most one pool by construction. There is no candidate or source row for it.
 */
import { effectiveDefaultCapacityPoolScopeChain } from '@simple-agent-manager/scheduler-core';
import { and, count, eq, notInArray } from 'drizzle-orm';
import { type drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import { findDefaultPool } from './default-capacity-pool-summaries';

type Db = ReturnType<typeof drizzle<typeof schema>>;

/** Machines that have been removed from SAM. An offline machine is still a member. */
const REMOVED_MACHINE_STATUSES = ['deleted', 'destroying'] as const;

/**
 * Count this user's registered machines in a pool, online or not. Placement uses it to tell a
 * machines-only pool from an empty one. A run can only use machines its own user registered,
 * because every reuse query scopes `nodes.user_id`.
 */
export async function countPoolMachines(db: Db, poolId: string, userId: string): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(schema.nodes)
    .where(
      and(
        eq(schema.nodes.capacityPoolId, poolId),
        eq(schema.nodes.userId, userId),
        eq(schema.nodes.nodeClass, 'user-owned'),
        eq(schema.nodes.nodeRole, 'workspace'),
        notInArray(schema.nodes.status, [...REMOVED_MACHINE_STATUSES])
      )
    );
  return row?.value ?? 0;
}

/** Whether the pool that decides this user's placement holds a machine they registered. */
export async function hasMachineInEffectivePool(
  db: Db,
  userId: string,
  projectId: string | null
): Promise<boolean> {
  for (const scope of effectiveDefaultCapacityPoolScopeChain({ userId, projectId })) {
    const pool = await findDefaultPool(db, scope);
    if (pool) return (await countPoolMachines(db, pool.id, userId)) > 0;
  }
  return false;
}
