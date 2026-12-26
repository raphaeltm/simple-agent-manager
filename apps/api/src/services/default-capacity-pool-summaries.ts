import {
  isEditorVisibleCapacityCandidateRole,
  PRIMARY_CAPACITY_WORKLOAD_ROLE,
} from '@simple-agent-manager/scheduler-core';
import type {
  CapacityPoolCandidate as CapacityPoolCandidateDto,
  CapacityPoolConfigurationState,
  CapacityPoolScope,
  CapacitySourceIdentity,
  CapacityWorkloadRole,
} from '@simple-agent-manager/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';

import * as schema from '../db/schema';
import { nextCapacityPoolTimestamp } from './capacity-pool-clock';
import {
  legacyPublicationAdoptionSql,
  unfinishedLegacyPublicationSql,
} from './capacity-pool-legacy-publication';
import { poolServesSql } from './capacity-pool-precedence';
import {
  parseCapacityPoolExcludedSources,
  toCapacityPool,
  toCapacityPoolCandidate,
  toCapacitySourceIdentity,
} from './capacity-pools';
import { composableAttachmentReference } from './default-capacity-pool-helpers';
import {
  ACTIVE_STATUS,
  DISABLED_STATUS,
  poolScopePredicates,
  SOURCE_KIND_CLOUD_PROVIDER,
  sourceScopePredicates,
} from './default-capacity-pool-storage';
import {
  type CapacityPoolSummary,
  type Db,
  type PoolPublicationGuard,
  type ReadDefaultPoolSummaryOptions,
  type ScopeIdentity,
} from './default-capacity-pool-types';
import { listManagedGcpCredentialMirrors } from './gcp-credential-mirrors';
import {
  listInstallationProviderCatalogSeeds,
  listProjectProviderCatalogSeeds,
  listUserProviderCatalogSeeds,
} from './provider-catalogs-seeds';

export async function findDefaultPool(
  db: Db,
  scope: ScopeIdentity
): Promise<schema.CapacityPool | null> {
  const [pool] = await db
    .select()
    .from(schema.capacityPools)
    .where(and(...poolScopePredicates(scope), eq(schema.capacityPools.isDefault, true)))
    .limit(1);
  return pool ?? null;
}

/** The scope's default pool, unless it only holds machines this caller cannot use. */
export async function findServingDefaultPool(
  db: Db,
  scope: ScopeIdentity,
  caller: { userId: string; workloadRole: CapacityWorkloadRole }
): Promise<schema.CapacityPool | null> {
  const [before = '', after] = poolServesSql('capacity_pools', caller.workloadRole, '?').split('?');
  const serves =
    after === undefined
      ? sql.raw(before)
      : sql`${sql.raw(before)}${caller.userId}${sql.raw(after)}`;
  const [pool] = await db
    .select()
    .from(schema.capacityPools)
    .where(and(...poolScopePredicates(scope), eq(schema.capacityPools.isDefault, true), serves))
    .limit(1);
  return pool ?? null;
}

export interface ReconcileDefaultPoolStatusOptions {
  /**
   * Set by a caller that already published a revision bump for the same change (the atomic
   * pool edit). Reconciliation then RECORDS the new selection digest without bumping again,
   * so one operator edit costs exactly one revision.
   */
  selectionRevisionAlreadyBumped?: boolean;
  publicationComplete?: boolean;
}

/**
 * Records the pool's persisted `configuration_state` from its candidates and sources. It does
 * not read the switched-off accounts (`excluded_source_ids_json`): switching an account does not
 * bump the revision or run this. Placement does not depend on that: the resolver
 * (`isActiveCapacityPlacementOption`) and the authority SQL (placement-authority.ts) both skip
 * switched-off accounts themselves, and summaries recompute the effective state on read.
 */
