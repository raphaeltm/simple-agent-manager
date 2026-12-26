/**
 * SQL form of the default capacity pool precedence in `scheduler-core`
 * (`effectiveDefaultCapacityPoolScopeChain`). These fragments compose the final admission
 * statement (`buildPlacementAuthoritySqlPredicate`), so they stay beside the D1 code.
 */
import {
  type EffectiveDefaultCapacityPoolScope,
  effectiveDefaultCapacityPoolScopeChain,
  type EffectiveDefaultCapacityPoolScopeInput,
  higherPrecedenceDefaultCapacityPoolScopes,
} from '@simple-agent-manager/scheduler-core';
import type { CapacityPoolScope, CapacityWorkloadRole } from '@simple-agent-manager/shared';

/** Machines that have been removed from SAM. An offline machine is still a member. */
export const REMOVED_MACHINE_STATUSES = ['deleted', 'destroying'] as const;

/** `alias` is a machine that is still in SAM, online or not. */
export function liveMachineSql(alias: string): string {
  const machine = assertSafeSqlAlias(alias);
  return `${machine}.node_class = 'user-owned' AND ${machine}.status NOT IN ('${REMOVED_MACHINE_STATUSES.join("', '")}')`;
}

/**
 * A pool decides placement only for those it can serve. A pool that holds machines and never had a
 * cloud account serves workspaces of the people whose machines are in it, and nobody else: for
 * everyone else, and for app deployments, the pools below it go on as if it did not exist.
 *
 * Binds at most one value, the user id, and only when `userIdSql` is `?`.
 */
export function poolServesSql(
  poolAlias: string,
  workloadRole: CapacityWorkloadRole,
  userIdSql: string
): string {
  const pool = assertSafeSqlAlias(poolAlias);
  // Its own alias: `userIdSql` can name a column of the statement around this one.
  const own = `
      OR EXISTS (SELECT 1 FROM nodes pool_machine WHERE pool_machine.capacity_pool_id = ${pool}.id
        AND pool_machine.user_id = ${userIdSql} AND ${liveMachineSql('pool_machine')})`;
  return `(NOT EXISTS (SELECT 1 FROM nodes pool_machine WHERE pool_machine.capacity_pool_id = ${pool}.id
        AND pool_machine.node_class = 'user-owned')
      OR EXISTS (SELECT 1 FROM capacity_sources pool_source WHERE pool_source.scope = ${pool}.scope
        AND pool_source.owner_user_id IS ${pool}.owner_user_id
        AND pool_source.owner_project_id IS ${pool}.owner_project_id)${workloadRole === 'workspace' ? own : ''})`;
}

export type CapacityPoolPrecedenceBind = string | number | null;

export interface CapacityPoolPrecedenceSql {
  sql: string;
  binds: CapacityPoolPrecedenceBind[];
}

export interface DefaultCapacityPoolScopeSqlOptions {
  /** What is being placed: a pool of machines serves workspaces only. */
  workloadRole?: CapacityWorkloadRole;
  /**
   * SQL expression already equal to the placing user's id (for example the node
   * alias's `user_id` column). Supplying it removes a duplicate bound parameter
   * from the composed final-admission statement, which runs against D1's
   * 100-bind ceiling.
   */
  userIdSql?: string;
  /** Same idea for the project id, when an outer column already equals it. */
  projectIdSql?: string;
}

/**
 * `EXISTS`-style membership test for "a default pool row exists at one of these
 * scopes". Status is deliberately NOT filtered: `findDefaultPool` does not filter
 * it either, so a disabled or otherwise unusable default pool still shadows every
 * lower scope. Returns null when the scope list is empty.
 */
