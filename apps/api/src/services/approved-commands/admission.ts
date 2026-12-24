import { commandPrerequisites } from '@simple-agent-manager/shared';
import * as v from 'valibot';

import type { Env } from '../../env';
import { ulid } from '../../lib/ulid';
import { errors } from '../../middleware/error';
import {
  type CommandCaller,
  commandVersionIssue,
  grantAuthorityCurrent,
  RUN_AUTHORITY_SQL,
} from './identity';
import { chain, commandLimits, commands, latestRuns, loadRun, revision, runSchema } from './models';

/** A durable request id belongs to the caller, chat, identity and step, across runtime wakes. */
async function replay(env: Env, caller: CommandCaller, name: string, requestId: string) {
  const row = await env.DATABASE.prepare(
    'SELECT * FROM approved_command_runs WHERE project_id = ? AND session_id = ? AND request_id = ?'
  )
    .bind(caller.projectId, caller.sessionId, requestId)
    .first();
  if (!row) return null;
  const run = v.parse(runSchema, row);
  if (run.user_id !== caller.userId || run.identity !== caller.identity || run.name !== name)
    throw errors.conflict('This requestId already names a different command request');
  return run;
}
export async function admitRun(env: Env, caller: CommandCaller, name: string, requestId: string) {
  const prior = await replay(env, caller, name, requestId);
  if (prior) return { run: prior, created: false };
  // Check only new starts. A rollout must leave retries, status and cancellation usable.
  const issue = commandVersionIssue(env, caller.agentVersion);
  if (issue) throw errors.conflict(issue);
  const c = await chain(env, caller.projectId, caller.sessionId);
  const grant = await revision(
    env,
    caller.projectId,
    caller.sessionId,
    c?.active_revision_id ?? null
  );
  if (
    !c ||
    !grant ||
    grant.status !== 'approved' ||
    grant.identity !== caller.identity ||
    grant.proposer_user_id !== caller.userId
  )
    throw errors.forbidden('Ask the project owner to approve commands for this agent and chat');
  if (!(await grantAuthorityCurrent(env, grant.id)))
    throw errors.forbidden(
      'These commands need a new approval; ask the project owner to review a new revision'
    );
  const { timeoutMs } = await commandLimits(env);
  const definitions = commands(grant);
  if (definitions.some((def) => def.name === name && def.timeoutMs > timeoutMs))
    throw errors.conflict(
      'Approved timeout exceeds current installation limit; propose a new revision'
    );
  if (!definitions.some((def) => def.name === name))
    throw errors.badRequest('Unknown approved command name');
  const eligible = commandPrerequisites(
    definitions,
    name,
    grant.id,
    await latestRuns(env, caller.projectId, caller.sessionId, grant.id)
  );
  if (!eligible.ok)
    throw errors.conflict(`Run ${eligible.blockedBy} successfully on the same clean commit first`);
  const id = ulid();
  const now = new Date().toISOString();
  const db = env.DATABASE;
  // One transactional winner. The chain version fences evidence read before this write;
  // every admission, decision and terminal result advances it. The partial unique index
  // also reserves across revisions and unconfirmed cancellation.
  const writes = await db.batch([
    db
      .prepare(
        `INSERT INTO approved_command_runs
      (id, project_id, session_id, revision_id, name, request_id, user_id, identity, agent_session_id, workspace_id, generation, task_id,
       prerequisite_ids, expected_sha, status, message, started_at)
      SELECT ?, project_id, session_id, revision_id, ?, ?, user_id, identity, agent_session_id, workspace_id, generation, ?, ?, ?, 'running', 'Preparing command', ?
      FROM (SELECT ? AS project_id, ? AS session_id, ? AS revision_id, ? AS user_id, ? AS identity, ? AS agent_session_id, ? AS workspace_id, ? AS generation, ? AS task_id) approved_command_runs
      WHERE ${RUN_AUTHORITY_SQL}
      AND EXISTS (SELECT 1 FROM approved_command_chains WHERE project_id = ? AND session_id = ? AND version = ?)
      AND NOT EXISTS (SELECT 1 FROM approved_command_runs WHERE project_id = ? AND session_id = ? AND released = 0)
      ON CONFLICT DO NOTHING`
      )
      .bind(
        id,
        name,
        requestId,
        caller.taskId,
        JSON.stringify(eligible.prerequisiteIds),
        eligible.commitSha,
        now,
        caller.projectId,
        caller.sessionId,
        grant.id,
        caller.userId,
        caller.identity,
        caller.agentSessionId,
        caller.workspaceId,
        caller.generation,
        caller.taskId,
        caller.projectId,
        caller.sessionId,
        c.version,
        caller.projectId,
        caller.sessionId
      ),
    db
      .prepare(
        `UPDATE approved_command_runs SET is_latest = 0 WHERE project_id = ? AND session_id = ? AND name = ? AND id != ? AND is_latest = 1
      AND EXISTS (SELECT 1 FROM approved_command_runs WHERE id = ?)`
      )
      .bind(caller.projectId, caller.sessionId, name, id, id),
    db.prepare('UPDATE approved_command_runs SET is_latest = 1 WHERE id = ?').bind(id),
    db
      .prepare(
        `UPDATE approved_command_chains SET version = version + 1 WHERE project_id = ? AND session_id = ?
      AND EXISTS (SELECT 1 FROM approved_command_runs WHERE id = ?)`
      )
      .bind(caller.projectId, caller.sessionId, id),
  ]);
  if (writes[0]?.meta.changes !== 1) {
    const duplicate = await replay(env, caller, name, requestId);
    if (duplicate) return { run: duplicate, created: false };
    throw errors.conflict(
      'Another command is active or approval/evidence changed. Read command status before retrying'
    );
  }
  return { run: await loadRun(env, caller.projectId, caller.sessionId, id), created: true };
}