export async function reconcileDefaultPoolStatus(
  db: Db,
  poolId: string,
  guard?: PoolPublicationGuard,
  options: ReconcileDefaultPoolStatusOptions = {}
): Promise<void> {
  const [pool] = await db
    .select({
      scope: schema.capacityPools.scope,
      ownerUserId: schema.capacityPools.ownerUserId,
      ownerProjectId: schema.capacityPools.ownerProjectId,
    })
    .from(schema.capacityPools)
    .where(eq(schema.capacityPools.id, poolId))
    .limit(1);
  const sourceRows = pool
    ? await db
        .select({ status: schema.capacitySources.status })
        .from(schema.capacitySources)
        .where(
          and(
            eq(schema.capacitySources.sourceKind, SOURCE_KIND_CLOUD_PROVIDER),
            ...sourceScopePredicates({
              scope: pool.scope as CapacityPoolScope,
              ownerUserId: pool.ownerUserId,
              ownerProjectId: pool.ownerProjectId,
            })
          )
        )
    : [];
  const rows = await db
    .select({
      candidateId: schema.capacityPoolCandidates.id,
      sourceStatus: schema.capacitySources.status,
      sourceAuthorityGeneration: schema.capacitySources.authorityGeneration,
      candidateStatus: schema.capacityPoolCandidates.status,
      candidateAuthorityGeneration: schema.capacityPoolCandidates.authorityGeneration,
      catalogAvailability: schema.capacityPoolCandidates.catalogAvailability,
      providerInstanceCatalogSource: schema.capacityPoolCandidates.providerInstanceCatalogSource,
    })
    .from(schema.capacityPoolCandidates)
    .innerJoin(
      schema.capacitySources,
      eq(schema.capacityPoolCandidates.capacitySourceId, schema.capacitySources.id)
    )
    .where(eq(schema.capacityPoolCandidates.poolId, poolId))
    .orderBy(asc(schema.capacityPoolCandidates.id));

  const activeSourceCount = sourceRows.filter((row) => row.status === ACTIVE_STATUS).length;
  const activeCandidateCount = rows.filter(
    (row) => row.sourceStatus === ACTIVE_STATUS && row.candidateStatus === ACTIVE_STATUS
  ).length;
  const availableCandidateCount = rows.filter(
    (row) =>
      row.sourceStatus === ACTIVE_STATUS &&
      row.candidateStatus === ACTIVE_STATUS &&
      row.catalogAvailability === 'available' &&
      row.providerInstanceCatalogSource !== null
  ).length;

  let configurationState: CapacityPoolConfigurationState;
  if (sourceRows.length === 0 && rows.length === 0) {
    configurationState = 'configured-empty';
  } else if (activeSourceCount === 0) {
    configurationState = 'source-disabled';
  } else if (activeCandidateCount === 0) {
    configurationState = 'configured-empty';
  } else if (availableCandidateCount === 0) {
    configurationState = 'catalog-unavailable';
  } else {
    configurationState = 'configured-ready';
  }

  const [currentPool] = await db
    .select({
      revision: schema.capacityPools.revision,
      selectionDigest: schema.capacityPools.selectionDigest,
      configurationState: schema.capacityPools.configurationState,
    })
    .from(schema.capacityPools)
    .where(eq(schema.capacityPools.id, poolId))
    .limit(1);

  const selectionDigest = capacityPoolSelectionDigest(rows);
  // A NULL upgrade baseline cannot prove unchanged selection. Invalidate once rather
  // than retain plans across a first-refresh price or membership change.
  const selectionChanged =
    options.selectionRevisionAlreadyBumped !== true &&
    (currentPool?.selectionDigest != null ||
      currentPool?.configurationState !== 'migration-pending') &&
    currentPool?.selectionDigest !== selectionDigest;

  const predicates = [eq(schema.capacityPools.id, poolId)];
  if (guard) {
    predicates.push(
      eq(schema.capacityPools.revision, guard.revision),
      eq(schema.capacityPools.updatedAt, guard.updatedAt),
      eq(schema.capacityPools.status, guard.status)
    );
  }

  if (guard?.sourceGenerations?.length) {
    // The pool CAS must also fence the source writes that produced its readiness result.
    // A concurrent refresh can advance sources without having touched the pool row yet.
    predicates.push(sql`NOT EXISTS (
      SELECT 1 FROM json_each(${JSON.stringify(guard.sourceGenerations)}) expected
      WHERE NOT EXISTS (
        SELECT 1 FROM capacity_sources current_source
        WHERE current_source.id = json_extract(expected.value, '$.id')
          AND current_source.source_generation = json_extract(expected.value, '$.generation')
          AND current_source.status = COALESCE(json_extract(expected.value, '$.status'), 'active')
      )
    )`);
  }

  await db
    .update(schema.capacityPools)
    .set({
      status: ACTIVE_STATUS,
      configurationState,
      selectionDigest,
      // Revision is the pool-level input to placement authority. Bump it exactly when the
      // pool's selection-affecting state changed, so an identical refresh stays stable but a
      // ranking change (including a price-only one on a competing candidate) invalidates
      // plans authorized against the old ordering.
      ...(selectionChanged ? { revision: sql`${schema.capacityPools.revision} + 1` } : {}),
      migrationState: options.publicationComplete === false ? 'pending' : 'complete',
      ...(options.publicationComplete === false
        ? {}
        : { catalogPublishedAt: nextCapacityPoolTimestamp() }),
      lastReconciledAt: nextCapacityPoolTimestamp(),
      updatedAt: nextCapacityPoolTimestamp(),
    })
    .where(and(...predicates));
}

