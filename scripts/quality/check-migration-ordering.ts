#!/usr/bin/env tsx
/**
 * D1 migration ordering check.
 *
 * Wrangler applies D1 migrations by filename from each migrations_dir. Historical
 * files that already ran must not be renamed just to repair numeric prefixes,
 * because existing databases may treat renamed files as new migrations. This
 * guard preserves known legacy duplicate prefixes and blocks any new ambiguous
 * migration names going forward.
 */

import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const DEFAULT_MIGRATION_DIRS = [
  resolve(import.meta.dirname, '../../apps/api/src/db/migrations'),
  resolve(import.meta.dirname, '../../apps/api/src/db/migrations/observability'),
];

const LEGACY_ALLOWED_DUPLICATE_FILES = new Map<string, Map<string, Set<string>>>([
  [
    'apps/api/src/db/migrations',
    new Map([
      ['0002', new Set(['0002_betterauth_tables.sql', '0002_multi_agent_acp.sql'])],
      [
        '0013',
        new Set(['0013_project_first_architecture.sql', '0013_task_auto_provisioned_node.sql']),
      ],
      ['0016', new Set(['0016_remove_idle_timeout.sql', '0016_session_suspend_resume.sql'])],
      [
        '0024',
        new Set(['0024_project_default_workspace_profile.sql', '0024_unique_chat_session_id.sql']),
      ],
      ['0029', new Set(['0029_project_idle_timeouts.sql', '0029_task_dispatch_depth.sql'])],
      ['0036', new Set(['0036_project_file_library.sql', '0036_triggers.sql'])],
      ['0037', new Set(['0037_platform_credentials.sql', '0037_project_file_directories.sql'])],
      ['0042', new Set(['0042_project_agent_defaults.sql', '0042_project_scoped_credentials.sql'])],
      [
        '0052',
        new Set(['0052_github_installation_accounts.sql', '0052_profile_runtime_assets.sql']),
      ],
      [
        '0069',
        new Set(['0069_deployment_environment_placement.sql', '0069_deployment_volumes.sql']),
      ],
      // These draft migrations were already applied to staging before current-main
      // migrations claimed the same numeric prefixes. Wrangler tracks exact
      // filenames, so renaming the applied files would replay them.
      [
        '0105',
        new Set(['0105_bootstrap_token_consumes.sql', '0105_debug_diagnosis_canonical_status.sql']),
      ],
      ['0106', new Set(['0106_diagnostic_incidents.sql', '0106_node_agent_version.sql'])],
      // Same situation: 0112_deployment_release_status_updated_at.sql was applied to
      // staging on 2026-08-16 (d1_migrations id 134) from PR #1837's branch, before
      // 0112_session_snapshot_direct_upload_authorization.sql landed on main under the
      // same prefix. Staging's ledger records the exact applied filename, so renumbering
      // it would replay ALTER TABLE deployment_releases ADD COLUMN status_updated_at
      // against a table that already has the column and abort the migration step.
      [
        '0112',
        new Set([
          '0112_session_snapshot_direct_upload_authorization.sql',
          '0112_deployment_release_status_updated_at.sql',
        ]),
      ],
      // PR #1877's private feedback incident queue migration was applied to
      // staging on 2026-08-21 as d1_migrations id 142 after #1875/#1876 had
      // already applied the two current-main 0119 files as ids 140 and 141.
      // Wrangler keys applied migrations by exact filename, so renaming the
      // branch migration would replay its ALTER TABLE statements.
      [
        '0119',
        new Set([
          '0119_platform_feedback_incident_queue.sql',
          '0119_project_data_storage_telemetry.sql',
          '0119_vm_admission_control.sql',
        ]),
      ],
      // PR #1920's ProjectData storage growth history migration was applied to
      // staging on 2026-08-26 by workflow run 32924143424 before current-main
      // claimed prefix 0121 with diagnostic dedup/budget retry. Wrangler keys
      // applied migrations by exact filename, so renumbering this file would
      // replay ALTER TABLE project_data_storage_telemetry ADD COLUMN statements
      // against staging and abort future migration runs.
      [
        '0121',
        new Set([
          '0121_diagnostic_dedup_and_budget_retry.sql',
          '0121_project_data_storage_growth_history.sql',
        ]),
      ],
      // PR #1970's task supersession marker was applied to staging on 2026-08-30
      // as d1_migrations id 156 after #1969 had applied
      // 0130_repair_running_agent_sessions_deleted_workspaces.sql as id 155.
      // Wrangler tracks exact filenames, so renumbering this branch migration would
      // replay ALTER TABLE tasks ADD COLUMN superseded_by_task_id against staging.
      [
        '0130',
        new Set([
          '0130_repair_running_agent_sessions_deleted_workspaces.sql',
          '0130_task_supersession_marker.sql',
        ]),
      ],
      // PR #2413's agent email migration was applied to staging on 2026-10-22 as
      // d1_migrations id 233 (with 0205_agent_email_durable_intake.sql as id 234),
      // before #2414 claimed prefix 0204 on main; staging applied that one as id 235.
      // Wrangler keys applied migrations by exact filename, so renumbering this file
      // would replay its CREATE TABLE statements against staging.
      ['0204', new Set(['0204_agent_email_triggers.sql', '0204_agent_model_access.sql'])],
      // PR "required sleep must not fail" applied its session_snapshots marker to staging on
      // 2026-11-03 as d1_migrations id 247, right after #2501 applied
      // 0217_operations_audit_log.sql as id 246 under the same prefix. Wrangler keys applied
      // migrations by exact filename, so renumbering this file would replay
      // ALTER TABLE session_snapshots ADD COLUMN sleep_required_episode_started_at against staging.
      [
        '0217',
        new Set([
          '0217_operations_audit_log.sql',
          '0217_session_snapshot_sleep_required_episode.sql',
        ]),
      ],
      // The compute pool editor PR's switched-off accounts column was applied to staging on
      // 2026-11-09 as d1_migrations id 263, before #2615 claimed prefix 0230 on main; staging
      // applied that one as id 264. Wrangler keys applied migrations by exact filename, so
      // renumbering this file would replay ALTER TABLE capacity_pools ADD COLUMN
      // excluded_source_ids_json against staging and abort its migration run.
      [
        '0230',
        new Set([
          '0230_capacity_pool_excluded_sources.sql',
          '0230_node_cloudflare_tunnels.sql',
          '0230_publish_job_build_context.sql',
        ]),
      ],
      // PR #2605's context migrations were applied to staging on 2026-11-09 as
      // d1_migrations ids 261/262, before main claimed prefixes 0230/0231.
      // Keep their exact filenames (0230 is included above): renumbering would
      // replay the ALTER TABLE deployment_publish_jobs ADD COLUMN statements.
      [
        '0231',
        new Set(['0231_node_tunnel_pending_creates.sql', '0231_publish_job_context_shadow.sql']),
      ],
      // PR #2855's provisioned-node ownership column was applied to staging2 on
      // 2026-11-17 as d1_migrations id 276, after main's 0257 recovery-scan index
      // (id 275) had claimed the prefix. Renumbering would replay ALTER TABLE nodes
      // ADD COLUMN task_provisioned against staging2 and abort its migration run.
      [
        '0257',
        new Set(['0257_node_task_provisioned.sql', '0257_provider_limit_recovery_scan_index.sql']),
      ],
      // PR #3038's node create-attempt migration was applied on 2026-12-01 to staging
      // as id 304 (10:26:06 UTC) and staging2 as id 292 (12:17:39 UTC), before main's
      // inbox delivery migration claimed 0271. Both ledgers now contain both exact
      // filenames. Renaming would replay ALTER TABLE nodes ADD COLUMN on staging.
      // PR #3039 applied the startup-failure intent to staging as d1_migrations
      // id 305 on 2026-12-01 at 18:53:41 UTC. Main's inbox reply delivery
      // migration later claimed 0271 (id 306, 2026-12-08 at 09:05:15 UTC).
      // Preserve exact filenames: renaming would replay the already-added column.
      // PR #3010's project-deletion indexes were already applied to staging2 as
      // d1_migrations id 291 on 2026-11-25 at 15:50:22 UTC. Its ledger now
      // contains all four exact 0271 filenames; preserve the applied index file too.
      [
        '0271',
        new Set([
          '0271_inbox_reply_delivery.sql',
          '0271_node_provider_create_attempt.sql',
          '0271_project_deletion_foreign_key_indexes.sql',
          '0271_session_snapshot_startup_failure_intent.sql',
        ]),
      ],
      // PR #2940's inbox replies migration was applied to staging2 (sam2-staging2) as
      // d1_migrations id 282 at 2026-11-20 11:00:58 UTC, before main claimed prefix
      // 0263 for platform feedback triage ownership. Wrangler tracks exact filenames;
      // renumbering would replay CREATE TABLE inbox_replies against its populated ledger.
      [
        '0263',
        new Set(['0263_inbox_replies.sql', '0263_platform_feedback_triage_idea_ownership.sql']),
      ],
      // PR #3289's machine enrollment table was applied to staging2 (sam2-staging2) as
      // d1_migrations id 305 on 2026-12-26 at 07:54:18 UTC, before #3288 claimed prefix
      // 0282 on main. Wrangler tracks exact filenames, so renumbering would replay
      // CREATE TABLE machine_enrollments against staging2 and abort its migration run.
      [
        '0282',
        new Set(['0282_machine_enrollments.sql', '0282_session_snapshot_sleep_question.sql']),
      ],
      // PR #3338's node Docker mode columns were applied to staging2 (sam2-staging2) as
      // d1_migrations id 310 on 2026-12-28 at 11:09:12 UTC, before #3347 claimed prefix
      // 0286 on main (staging2 id 312). Wrangler tracks exact filenames, so renumbering
      // would replay ALTER TABLE nodes ADD COLUMN docker_mode against staging2.
      [
        '0286',
        new Set(['0286_node_docker_mode.sql', '0286_session_snapshot_capture_budget.sql']),
      ],
    ]),
  ],
]);

