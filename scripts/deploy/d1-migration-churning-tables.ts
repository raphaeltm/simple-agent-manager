import { MigrationSafetyError } from './d1-migration-io.js';

/**
 * Code-reviewed tables that legitimately shrink between deploys (retention purges, TTL
 * cleanup), so the post-migration row-count gate allows a bounded decrease for them. The
 * Operations telemetry (including shadow memory predictions) and approval tables are purged daily by
 * `apps/api/src/scheduled/operations-telemetry-retention.ts`. Pull request check
 * observations are pruned by ordinary GitHub webhook traffic when a head commit is replaced
 * or no tracked pull request matches it (`apps/api/src/services/github-pull-request-events.ts`,
 * `packages/operations/src/pull-request-core.ts`); a deploy that applied migration 0254
 * failed on that churn (production run 44010648016, 28243 -> 28201). Its `first_failed_at`
 * column is Insights evidence (first-try CI, flaky checks) that webhooks cannot rebuild, so
 * the bounded decrease here costs Insights history, not correctness.
 * Every other business table keeps zero decrease tolerance. Split out of
 * `d1-migration-safety.ts` (`.claude/rules/18-file-size-limits.md`).
 */
export const DEFAULT_D1_MIGRATION_CHURNING_TABLES = [
  'DATABASE.deployment_releases',
  'DATABASE.diagnostic_reconciliation_state',
  'DATABASE.github_trigger_inbox',
  'DATABASE.github_webhook_deliveries',
  'DATABASE.lifecycle_phase_timings',
  'DATABASE.lifecycle_state_episodes',
  'DATABASE.lifecycle_state_observations',
  'DATABASE.node_lifecycle_decisions',
  'DATABASE.node_log_captures',
  'DATABASE.operations_action_approvals',
  'DATABASE.operations_audit_log',
  'DATABASE.project_files',
  'DATABASE.pull_request_checks',
  'DATABASE.registry_credential_rate_limits',
  'DATABASE.session_snapshot_kept_saves',
  'DATABASE.session_snapshot_traces',
  'DATABASE.session_snapshots',
  'DATABASE.sessions',
  'DATABASE.task_memory_predictions',
  'DATABASE.trigger_executions',
  'DATABASE.verifications',
  'DATABASE.vm_provisioning_leases',
  'DATABASE.webhook_deliveries',
  'OBSERVABILITY_DATABASE.platform_errors',
] as const;
export const DEFAULT_D1_MIGRATION_CHURNING_TABLE_MAX_DECREASE_PERCENT = 50;

/** Smallest useful allowance: one lease/session may expire while migrations run. */
export const DEFAULT_D1_MIGRATION_CHURNING_TABLE_MAX_DECREASE_ROWS = 1;

const REVIEWED_CHURNING_TABLES = new Set<string>(DEFAULT_D1_MIGRATION_CHURNING_TABLES);

export function validateChurningTableSelectors(selectors: readonly string[]): string[] {
  const normalized = selectors.map((selector) => selector.trim());
  const unique = new Set<string>();

  for (const selector of normalized) {
    if (!selector?.includes('.')) {
      throw new MigrationSafetyError(
        `Invalid D1 churning-table selector "${selector}". Expected <binding>.<table>`
      );
    }
    if (unique.has(selector)) {
      throw new MigrationSafetyError(`Duplicate D1 churning-table selector: ${selector}`);
    }
    if (!REVIEWED_CHURNING_TABLES.has(selector)) {
      throw new MigrationSafetyError(
        `${selector} is not a reviewed churning table and cannot receive a row-count decrease tolerance`
      );
    }
    unique.add(selector);
  }

  return normalized;
}

export function parseChurningTableSelectors(value: string | undefined): string[] {
  if (!value?.trim()) {
    return [...DEFAULT_D1_MIGRATION_CHURNING_TABLES];
  }
  return validateChurningTableSelectors(value.split(','));
}

export function validateChurningTableMaxDecreasePercent(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new MigrationSafetyError(
      'D1 churning-table maximum decrease percent must be a number between 0 and 100'
    );
  }
  return value;
}

export function parseChurningTableMaxDecreasePercent(value: string | undefined): number {
  if (!value?.trim()) {
    return DEFAULT_D1_MIGRATION_CHURNING_TABLE_MAX_DECREASE_PERCENT;
  }
  return validateChurningTableMaxDecreasePercent(Number(value));
}

export function validateChurningTableMaxDecreaseRows(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new MigrationSafetyError(
      'D1 churning-table maximum decrease rows must be a non-negative safe integer'
    );
  }
  return value;
}

export function parseChurningTableMaxDecreaseRows(value: string | undefined): number {
  return !value?.trim()
    ? DEFAULT_D1_MIGRATION_CHURNING_TABLE_MAX_DECREASE_ROWS
    : validateChurningTableMaxDecreaseRows(Number(value));
}
