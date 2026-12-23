import {
  type ApprovedCommandResult,
  type ApprovedCommandRun,
  approvedCommandsSchema,
  type CommandRevision,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { parsePositiveInt } from '../../lib/route-helpers';
import { errors } from '../../middleware/error';

const DEFAULT_COMMAND_TIMEOUT_MS = 900_000;
const DEFAULT_COMMAND_HISTORY_LIMIT = 50;
const DEFAULT_COMMAND_OUTPUT_CHARS = 8_192;
const DEFAULT_COMMAND_SECRET_BYTES = 16_384;
const DEFAULT_COMMAND_REQUEST_BYTES = 262_144;
export function commandLimits(env: Env) {
  return {
    timeoutMs: parsePositiveInt(env.APPROVED_COMMAND_TIMEOUT_MS, DEFAULT_COMMAND_TIMEOUT_MS),
    history: parsePositiveInt(env.APPROVED_COMMAND_HISTORY_LIMIT, DEFAULT_COMMAND_HISTORY_LIMIT),
    output: parsePositiveInt(env.APPROVED_COMMAND_OUTPUT_CHARS, DEFAULT_COMMAND_OUTPUT_CHARS),
    secretBytes: parsePositiveInt(env.APPROVED_COMMAND_SECRET_BYTES, DEFAULT_COMMAND_SECRET_BYTES),
    requestBytes: parsePositiveInt(
      env.APPROVED_COMMAND_REQUEST_BYTES,
      DEFAULT_COMMAND_REQUEST_BYTES
    ),
  };
}
export function assertCommandsEnabled(env: Env) {
  if (env.APPROVED_COMMANDS_ENABLED !== 'true')
    throw errors.conflict(
      'Approved commands are unavailable until installation validation is complete'
    );
}
export const shaSchema = v.pipe(v.string(), v.regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
export const resultSchema = v.strictObject({
  runId: v.string(),
  status: v.picklist(['running', 'passed', 'failed', 'cancelled', 'timed_out', 'interrupted']),
  commitSha: v.nullable(shaSchema),
  reason: v.picklist([
    'running',
    'completed',
    'dirty',
    'changed',
    'git_unavailable',
    'setup_failed',
    'denied',
    'command_failed',
    'timed_out',
    'cancelled',
    'interrupted',
  ]),
  output: v.optional(v.string()),
}) satisfies v.GenericSchema<ApprovedCommandResult>;
const revisionSchema = v.object({
  id: v.string(),
  project_id: v.string(),
  session_id: v.string(),
  agent: v.string(),
  identity: v.string(),
  proposer_user_id: v.string(),
  task_id: v.string(),
  commands_json: v.string(),
  status: v.picklist(['pending', 'approved', 'declined', 'revoked', 'superseded']),
  reviewer_user_id: v.nullable(v.string()),
  created_at: v.string(),
  decided_at: v.nullable(v.string()),
});
export type RevisionRow = v.InferOutput<typeof revisionSchema>;
export const runSchema = v.object({
  id: v.string(),
  project_id: v.string(),
  session_id: v.string(),
  revision_id: v.string(),
  name: v.string(),
  request_id: v.string(),
  user_id: v.string(),
  identity: v.string(),
  agent_session_id: v.string(),
  workspace_id: v.string(),
  generation: v.nullable(v.string()),
  task_id: v.string(),
  prerequisite_ids: v.string(),
  expected_sha: v.nullable(shaSchema),
  commit_sha: v.nullable(shaSchema),
  status: v.picklist(['running', 'passed', 'failed', 'cancelled', 'timed_out', 'interrupted']),
  message: v.string(),
  output: v.nullable(v.string()),
  next_check_at: v.nullable(v.number()),
  reconcile_attempts: v.number(),
  is_latest: v.number(),
  released: v.number(),
  cancel_requested: v.number(),
  cancel_status: v.picklist(['cancelled', 'timed_out']),
  authorized_at: v.nullable(v.string()),
  started_at: v.string(),
  finished_at: v.nullable(v.string()),
});
export type RunRow = v.InferOutput<typeof runSchema>;
export const chainSchema = v.object({
  project_id: v.string(),
  session_id: v.string(),
  active_revision_id: v.nullable(v.string()),
  pending_revision_id: v.nullable(v.string()),
  version: v.number(),
});
export async function chain(env: Env, project: string, session: string) {
  const row = await env.DATABASE.prepare(
    'SELECT * FROM approved_command_chains WHERE project_id = ? AND session_id = ?'
  )
    .bind(project, session)
    .first();
  return row ? v.parse(chainSchema, row) : null;
}
export async function revision(env: Env, project: string, session: string, id: string | null) {
  if (!id) return null;
  const row = await env.DATABASE.prepare(
    'SELECT * FROM approved_command_revisions WHERE id = ? AND project_id = ? AND session_id = ?'
  )
    .bind(id, project, session)
    .first();
  return row ? v.parse(revisionSchema, row) : null;
}
export function commands(row: RevisionRow) {
  return v.parse(approvedCommandsSchema, JSON.parse(row.commands_json) as unknown);
}
export function revisionView(row: RevisionRow): CommandRevision {
  return { id: row.id, agent: row.agent, commands: commands(row), createdAt: row.created_at };
}
export function runView(row: RunRow): ApprovedCommandRun {
  return {
    id: row.id,
    name: row.name,
    revisionId: row.revision_id,
    status: row.status,
    commitSha: row.commit_sha,
    prerequisiteIds: v.parse(v.array(v.string()), JSON.parse(row.prerequisite_ids) as unknown),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    message: row.message,
    ...(row.output === null ? {} : { output: row.output }),
  };
}
export async function loadRun(
  env: Env,
  project: string,
  session: string,
  id: string
): Promise<RunRow> {
  const raw = await env.DATABASE.prepare(
    'SELECT * FROM approved_command_runs WHERE id = ? AND project_id = ? AND session_id = ?'
  )
    .bind(id, project, session)
    .first();
  if (!raw) throw errors.notFound('Command run');
  return v.parse(runSchema, raw);
}
export async function latestRuns(
  env: Env,
  project: string,
  session: string,
  revisionId: string
): Promise<ApprovedCommandRun[]> {
  const { results } = await env.DATABASE.prepare(
    'SELECT * FROM approved_command_runs WHERE project_id = ? AND session_id = ? AND revision_id = ? AND is_latest = 1'
  )
    .bind(project, session, revisionId)
    .all();
  // Only latest rows are queried. A malformed latest row becomes missing evidence,
  // never a fallback to an older pass; dependency checks fail closed for that name.
  return safeHistory(results);
}
export function safeHistory(rows: unknown[]): ApprovedCommandRun[] {
  return rows.flatMap((raw) => {
    try {
      return [runView(v.parse(runSchema, raw))];
    } catch {
      const id = v.safeParse(v.object({ id: v.string() }), raw);
      log.warn('approved_commands.history_row_skipped', {
        context: 'approved_command_runs',
        id: id.success ? id.output.id : null,
      });
      return [];
    }
  });
}