interface Violation {
  dir: string;
  message: string;
}

function repoRelative(path: string): string {
  return relative(resolve(import.meta.dirname, '../..'), path).replaceAll('\\', '/');
}

function getMigrationDirs(): string[] {
  const explicitDirs = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));
  return explicitDirs.length > 0 ? explicitDirs.map((dir) => resolve(dir)) : DEFAULT_MIGRATION_DIRS;
}

export function isAllowedDuplicateSet(dir: string, prefix: string, files: string[]): boolean {
  const expected = LEGACY_ALLOWED_DUPLICATE_FILES.get(repoRelative(dir))?.get(prefix);
  if (!expected || expected.size !== files.length) return false;
  return files.every((file) => expected.has(file));
}

function validateDirectory(dir: string): Violation[] {
  const violations: Violation[] = [];
  const entries = readdirSync(dir).sort();
  const sqlFiles: string[] = [];

  for (const entry of entries) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);

    if (stat.isDirectory()) {
      if (entry === 'observability' && repoRelative(dir) === 'apps/api/src/db/migrations') {
        continue;
      }
      violations.push({ dir, message: `Unexpected directory in migrations_dir: ${entry}` });
      continue;
    }

    if (!entry.endsWith('.sql')) {
      violations.push({ dir, message: `Unexpected non-SQL file in migrations_dir: ${entry}` });
      continue;
    }

    if (!/^\d{4}_[a-z0-9][a-z0-9_]*\.sql$/.test(entry)) {
      violations.push({
        dir,
        message: `Migration filename must match NNNN_descriptive_name.sql: ${entry}`,
      });
      continue;
    }

    sqlFiles.push(entry);
  }

  const byPrefix = new Map<string, string[]>();
  for (const file of sqlFiles) {
    const prefix = file.slice(0, 4);
    const files = byPrefix.get(prefix) ?? [];
    files.push(file);
    byPrefix.set(prefix, files);
  }

  for (const [prefix, files] of byPrefix) {
    if (files.length <= 1) continue;
    if (isAllowedDuplicateSet(dir, prefix, files)) continue;
    violations.push({
      dir,
      message: `Duplicate migration numeric prefix ${prefix}: ${files.join(', ')}`,
    });
  }

  return violations;
}

function main(): void {
  const dirs = getMigrationDirs();
  const violations = dirs.flatMap(validateDirectory);

  if (violations.length > 0) {
    console.error(`D1 migration ordering check FAILED — ${violations.length} violation(s):\n`);
    for (const violation of violations) {
      console.error(`  ${repoRelative(violation.dir)}: ${violation.message}`);
    }
    console.error(
      '\nDo not rename already-applied migrations. Add the next migration with a unique numeric prefix.'
    );
    process.exit(1);
  }

  console.log(
    `D1 migration ordering check passed. ${dirs.length} migration director${dirs.length === 1 ? 'y' : 'ies'} scanned.`
  );
}

// Only run main when executed directly (not when imported for testing).
const isDirectExecution = process.argv[1]?.endsWith('check-migration-ordering.ts');
if (isDirectExecution) {
  main();
}