/**
 * Stable digest over every selection-affecting attribute of the pool's candidate set.
 *
 * Candidate authority already covers a single candidate's own attributes (including price);
 * this covers the SET — membership, availability, source status and relative composition — so
 * a change that only reorders ranking is still detected.
 */
export function capacityPoolSelectionDigest(
  rows: readonly {
    candidateId: string;
    sourceStatus: string;
    sourceAuthorityGeneration: number;
    candidateStatus: string;
    candidateAuthorityGeneration: number;
    catalogAvailability: string;
    providerInstanceCatalogSource: string | null;
  }[]
): string {
  const value = JSON.stringify([
    'capacity-pool-selection:v1',
    rows.map((row) => [
      row.candidateId,
      row.sourceStatus,
      row.sourceAuthorityGeneration,
      row.candidateStatus,
      row.candidateAuthorityGeneration,
      row.catalogAvailability,
      row.providerInstanceCatalogSource,
    ]),
  ]);
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export async function readDefaultPoolSummary(
  db: Db,
  scope: ScopeIdentity,
  options: ReadDefaultPoolSummaryOptions = {}
): Promise<CapacityPoolSummary | null> {
  const poolStatusPredicate =
    options.includeDisabled === true
      ? inArray(schema.capacityPools.status, [ACTIVE_STATUS, DISABLED_STATUS])
      : eq(schema.capacityPools.status, ACTIVE_STATUS);

  const [result] = await db
    .select({
      pool: schema.capacityPools,
      refresh: schema.capacityPoolRefreshes,
      legacyPublicationUnfinished: unfinishedLegacyPublicationSql().mapWith(Boolean),
    })
    .from(schema.capacityPools)
    .leftJoin(
      schema.capacityPoolRefreshes,
      eq(schema.capacityPoolRefreshes.poolId, schema.capacityPools.id)
    )
    .where(
      and(
        ...poolScopePredicates(scope),
        eq(schema.capacityPools.isDefault, true),
        poolStatusPredicate
      )
    )
    .limit(1);
  if (!result) return null;
  const { pool, legacyPublicationUnfinished } = result;
  type RefreshStatus = Pick<
    schema.CapacityPoolRefresh,
    'state' | 'attempts' | 'deadlineAt' | 'lastError'
  >;
  let refresh: RefreshStatus | null = result.refresh;
  if (
    options.adoptLegacyPublication &&
    pool.status === ACTIVE_STATUS &&
    legacyPublicationUnfinished &&
    !(refresh?.state === 'pending' && (refresh.attempts === 0 || Date.now() < refresh.deadlineAt))
  ) {
    // An operator edit can complete the migration mirror while an older writer's live
    // prefix is unfinished. Queue this selected pool, without provider I/O or a full scan.
    // RETURNING acknowledges the fenced write; a no-op reads only the winning owner's
    // state. Reuse all authority/candidate reads below instead of repeating the summary.
    const [queued] =
      await db.all<RefreshStatus>(sql`${legacyPublicationAdoptionSql(Date.now(), 1, pool.id)}
      RETURNING state, attempts, deadline_at AS deadlineAt, last_error AS lastError`);
    refresh =
      queued ??
      (
        await db
          .select({
            state: schema.capacityPoolRefreshes.state,
            attempts: schema.capacityPoolRefreshes.attempts,
            deadlineAt: schema.capacityPoolRefreshes.deadlineAt,
            lastError: schema.capacityPoolRefreshes.lastError,
          })
          .from(schema.capacityPoolRefreshes)
          .where(eq(schema.capacityPoolRefreshes.poolId, pool.id))
          .limit(1)
      )[0] ??
      null;
  }
  const catalogPublished =
    !legacyPublicationUnfinished &&
    (pool.migrationState === 'complete' || Boolean(pool.catalogPublishedAt));
  const rows = await db
    .select({
      source: schema.capacitySources,
      candidate: schema.capacityPoolCandidates,
    })
    .from(schema.capacityPoolCandidates)
    .innerJoin(
      schema.capacitySources,
      eq(schema.capacityPoolCandidates.capacitySourceId, schema.capacitySources.id)
    )
    .where(
      and(
        eq(schema.capacityPoolCandidates.poolId, pool.id),
        // Placement-only mirrors for non-primary workload roles are hidden from the editor
        // by default, so a user curates one row per offering rather than one per role.
        options.workloadRoles === 'all'
          ? undefined
          : eq(schema.capacityPoolCandidates.workloadRole, PRIMARY_CAPACITY_WORKLOAD_ROLE),
        options.includeDisabled === true
          ? undefined
          : eq(schema.capacitySources.status, ACTIVE_STATUS)
      )
    )
    .orderBy(
      asc(schema.capacityPoolCandidates.priority),
      asc(schema.capacityPoolCandidates.candidateOrder),
      asc(schema.capacityPoolCandidates.id)
    );

  const retiredMirrors = new Set<string>();
  if (
    scope.scope === 'user' &&
    scope.ownerUserId &&
    options.includeDisabled &&
    rows.some(
      (row) =>
        row.source.provider === 'gcp' &&
        row.source.status === DISABLED_STATUS &&
        row.source.externalSourceRef
    )
  ) {
    for (const mirror of await listManagedGcpCredentialMirrors(db, scope.ownerUserId)) {
      if (
        rows.some(
          (row) =>
            row.source.status === ACTIVE_STATUS &&
            row.source.credentialId === mirror.legacyId &&
            !row.source.externalSourceRef
        )
      ) {
        retiredMirrors.add(composableAttachmentReference(mirror.attachmentId));
      }
    }
  }
  const sourcesById = new Map<string, CapacitySourceIdentity>();
  const candidates: CapacityPoolCandidateDto[] = [];
  // Switched-off accounts keep their picks, but those picks are not placeable, so they do not
  // make the pool ready (mirrors `isActiveCapacityPlacementOption`).
  const excludedSources = new Set(
    parseCapacityPoolExcludedSources(pool.id, pool.excludedSourceIdsJson)
  );
  let activeCandidateCount = 0;
  let availableCandidateCount = 0;
  for (const row of rows) {
    if (
      row.source.status === DISABLED_STATUS &&
      row.source.externalSourceRef &&
      retiredMirrors.has(row.source.externalSourceRef)
    )
      continue;
    sourcesById.set(row.source.id, toCapacitySourceIdentity(row.source));
    const candidate = toCapacityPoolCandidate(row.candidate);
    // Counts describe the user-visible offering set, never the role-expanded row set.
    if (
      isEditorVisibleCapacityCandidateRole(candidate.workloadRole) &&
      row.source.status === ACTIVE_STATUS &&
      !excludedSources.has(row.source.id) &&
      candidate.status === ACTIVE_STATUS
    ) {
      activeCandidateCount += 1;
      if (
        candidate.catalogAvailability === 'available' &&
        candidate.providerInstanceCatalogSource !== null
      ) {
        availableCandidateCount += 1;
      }
    }
    candidates.push(candidate);
  }
  // A bootstrap has no committed catalog to fall back to. Reuse the catalog seed
  // readers' scoped credential/attachment authority instead of treating a stale
  // source row (or an unfinished migration flag) as evidence that refresh can run.
  let authoritySources = [...sourcesById.values()];
  let bootstrapCredentialAvailable = true;
  if (!catalogPublished) {
    const [sourceRows, seeds] = await Promise.all([
      db
        .select()
        .from(schema.capacitySources)
        .where(
          and(
            eq(schema.capacitySources.sourceKind, SOURCE_KIND_CLOUD_PROVIDER),
            ...sourceScopePredicates(scope)
          )
        ),
      scope.scope === 'installation'
        ? listInstallationProviderCatalogSeeds(db, { activeOnly: true })
        : scope.scope === 'project'
          ? listProjectProviderCatalogSeeds(db, {
              projectId: scope.ownerProjectId ?? '',
              activeOnly: true,
            })
          : listUserProviderCatalogSeeds(db, { userId: scope.ownerUserId ?? '', activeOnly: true }),
    ]);
    authoritySources = sourceRows.map(toCapacitySourceIdentity);
    const selectedSourceIds = new Set(
      candidates
        .filter((candidate) => candidate.status === ACTIVE_STATUS)
        .map((candidate) => candidate.capacitySourceId)
    );
    bootstrapCredentialAvailable = seeds.some(
      (seed) =>
        sourceRows.length === 0 ||
        sourceRows.some(
          (source) =>
            (selectedSourceIds.size === 0 || selectedSourceIds.has(source.id)) &&
            source.status === ACTIVE_STATUS &&
            !excludedSources.has(source.id) &&
            source.provider === seed.provider &&
            source.credentialSource === seed.credentialSource &&
            source.credentialReference === seed.credentialReference &&
            source.credentialVersion === seed.credentialVersion &&
            source.externalSourceRef === seed.externalSourceRef
        )
    );
  }
  // Queue time is outside the execution budget; the first claim starts the deadline.
  const catalogRefreshPending =
    refresh?.state === 'pending' && (refresh.attempts === 0 || Date.now() < refresh.deadlineAt);
  const effectiveState = defaultPoolEffectiveState(
    pool,
    {
      sourceCount: authoritySources.length,
      activeSourceCount: authoritySources.filter((source) => source.status === ACTIVE_STATUS)
        .length,
      candidateCount: candidates.filter((candidate) =>
        isEditorVisibleCapacityCandidateRole(candidate.workloadRole)
      ).length,
      activeCandidateCount,
      availableCandidateCount,
    },
    { catalogPublished, catalogRefreshPending, bootstrapCredentialAvailable }
  );

  return {
    pool: toCapacityPool(pool),
    catalogRefreshPending,
    catalogPublished,
    sources: [...sourcesById.values()],
    candidates,
    activeCandidateCount,
    availableCandidateCount,
    effectiveState,
    diagnostics: [
      ...defaultPoolDiagnostics(effectiveState),
      ...(legacyPublicationUnfinished
        ? [
            'legacy-catalog-publication-unfinished',
            'An older catalog publication is unfinished. A complete fresh publication is required before this catalog can be used.',
          ]
        : []),
      ...(!catalogPublished && !catalogRefreshPending && refresh?.state !== 'failed'
        ? [
            'catalog-refresh-not-pending',
            'Catalog has not been published; check the account and use Infrastructure Refresh.',
          ]
        : []),
      ...(refresh?.state === 'failed'
        ? [
            'catalog-refresh-failed',
            refresh.lastError ?? 'Catalog refresh failed; use Infrastructure Refresh to retry.',
          ]
        : []),
    ],
  };
}

function defaultPoolEffectiveState(
  pool: schema.CapacityPool,
  counts: {
    sourceCount: number;
    activeSourceCount: number;
    candidateCount: number;
    activeCandidateCount: number;
    availableCandidateCount: number;
  },
  publication: {
    catalogPublished: boolean;
    catalogRefreshPending: boolean;
    bootstrapCredentialAvailable: boolean;
  }
): CapacityPoolConfigurationState {
  if (counts.sourceCount > 0 && counts.activeSourceCount === 0) return 'source-disabled';
  if (pool.configurationState === 'source-disabled') return 'source-disabled';
  if (pool.status !== ACTIVE_STATUS) return 'source-disabled';
  if (!publication.catalogPublished) {
    if (!publication.bootstrapCredentialAvailable) return 'source-disabled';
    return publication.catalogRefreshPending ? 'migration-pending' : 'catalog-unavailable';
  }
  if (
    counts.sourceCount === 0 ||
    counts.candidateCount === 0 ||
    counts.activeCandidateCount === 0
  ) {
    return 'configured-empty';
  }
  if (counts.availableCandidateCount === 0) return 'catalog-unavailable';
  return 'configured-ready';
}

function defaultPoolDiagnostics(effectiveState: CapacityPoolConfigurationState): string[] {
  switch (effectiveState) {
    case 'configured-ready':
      return [];
    case 'configured-empty':
      return ['configured-default-pool-has-no-active-candidates'];
    case 'source-disabled':
      return ['configured-default-pool-sources-disabled'];
    case 'catalog-unavailable':
      return ['configured-default-pool-catalog-last-known-unavailable'];
    case 'migration-pending':
      return ['configured-default-pool-migration-pending'];
  }
}
