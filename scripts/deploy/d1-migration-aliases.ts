/**
 * D1 migrations that were applied under one file name and are now carried under another. A
 * ledger entry with the legacy name is the same migration as the current file, so it is neither
 * pending (d1-migration-safety.ts) nor newer than the source (installer-engine-adoption.ts).
 */
export interface D1MigrationAliasRepair {
  binding: string;
  table: string;
  legacyName: string;
  currentName: string;
  requiredColumns: readonly string[];
}

export const D1_MIGRATION_ALIAS_REPAIRS: readonly D1MigrationAliasRepair[] = [
  {
    binding: 'DATABASE',
    table: 'workspaces',
    legacyName: '0157_workspace_eviction_fencing.sql',
    currentName: '0164_workspace_eviction_fencing.sql',
    requiredColumns: ['eviction_generation', 'eviction_finalized_at', 'stop_runtime_confirmed_at'],
  },
  {
    // Renumbered 0138 -> 0143 on 2026-09-04 after 0138 was applied to production; production's
    // ledger holds both names. The migration is idempotent (CREATE TABLE IF NOT EXISTS).
    binding: 'DATABASE',
    table: 'project_data_storage_relief_preflights',
    legacyName: '0138_project_data_storage_relief_preflight.sql',
    currentName: '0143_project_data_storage_relief_preflight.sql',
    requiredColumns: ['plan_id', 'project_id', 'status', 'cutoff_created_at'],
  },
] as const;