export function buildDefaultCapacityPoolScopeMatchSql(
  alias: string,
  scopes: readonly EffectiveDefaultCapacityPoolScope[],
  options: DefaultCapacityPoolScopeSqlOptions = {}
): CapacityPoolPrecedenceSql | null {
  const safeAlias = assertSafeSqlAlias(alias);
  if (scopes.length === 0) return null;

  const fragments: string[] = [];
  const binds: CapacityPoolPrecedenceBind[] = [];
  for (const entry of scopes) {
    switch (entry.scope) {
      case 'project': {
        if (!entry.ownerProjectId) continue;
        const projectSql = options.projectIdSql ?? '?';
        if (!options.projectIdSql) binds.push(entry.ownerProjectId);
        fragments.push(
          `(${safeAlias}.scope = 'project'
            AND ${safeAlias}.owner_project_id = ${projectSql}
            AND ${safeAlias}.owner_user_id IS NULL)`
        );
        continue;
      }
      case 'user': {
        if (!entry.ownerUserId) continue;
        const userSql = options.userIdSql ?? '?';
        if (!options.userIdSql) binds.push(entry.ownerUserId);
        fragments.push(
          `(${safeAlias}.scope = 'user'
            AND ${safeAlias}.owner_user_id = ${userSql}
            AND ${safeAlias}.owner_project_id IS NULL)`
        );
        continue;
      }
      default: {
        fragments.push(
          `(${safeAlias}.scope = 'installation'
            AND ${safeAlias}.owner_user_id IS NULL
            AND ${safeAlias}.owner_project_id IS NULL)`
        );
      }
    }
  }

  if (fragments.length === 0) return null;
  return {
    sql: `${safeAlias}.is_default = 1
      AND (${fragments.join('\n        OR ')})`,
    binds,
  };
}

/**
 * `NOT EXISTS (a default pool at a higher-precedence scope)` for a placement that
 * claims a pool at `scope`. Returns null when nothing outranks `scope`.
 */
export function buildHigherPrecedenceDefaultCapacityPoolExclusionSql(
  scope: CapacityPoolScope,
  input: EffectiveDefaultCapacityPoolScopeInput,
  options: DefaultCapacityPoolScopeSqlOptions & { alias?: string } = {}
): CapacityPoolPrecedenceSql | null {
  const alias = options.alias ?? 'higher_precedence_default_pool';
  const match = buildDefaultCapacityPoolScopeMatchSql(
    alias,
    higherPrecedenceDefaultCapacityPoolScopes(scope, input),
    options
  );
  if (!match) return null;
  const serves = servesCaller(alias, input.userId, options);
  return {
    sql: `NOT EXISTS (
      SELECT 1
      FROM capacity_pools ${assertSafeSqlAlias(alias)}
      WHERE ${match.sql}
        AND ${serves.sql}
    )`,
    binds: [...match.binds, ...serves.binds],
  };
}

/**
 * `NOT EXISTS (any default pool this caller would be governed by)`. Used for
 * legacy unpooled nodes: once any default pool exists for the caller, an unpooled
 * node is no longer covered by current placement authority.
 */
export function buildAnyDefaultCapacityPoolExclusionSql(
  input: EffectiveDefaultCapacityPoolScopeInput,
  options: DefaultCapacityPoolScopeSqlOptions & { alias?: string } = {}
): CapacityPoolPrecedenceSql | null {
  const alias = options.alias ?? 'legacy_blocking_pool';
  const match = buildDefaultCapacityPoolScopeMatchSql(
    alias,
    effectiveDefaultCapacityPoolScopeChain(input),
    options
  );
  if (!match) return null;
  const serves = servesCaller(alias, input.userId, options);
  return {
    sql: `NOT EXISTS (
      SELECT 1
      FROM capacity_pools ${assertSafeSqlAlias(alias)}
      WHERE ${match.sql}
        AND ${serves.sql}
    )`,
    binds: [...match.binds, ...serves.binds],
  };
}

function servesCaller(
  alias: string,
  userId: string,
  options: DefaultCapacityPoolScopeSqlOptions
): CapacityPoolPrecedenceSql {
  const workloadRole = options.workloadRole ?? 'workspace';
  return {
    sql: poolServesSql(alias, workloadRole, options.userIdSql ?? '?'),
    binds: workloadRole === 'workspace' && !options.userIdSql ? [userId] : [],
  };
}

function assertSafeSqlAlias(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`Unsafe SQL alias: ${value}`);
  }
  return value;
}
