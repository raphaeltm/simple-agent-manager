import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { isAllowedDuplicateSet } from './check-migration-ordering';

const ROOT = join(import.meta.dirname, '../..');
const SCRIPT = join(ROOT, 'scripts/quality/check-migration-ordering.ts');
const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'migration-ordering-'));
  tempDirs.push(dir);
  return dir;
}

function runCheck(...dirs: string[]): string {
  return execFileSync('npx', ['tsx', SCRIPT, ...dirs], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 30_000,
  });
}

function expectOnlyTheseDuplicateFiles(prefix: string, appliedFiles: string[]): void {
  const migrationsDir = join(ROOT, 'apps/api/src/db/migrations');

  expect(isAllowedDuplicateSet(migrationsDir, prefix, appliedFiles)).toBe(true);
  expect(
    isAllowedDuplicateSet(migrationsDir, prefix, [...appliedFiles, `${prefix}_future.sql`])
  ).toBe(false);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('D1 migration ordering check', () => {
  it('passes on the current codebase without renaming legacy applied migrations', () => {
    expect(runCheck()).toContain('D1 migration ordering check passed');
  });

  it('fails on a new duplicate numeric prefix', () => {
    const dir = makeDir();
    writeFileSync(join(dir, '0100_first.sql'), 'CREATE TABLE first (id TEXT PRIMARY KEY);');
    writeFileSync(join(dir, '0100_second.sql'), 'CREATE TABLE second (id TEXT PRIMARY KEY);');

    expect(() => runCheck(dir)).toThrow(/Duplicate migration numeric prefix 0100/);
  });

  it('grandfathers only the exact applied duplicate filename sets', () => {
    expectOnlyTheseDuplicateFiles('0105', [
      '0105_bootstrap_token_consumes.sql',
      '0105_debug_diagnosis_canonical_status.sql',
    ]);
  });

  it('grandfathers the staging-applied ProjectData storage migration prefix', () => {
    expectOnlyTheseDuplicateFiles('0121', [
      '0121_diagnostic_dedup_and_budget_retry.sql',
      '0121_project_data_storage_growth_history.sql',
    ]);
  });

  it('grandfathers the staging-applied task supersession marker prefix', () => {
    expectOnlyTheseDuplicateFiles('0130', [
      '0130_repair_running_agent_sessions_deleted_workspaces.sql',
      '0130_task_supersession_marker.sql',
    ]);
  });

  it('preserves only the exact staging-applied context migration filename sets', () => {
    expectOnlyTheseDuplicateFiles('0230', [
      '0230_capacity_pool_excluded_sources.sql',
      '0230_node_cloudflare_tunnels.sql',
      '0230_publish_job_build_context.sql',
    ]);
    expectOnlyTheseDuplicateFiles('0231', [
      '0231_node_tunnel_pending_creates.sql',
      '0231_publish_job_context_shadow.sql',
    ]);
  });

  it('preserves only the exact staging2-applied machine enrollment pair', () => {
    expectOnlyTheseDuplicateFiles('0282', [
      '0282_machine_enrollments.sql',
      '0282_session_snapshot_sleep_question.sql',
    ]);
  });

  it('preserves only the exact staging2-applied inbox reply migration pair', () => {
    expectOnlyTheseDuplicateFiles('0263', [
      '0263_inbox_replies.sql',
      '0263_platform_feedback_triage_idea_ownership.sql',
    ]);
  });

  it('preserves only the exact staging-applied project-index, startup, provider-create and inbox files', () => {
    expectOnlyTheseDuplicateFiles('0271', [
      '0271_inbox_reply_delivery.sql',
      '0271_node_provider_create_attempt.sql',
      '0271_project_deletion_foreign_key_indexes.sql',
      '0271_session_snapshot_startup_failure_intent.sql',
    ]);
    expect(
      isAllowedDuplicateSet(join(ROOT, 'apps/api/src/db/migrations'), '0271', [
        '0271_inbox_reply_delivery.sql',
        '0271_node_provider_create_attempt.sql',
        '0271_unapplied_replacement.sql',
        '0271_session_snapshot_startup_failure_intent.sql',
      ])
    ).toBe(false);
  });

  it('fails on migration filenames without a sortable numeric prefix', () => {
    const dir = makeDir();
    writeFileSync(join(dir, '0001_initial.sql'), 'CREATE TABLE first (id TEXT PRIMARY KEY);');
    writeFileSync(join(dir, 'next_change.sql'), 'CREATE TABLE second (id TEXT PRIMARY KEY);');

    expect(() => runCheck(dir)).toThrow(/Migration filename must match NNNN_descriptive_name\.sql/);
  });

  it('fails on unexpected entries in a migration directory', () => {
    const dir = makeDir();
    mkdirSync(join(dir, 'nested'));
    writeFileSync(join(dir, '0001_initial.sql'), 'CREATE TABLE first (id TEXT PRIMARY KEY);');
    writeFileSync(join(dir, 'README.md'), 'not a migration');

    expect(() => runCheck(dir)).toThrow(/Unexpected directory in migrations_dir: nested/);
    expect(() => runCheck(dir)).toThrow(/Unexpected non-SQL file in migrations_dir: README\.md/);
  });
});
