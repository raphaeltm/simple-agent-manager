import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type SqliteMigrationTarget = {
  exec(sql: string): unknown;
  prepare?(sql: string): { get(): unknown };
};

export function readDbMigration(filename: string): string {
  return readFileSync(join(process.cwd(), 'src/db/migrations', filename), 'utf8');
}

export const migrationSql = readDbMigration('0125_compute_pool_foundation.sql');
export const candidateSnapshotMigrationSql = readDbMigration(
  '0126_capacity_pool_candidate_snapshots.sql'
);
export const concreteOfferingMigrationSql = readDbMigration(
  '0127_concrete_capacity_pool_offerings.sql'
);
export const candidateCatalogMetadataMigrationSql = readDbMigration(
  '0128_capacity_pool_candidate_catalog_metadata.sql'
);
export const capacitySourceExternalCredentialsMigrationSql = readDbMigration(
  '0129_capacity_source_external_credentials.sql'
);
export const capacityPoolPolicyContractMigrationSql = readDbMigration(
  '0144_capacity_pool_policy_contract.sql'
);
export const capacityPoolGenerationFencingMigrationSql = readDbMigration(
  '0145_capacity_pool_generation_fencing.sql'
);
export const runtimeNativeObservedMetadataMigrationSql = readDbMigration(
  '0146_runtime_native_observed_metadata.sql'
);
export const capacitySourceAuthoritySnapshotsMigrationSql = readDbMigration(
  '0148_capacity_source_authority_snapshots.sql'
);
export const capacityPoolAuthorityGenerationMigrationSql = readDbMigration(
  '0152_capacity_pool_authority_generation.sql'
);
export const capacityPoolSelectionDigestMigrationSql = readDbMigration(
  '0153_capacity_pool_selection_digest.sql'
);
export const capacityPoolMaxNodesMigrationSql = readDbMigration('0167_capacity_pool_max_nodes.sql');
export const capacityPoolSourceOrderMigrationSql = readDbMigration(
  '0226_capacity_pool_source_order.sql'
);
export const capacityPoolExcludedSourcesMigrationSql = readDbMigration(
  '0230_capacity_pool_excluded_sources.sql'
);
export const catalogPublicationMigrationSql = readDbMigration(
  '0239_capacity_catalog_publication.sql'
);
export const deploymentPoolStrategyMigrationSql = readDbMigration(
  '0170_deployment_pool_strategy_reservations.sql'
);

export function applyCapacityPoolSchemaMigrations(
  database: SqliteMigrationTarget,
  options: { includeDeploymentStrategy?: boolean; includeCatalogPublication?: boolean } = {}
): void {
  database.exec(migrationSql);
  database.exec(candidateSnapshotMigrationSql);
  database.exec(concreteOfferingMigrationSql);
  database.exec(candidateCatalogMetadataMigrationSql);
  database.exec(capacitySourceExternalCredentialsMigrationSql);
  database.exec(capacityPoolPolicyContractMigrationSql);
  database.exec(capacityPoolGenerationFencingMigrationSql);
  database.exec(runtimeNativeObservedMetadataMigrationSql);
  database.exec(capacitySourceAuthoritySnapshotsMigrationSql);
  database.exec(capacityPoolAuthorityGenerationMigrationSql);
  database.exec(capacityPoolSelectionDigestMigrationSql);
  database.exec(capacityPoolMaxNodesMigrationSql);
  database.exec(capacityPoolSourceOrderMigrationSql);
  database.exec(capacityPoolExcludedSourcesMigrationSql);
  if (options.includeCatalogPublication !== false) database.exec(catalogPublicationMigrationSql);
  if (options.includeDeploymentStrategy === false) {
    return;
  }
  const [poolStrategyStatement, environmentReservationStatement] =
    deploymentPoolStrategyMigrationSql.split(/;\s*(?=ALTER TABLE deployment_environments)/);
  database.exec(`${poolStrategyStatement};`);

  const hasDeploymentEnvironments = database
    .prepare?.(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deployment_environments'"
    )
    .get();
  if (hasDeploymentEnvironments && environmentReservationStatement) {
    database.exec(environmentReservationStatement);
  }
}
